#!/usr/bin/env node
/**
 * Check the two images k8s-build just pushed, then pin them in production if this is the daily data refresh.
 *
 * Production runs the digests named in ever-co/k8s-gitops (Argo CD applies that repo). Nothing moves them by itself,
 * with one exception: the daily refresh of gh/data, because the pages bake the star counts in at build time and would
 * go stale without a release a day. So this script, run by the last job of k8s-build.yml on main:
 *
 *   1. takes both images by this commit's `sha-<commit>` tag and checks that they were built from it,
 *   2. starts both and checks the star counts they serve (no GitHub token is needed: GitHub is stubbed),
 *   3. stops there unless the commit is the daily refresh,
 *   4. compares this commit with the commit the pinned images were built from. Anything but data that can change an
 *      image means unreleased code: it fails and names the files. The old pin stays until a person releases that code
 *      with a reviewed pin commit (k8s-gitops README, "Release to production"); the next refresh then pins again,
 *   5. changes the two digests in one commit, and starts over from the new main if another push got there first.
 *
 * It pushes with the git credential of the in-cluster runner (ever-co/k8s-gitops apps/ci-builds), which no fork has.
 *
 * Run: node ever/pin-release.mjs    (--check: only steps 1 and 2)
 * Test: node --test ever/test/pin-release.test.mjs
 */
import { execFileSync } from "node:child_process";
import http from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const BACKEND = "ghcr.io/ever-co/star-history-backend";
const FRONTEND = "ghcr.io/ever-co/star-history-frontend";
const GITOPS = process.env.PIN_REPO || "https://github.com/ever-co/k8s-gitops.git";
const APP_DIR = "clusters/ever-nbg/apps/star-history-prod";
// Argo CD lets an override file win over the kustomization, so while there is one, that is the pin.
const PIN_FILES = [".argocd-source-nbg-star-history-prod.yaml", "kustomization.yaml"];

const run = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 1 << 28, ...opts }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Registry calls fail now and then: try three times. */
const retried = async (what, fn) => {
  for (let attempt = 1; ; attempt++) {
    try {
      return fn();
    } catch (err) {
      if (attempt === 3) throw new Error(`${what}: ${err.message}`);
      await sleep(attempt * 10_000);
    }
  }
};

// --- what may be pinned without a review ---------------------------------------------

/** The commit ever-refresh-data.yml makes. */
export const isDailyRefresh = ({ author, subject }) =>
  author === "github-actions[bot]" && subject === "ever(data): refresh gh/data from the GitHub API";

/**
 * Files that cannot change what the images run. Everything else counts as code, so a new file is held for a review
 * rather than let through. k8s-build.yml is code (it holds the build arguments), and so is Markdown outside the root
 * (frontend/ has blog posts).
 */
const NOT_CODE = [
  /^gh\/data\/[^/]+\.json$/,
  /^[^/]+\.md$/,
  /^LICENSE$/,
  /^\.claude\//,
  /^\.github\/workflows\/ever-refresh-data\.yml$/,
  /^ever\/(README\.md|seed-gh-data\.mjs|pin-release\.mjs)$/,
  /^ever\/test\//,
];
export const codeFiles = (files) => files.filter((f) => !NOT_CODE.some((re) => re.test(f)));

/** Files with unreleased code between the commit in production and this one. */
export const unreleasedCode = (released, commit, cwd = process.cwd()) => {
  const git = (...args) => run("git", args, { cwd });
  if (!/^[0-9a-f]{40}$/.test(released ?? "")) throw new Error(`the pinned image names no commit: ${released}`);
  // the runner's checkout holds the last 50 commits only
  if (git("rev-parse", "--is-shallow-repository") === "true") {
    git("fetch", "-q", "--unshallow", "--filter=blob:none", "origin", "main");
  }
  try {
    git("merge-base", "--is-ancestor", released, commit);
  } catch {
    throw new Error(`production runs ${released}, which is not part of the history of ${commit}`);
  }
  return codeFiles(git("diff", "--name-only", "--no-renames", released, commit).split("\n").filter(Boolean));
};

// --- the pin file --------------------------------------------------------------------

const DIGEST = "sha256:[0-9a-f]{64}";
const pinOf = (image) => {
  const name = image.replaceAll(".", "\\.");
  // `- <image>:prod@sha256:…` (override file), or `- name: <image>` / `newTag: prod` / `digest: sha256:…` (kustomization)
  return new RegExp(`(- ${name}:prod@|- name: ${name}\\r?\\n +newTag: prod\\r?\\n +digest: )(${DIGEST})(?=\\s|$)`, "g");
};
export const readPin = (text, image) => {
  const found = [...text.matchAll(pinOf(image))];
  if (found.length !== 1) throw new Error(`expected one pinned digest of ${image}, found ${found.length}`);
  return found[0][2];
};
export const writePin = (text, image, digest) => {
  if (!new RegExp(`^${DIGEST}$`).test(digest)) throw new Error(`not a digest: ${digest}`);
  readPin(text, image);
  return text.replace(pinOf(image), (_, before) => before + digest);
};

