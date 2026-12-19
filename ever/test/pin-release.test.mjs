/**
 * Tests for ever/pin-release.mjs: what may be pinned without a review, and the commit to k8s-gitops.
 * The GitOps repo is a local bare repo, so nothing here touches GitHub or production.
 *
 * Run: node --test ever/test/pin-release.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { codeFiles, commitPin, isDailyRefresh, readPin, unreleasedCode, writePin } from "../pin-release.mjs";

const BACKEND = "ghcr.io/ever-co/star-history-backend";
const FRONTEND = "ghcr.io/ever-co/star-history-frontend";
const APP = "clusters/ever-nbg/apps/star-history-prod";
const sha = (c) => `sha256:${c.repeat(64)}`;

const KUSTOMIZATION = `resources:
  - ../../../../apps/star-history-prod
images:
  - name: ${BACKEND}
    newTag: prod
    digest: ${sha("a")}
  - name: ${FRONTEND}
    newTag: prod
    digest: ${sha("b")}
patches: []
`;
const OVERRIDE = `kustomize:\n  images:\n  - ${BACKEND}:prod@${sha("a")}\n  - ${FRONTEND}:prod@${sha("b")}\n`;

const made = [];
after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true, maxRetries: 5 })));
const temp = () => (made.push(mkdtempSync(join(tmpdir(), "pin-test-"))), made.at(-1));
const gitIn = (cwd) => (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A working repo with a commit helper; `bare` is what the script clones and pushes to. */
const repoWith = (files) => {
  const [work, bare] = [temp(), temp()];
  const git = gitIn(work);
  git("init", "-q", "-b", "main");
  git("config", "user.name", "t");
  git("config", "user.email", "t@t");
  git("config", "core.autocrlf", "false");
  const commit = (changes, message = "x") => {
    for (const [file, text] of Object.entries(changes)) {
      mkdirSync(dirname(join(work, file)), { recursive: true });
      writeFileSync(join(work, file), text);
    }
    git("add", "-A");
    git("commit", "-q", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const first = commit(files);
  gitIn(bare)("init", "-q", "--bare", "-b", "main");
  gitIn(bare)("config", "uploadpack.allowFilter", "true");
  git("remote", "add", "origin", bare);
  git("push", "-q", "origin", "main");
  return { work, git, commit, first, url: pathToFileURL(bare).href, show: (f) => gitIn(bare)("show", `main:${f}`), log: () => gitIn(bare)("log", "--format=%an|%s", "main").split("\n") };
};
const pin = (repo, over = {}) =>
  commitPin({ repo: repo.url, commit: "c".repeat(40), digests: { [BACKEND]: sha("1"), [FRONTEND]: sha("2") }, assertReleasable: () => {}, pause: 1, ...over });

test("only the commit the refresh job makes is the daily refresh", () => {
  const subject = "ever(data): refresh gh/data from the GitHub API";
  assert.equal(isDailyRefresh({ author: "github-actions[bot]", subject }), true);
  assert.equal(isDailyRefresh({ author: "Someone", subject }), false);
  assert.equal(isDailyRefresh({ author: "github-actions[bot]", subject: "Merge branch 'main'" }), false);
});

test("data, root docs and the refresh job are not code; everything else is, also a file nobody listed", () => {
  const harmless = ["gh/data/repos.json", "README.md", "LICENSE", "ever/README.md", "ever/seed-gh-data.mjs", "ever/pin-release.mjs",
    "ever/test/allowlist.test.ts", ".github/workflows/ever-refresh-data.yml", ".claude/skills/x/SKILL.md"];
  const code = ["backend/main.ts", "frontend/public/blog/post.md", "ever/allowlist.json", "ever/nginx.conf", "pnpm-lock.yaml",
    ".github/workflows/k8s-build.yml", ".dockerignore", "gh/data/nested/x.json", "brand-new-file"];
  assert.deepEqual(codeFiles([...harmless, ...code]), code);
});

test("code merged after the released commit is found, also under newer data commits", () => {
  const repo = repoWith({ "gh/data/repos.json": "1", "backend/main.ts": "1" });
  const data = repo.commit({ "gh/data/repos.json": "2" });
  assert.deepEqual(unreleasedCode(repo.first, data, repo.work), []);
  repo.commit({ "backend/main.ts": "2" });
  const later = repo.commit({ "gh/data/repos.json": "3" });
  assert.deepEqual(unreleasedCode(repo.first, later, repo.work), ["backend/main.ts"]);
});

test("a released commit outside this history, or none, is refused", () => {
  const repo = repoWith({ a: "1" });
  const next = repo.commit({ a: "2" });
  assert.throws(() => unreleasedCode(next, repo.first, repo.work), /not part of the history/);
  assert.throws(() => unreleasedCode("", next, repo.work), /names no commit/);
});

test("a shallow checkout still finds the released commit", () => {
  const repo = repoWith({ "gh/data/repos.json": "0" });
  for (let i = 1; i < 4; i++) repo.commit({ "gh/data/repos.json": `${i}` });
  repo.git("push", "-q", "origin", "main");
  const shallow = temp();
  gitIn(shallow)("clone", "-q", "--depth=1", repo.url, ".");
  assert.deepEqual(unreleasedCode(repo.first, gitIn(shallow)("rev-parse", "HEAD"), shallow), []);
});

test("both pin formats are read and written, nothing else changes", () => {
  for (const text of [KUSTOMIZATION, OVERRIDE]) {
    assert.equal(readPin(text, FRONTEND), sha("b"));
    assert.equal(writePin(text, FRONTEND, sha("2")), text.replace(sha("b"), sha("2")));
  }
  assert.throws(() => readPin("images: []\n", BACKEND), /found 0/);
  assert.throws(() => readPin(KUSTOMIZATION + KUSTOMIZATION, BACKEND), /found 2/);
  assert.throws(() => writePin(KUSTOMIZATION, BACKEND, "latest"), /not a digest/);
});

test("one commit changes the two digests", async () => {
  const repo = repoWith({ [`${APP}/kustomization.yaml`]: KUSTOMIZATION, "README.md": "x" });
  assert.equal((await pin(repo)).pushed, true);
  assert.equal(repo.show(`${APP}/kustomization.yaml`), KUSTOMIZATION.replace(sha("a"), sha("1")).replace(sha("b"), sha("2")).trim());
  assert.deepEqual(repo.log(), ["star-history-pin|star-history-prod: pin the daily star data of ccccccccc", "t|x"]);
});

test("the override file is the pin while there is one", async () => {
  const repo = repoWith({ [`${APP}/kustomization.yaml`]: "resources: []\n", [`${APP}/.argocd-source-nbg-star-history-prod.yaml`]: OVERRIDE });
  assert.match((await pin(repo)).file, /argocd-source/);
  assert.match(repo.show(`${APP}/.argocd-source-nbg-star-history-prod.yaml`), new RegExp(sha("1")));
});

test("the same digests make no commit", async () => {
  const repo = repoWith({ [`${APP}/kustomization.yaml`]: KUSTOMIZATION });
  const same = { [BACKEND]: sha("a"), [FRONTEND]: sha("b") };
  assert.equal((await pin(repo, { digests: same, assertReleasable: () => assert.fail("not asked") })).pushed, false);
  assert.equal(repo.log().length, 1);
});

test("a push that got there first is kept, and its pin is judged again", async () => {
  const repo = repoWith({ [`${APP}/kustomization.yaml`]: KUSTOMIZATION });
  const judged = [];
  await pin(repo, {
    assertReleasable: (image, digest) => judged.push(digest),
    beforePush: (attempt) => {
      if (attempt > 1) return;
      repo.commit({ "other.txt": "kept", [`${APP}/kustomization.yaml`]: KUSTOMIZATION.replace(sha("a"), sha("9")) }, "a release");
      repo.git("push", "-q", "origin", "main");
    },
  });
  assert.deepEqual(judged, [sha("a"), sha("b"), sha("9"), sha("b")]);
  assert.equal(repo.show("other.txt"), "kept");
  assert.equal(repo.log().length, 3);
});

test("a held release changes nothing", async () => {
  const repo = repoWith({ [`${APP}/kustomization.yaml`]: KUSTOMIZATION });
  await assert.rejects(pin(repo, { assertReleasable: () => { throw new Error("held"); } }), /held/);
  assert.equal(repo.log().length, 1);
});