/** Commit the digests to k8s-gitops. `assertReleasable(image, digest)` throws when the pinned image may not be replaced. */
export const commitPin = async ({ digests, commit, assertReleasable, repo = GITOPS, pause = 3000, beforePush = () => {} }) => {
  const dir = mkdtempSync(join(tmpdir(), "k8s-gitops-"));
  const git = (...args) => run("git", args, { cwd: dir });
  try {
    run("git", ["clone", "-q", "--depth=1", "--filter=blob:none", "--sparse", "--branch=main", repo, dir]);
    git("sparse-checkout", "set", APP_DIR);
    git("config", "user.name", "star-history-pin");
    git("config", "user.email", "star-history-pin@ever-k8s");
    for (let attempt = 1; attempt <= 10; attempt++) {
      const file = PIN_FILES.map((f) => `${APP_DIR}/${f}`).find((f) => existsSync(join(dir, f)));
      const before = readFileSync(join(dir, file), "utf8");
      const changed = Object.entries(digests).filter(([image, digest]) => readPin(before, image) !== digest);
      if (changed.length === 0) return { pushed: false, file };
      for (const image of Object.keys(digests)) await assertReleasable(image, readPin(before, image));

      writeFileSync(join(dir, file), changed.reduce((text, [image, digest]) => writePin(text, image, digest), before));
      const moves = changed.map(([image, digest]) => `${image}\n  ${readPin(before, image)}\n  -> ${digest}`);
      git("commit", "-q", "-m", `star-history-prod: pin the daily star data of ${commit.slice(0, 9)}`, "-m",
        `Automatic: ever-co/star-history ever/pin-release.mjs, data refresh only, both images checked.\n\n${moves.join("\n")}`,
        "--", file);
      await beforePush(attempt);
      try {
        git("push", "-q", "origin", "HEAD:main");
        return { pushed: true, file, pin: git("rev-parse", "HEAD") };
      } catch {
        console.warn(`push ${attempt} refused, starting over from the new main`);
        await sleep(pause * (1 + Math.random()));
        git("fetch", "-q", "--depth=1", "origin", "main");
        git("reset", "-q", "--hard", "FETCH_HEAD");
      }
    }
    throw new Error("could not push the pin in 10 attempts; production keeps the old one");
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
};

// --- the images ----------------------------------------------------------------------

const digestOf = (ref) =>
  retried(`digest of ${ref}`, () => run("docker", ["buildx", "imagetools", "inspect", ref, "--format", "{{.Manifest.Digest}}"]));
/** The commit an image was built from (its Dockerfile writes it as a label). */
const commitOf = (ref) =>
  retried(`labels of ${ref}`, () => {
    const image = JSON.parse(run("docker", ["buildx", "imagetools", "inspect", ref, "--format", "{{json .Image}}"]));
    const { config } = image.config ? image : image["linux/amd64"];
    return config.Labels?.["org.opencontainers.image.revision"];
  });

/**
 * Preloaded into the backend under test. It exits unless GitHub accepts a token, and the runner's token can write to
 * every repo of the org, so it gets a made-up one and GitHub is answered from here.
 */
const GITHUB_STUB = `
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
const [name, stars] = [process.env.SMOKE_REPO, Number(process.env.SMOKE_STARS)];
const repo = { full_name: name, private: false, visibility: "public", stargazers_count: stars, forks_count: 1, description: "smoke",
  language: "TypeScript", license: null, created_at: "2020-01-01T00:00:00Z", owner: { avatar_url: "https://avatars.githubusercontent.com/u/1?v=4" } };
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const bodyFor = (url) => /\\/(orgs|users)\\/[^/]+\\/repos/.test(url) ? [repo] : repo;
globalThis.fetch = async (url) => String(url).startsWith("https://api.github.com/")
  ? Response.json(bodyFor(String(url)))
  : new Response(png, { headers: { "content-type": "image/png" } });
const server = http.createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(bodyFor(req.url)));
}).listen(0, "127.0.0.1");
server.unref();
https.request = (options, onResponse) => http.request({ method: options.method, path: options.path, headers: options.headers,
  host: "127.0.0.1", port: server.address().port }, onResponse);
syncBuiltinESMExports();
`;

/** Run a container of `image`, hand its base URL to `check`, and always remove it. */
const withContainer = async (image, { env = {}, files = {} }, check) => {
  const vars = Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  const id = run("docker", ["create", "-p", "127.0.0.1::8080", ...vars, image]);
  const dir = mkdtempSync(join(tmpdir(), "smoke-"));
  try {
    // docker cp, not a bind mount: on the runner the Docker daemon does not see this filesystem
    for (const [name, text] of Object.entries(files)) {
      writeFileSync(join(dir, name), text);
      run("docker", ["cp", join(dir, name), `${id}:/tmp/${name}`]);
    }
    run("docker", ["start", id]);
    const port = /:(\d+)/.exec(run("docker", ["port", id, "8080"]))[1];
    await check(`http://127.0.0.1:${port}`, id);
  } catch (err) {
    console.error(`--- ${image}: last log lines ---\n${run("docker", ["logs", "--tail", "40", id], { stdio: ["ignore", "pipe", "pipe"] })}`);
    throw err;
  } finally {
    run("docker", ["rm", "-f", "-v", id]);
    rmSync(dir, { recursive: true, force: true });
  }
};

/** One GET. node:http and not fetch, which cannot set Host: the backend answers per Host. */
const request = (url, host) =>
  new Promise((resolve, reject) => {
    const req = http.get(url, { headers: host ? { Host: host } : {}, timeout: 30_000 }, (res) => {
      const parts = [];
      res.on("data", (d) => parts.push(d)).on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(parts).toString("utf8") }));
    });
    req.on("timeout", () => req.destroy(new Error("timeout"))).on("error", reject);
  });
/** GET that waits up to a minute for the server to come up, then must answer 200. */
const get = async (url, host) => {
  let res, error;
  for (let i = 0; i < 60 && !res; i++) {
    res = await request(url, host).catch((err) => { error = err; return sleep(1000); });
  }
  if (!res) throw new Error(`${url} does not answer: ${error.message}`);
  if (res.status !== 200) throw new Error(`${url} answered ${res.status} ${res.text.slice(0, 200)}`);
  return res.text;
};

const checkImages = async (digests, commit) => {
  const dataFile = run("git", ["show", `${commit}:gh/data/repos.json`]);
  const { repos } = JSON.parse(dataFile);
  const top = repos.reduce((a, b) => (b.stars_total > a.stars_total ? b : a));
  if (!(top.stars_total > 0)) throw new Error("gh/data/repos.json has no star counts");

  const backend = {
    env: { NODE_OPTIONS: "--import=/tmp/github-stub.mjs", ENVPATH: "/tmp/token.env", SMOKE_REPO: top.name, SMOKE_STARS: top.stars_total },
    files: { "github-stub.mjs": GITHUB_STUB, "token.env": "smoke-test\n" },
  };
  await withContainer(`${BACKEND}@${digests[BACKEND]}`, backend, async (url, id) => {
    const health = JSON.parse(await get(`${url}/healthz`));
    if (health.commit !== commit) throw new Error(`the backend says it is ${health.commit}`);
    const inImage = run("docker", ["exec", id, "cat", "/app/gh/data/repos.json"]);
    if (inImage !== dataFile) throw new Error("the backend image holds other star data than this commit");
    const card = await get(`${url}/svg?repos=${top.name.toLowerCase()}&style=landscape1`, "stats-github.ever.co");
    if (!card.startsWith("<svg")) throw new Error(`the card of ${top.name} is not an image`);
  });

  await withContainer(`${FRONTEND}@${digests[FRONTEND]}`, {}, async (url) => {
    await get(`${url}/`);
    for (const r of repos) {
      const page = await get(`${url}/${r.name}`);
      if (!page.includes(`"name":"${r.name}","owner":"${r.owner}","stars_total":${r.stars_total},`)) {
        throw new Error(`the page of ${r.name} does not say ${r.stars_total} stars`);
      }
    }
  });
  console.log(`checked: both images start, ${repos.length} repo pages show their star counts (${top.name}: ${top.stars_total})`);
};

// --- main ----------------------------------------------------------------------------

const main = async () => {
  if (process.env.CI_NO_PUSH) return console.log("proof build (CI_NO_PUSH): no image was pushed, nothing to pin");
  const commit = run("git", ["rev-parse", "HEAD"]);
  const digests = {};
  for (const image of [BACKEND, FRONTEND]) {
    digests[image] = await digestOf(`${image}:sha-${commit}`);
    const builtFrom = await commitOf(`${image}@${digests[image]}`);
    if (builtFrom !== commit) throw new Error(`${image}:sha-${commit} was built from ${builtFrom}`);
    await retried(`pull ${image}`, () => run("docker", ["pull", "-q", `${image}@${digests[image]}`]));
    console.log(`${image} ${digests[image]}`);
  }
  await checkImages(digests, commit);
  if (process.argv.includes("--check")) return;

  const [author, subject] = run("git", ["log", "-1", "--format=%an%n%s", commit]).split("\n");
  if (!isDailyRefresh({ author, subject })) {
    return console.log("not the daily data refresh: release it with a reviewed pin commit in ever-co/k8s-gitops");
  }
  const { pushed, file, pin } = await commitPin({
    digests,
    commit,
    assertReleasable: async (image, digest) => {
      const released = await commitOf(`${image}@${digest}`);
      const files = unreleasedCode(released, commit);
      if (files.length) {
        throw new Error(
          `held: production runs ${released} and this commit also changes code. Release it with a reviewed pin commit in ` +
          `ever-co/k8s-gitops; the daily refresh pins again after that.\n  ${files.join("\n  ")}`
        );
      }
    },
  });
  console.log(pushed ? `pinned in ever-co/k8s-gitops ${pin} (${file})` : `already pinned (${file})`);
};

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`::error::nothing pinned, production keeps its images: ${err.message}`);
    process.exit(1);
  });
}
