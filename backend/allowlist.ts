/**
 * Per-Host repo allowlist (Ever fork).
 *
 * Upstream star-history answers /svg for any repo on GitHub. This instance runs on
 * our own PATs, which are admins on our orgs' PRIVATE repos too, so it answers ONLY for
 * PUBLIC repos that a Host's allowlist covers.
 *
 * Config file: ever/allowlist.json (override the path with ALLOWLIST_FILE). Two kinds of entry:
 *
 *   "owner/*"     every public repo that owner has on GitHub right now, read from GitHub's own
 *                 listing (GET /orgs/{owner}/repos?type=public), not guessed from the name.
 *   "owner/repo"  one repo, used for the OLD names of renamed repos, which GitHub redirects but
 *                 no longer lists. Checked with GET /repos/{owner}/{repo} (following the redirect),
 *                 and served only while the repo it lands on is public: "cloc-co/zero" redirects to
 *                 the private ever-co/zero, and used to chart it.
 *
 * Both lookups are cached and refreshed the same way:
 *   - re-read every REFRESH_MS; a known-good answer is served at once while that happens;
 *   - a miss (a repo not in the listing, an entry not public) re-reads at most once per RETRY_MS
 *     and waits for it, so a repo opened a minute ago works on the next request, while a stream
 *     of made-up names cannot spend the PATs;
 *   - with no successful read in MAX_AGE_MS the answer is "no" (fail closed): a failed re-read
 *     keeps the last good one only that long, so a repo made private during an outage stops.
 *
 * A request may also name "owner/*" itself (the combined chart). That is allowed where the Host
 * lists the same wildcard, and only ever adds up public repos (ever/seed-gh-data.mjs).
 *
 * Callers must use normalizeRepo() and then the SAME normalized names for the cache key and
 * the GitHub URL. Any name that is not a valid GitHub "owner/repo" is rejected, so "..", "/"
 * or "?" can never reach a GitHub API URL built from it.
 *
 * If no config is found the allowlist is DISABLED and every repo is allowed, which
 * preserves upstream behaviour for anyone running this fork without the file.
 */
import * as fs from "fs";
import * as path from "path";
import logger from "./logger.js";
import { getNextToken, markTokenExhausted } from "./token.js";
import { isOwnerTotal } from "../shared/common/owner-total.js";

interface AllowlistConfig {
  default?: string[];
  hosts?: Record<string, string[]>;
}

const DEFAULT_PATH = path.join(process.cwd(), "..", "ever", "allowlist.json");

/** How old a lookup may get before it is re-read in the background. */
export const REFRESH_MS = 10 * 60 * 1000;
/** Minimum gap between two reads of one lookup (also after a failed read). */
export const RETRY_MS = 60 * 1000;
/** Without a successful read for this long, a lookup answers "no". */
export const MAX_AGE_MS = 60 * 60 * 1000;
const LISTING_PAGE_SIZE = 100;
const LISTING_MAX_PAGES = 20; // 2,000 repos per owner; ever-works has ~430 in all
const REQUEST_TIMEOUT_MS = 15000;

let enabled = false;
let fallback: string[] = [];
const byHost = new Map<string, string[]>();

/** Strip port and lowercase, so "Stats-GitHub.Ever.co:443" matches "stats-github.ever.co". */
const normalizeHost = (host: string): string =>
  host.trim().toLowerCase().replace(/:\d+$/, "");

/** The one spelling of a repo name used for the gate, the cache key and the GitHub URL. */
export const normalizeRepo = (repo: string): string => repo.trim().toLowerCase();

/**
 * GitHub's own rules, lowercased: an owner is 1-39 letters, digits or hyphens (no leading
 * hyphen); a repo name is 1-100 letters, digits, ".", "-" or "_", and never "." or "..".
 */
const REPO_NAME = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]{1,100}$/;
export const isValidRepoName = (repo: string): boolean => {
  const normalized = normalizeRepo(repo);
  if (!REPO_NAME.test(normalized)) return false;
  const name = normalized.slice(normalized.indexOf("/") + 1);
  return name !== "." && name !== "..";
};

const isWildcard = (pattern: string): boolean => pattern.endsWith("/*");
const ownerOf = (repo: string): string => repo.slice(0, repo.indexOf("/"));

// --- GitHub reads --------------------------------------------------------------------

export type GitHubGet = (url: string) => Promise<Response>;

const githubGet: GitHubGet = async (url) => {
  const token = getNextToken();
  if (!token) throw new Error("all GitHub tokens are rate-limited");
  const res = await fetch(url, {
    headers: {
      Authorization: `token ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "ever-star-history",
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (res.status === 403 || res.status === 429) markTokenExhausted(token);
  return res;
};

interface RepoJson {
  full_name?: string;
  private?: boolean;
  visibility?: string;
}

const isPublic = (r: RepoJson | null | undefined): boolean =>
  !!r && r.private === false && (r.visibility ?? "public") === "public";

/**
 * Lowercased full names of an owner's public repos: an organisation's, or if the owner is a
 * user, that user's. `type=public` and isPublic() both hold, so a token that can read the
 * owner's private repos still never returns one.
 */
export const listPublicRepos = async (owner: string, get: GitHubGet = githubGet): Promise<string[]> => {
  const sources = [
    `https://api.github.com/orgs/${owner}/repos?type=public`,
    // /users/{u}/repos lists only public repos (it takes all|owner|member, not "public").
    `https://api.github.com/users/${owner}/repos?type=owner`,
  ];
  for (const base of sources) {
    const repos: string[] = [];
    let page = 1;
    for (; page <= LISTING_MAX_PAGES; page++) {
      const res = await get(`${base}&per_page=${LISTING_PAGE_SIZE}&page=${page}`);
      // /orgs/{user} is a 404: fall through to /users/{user}.
      if (res.status === 404 && page === 1 && base.includes("/orgs/")) {
        await res.body?.cancel();
        break;
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`GitHub ${res.status} listing ${owner}'s repos`);
      }
      const items = (await res.json()) as RepoJson[];
      if (!Array.isArray(items)) throw new Error(`unexpected listing payload for ${owner}`);
      for (const r of items) {
        if (r.full_name && isPublic(r)) repos.push(normalizeRepo(r.full_name));
      }
      if (items.length < LISTING_PAGE_SIZE) return repos;
    }
    if (page > LISTING_MAX_PAGES) return repos;
  }
  return [];
};

/**
 * Whether `repo` is a public repository, following GitHub's redirect for a renamed or moved
 * one (to wherever it lives now). 404 = no such repo, or one the token cannot see: not public.
 */
export const checkRepoPublic = async (repo: string, get: GitHubGet = githubGet): Promise<boolean> => {
  const res = await get(`https://api.github.com/repos/${repo}`);
  if (res.status === 404) {
    await res.body?.cancel();
    return false;
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`GitHub ${res.status} for ${repo}`);
  }
  return isPublic((await res.json()) as RepoJson);
};

// --- cached lookups ------------------------------------------------------------------

interface Lookup<T> {
  value: T | null;
  /** When `value` was last read successfully (0 = never). */
  fetchedAt: number;
  /** When a read was last started, successful or not (throttles retries). */
  attemptedAt: number;
  inflight?: Promise<void>;
}

const newLookup = <T>(): Lookup<T> => ({ value: null, fetchedAt: 0, attemptedAt: 0 });

let listOwner: (owner: string) => Promise<string[]> = (owner) => listPublicRepos(owner);
let isRepoPublic: (repo: string) => Promise<boolean> = (repo) => checkRepoPublic(repo);
let now: () => number = Date.now;

const owners = new Map<string, Lookup<Set<string>>>();
const exactEntries = new Map<string, Lookup<boolean>>();

const lookupOf = <T>(map: Map<string, Lookup<T>>, key: string): Lookup<T> => {
  let lookup = map.get(key);
  if (!lookup) {
    lookup = newLookup<T>();
    map.set(key, lookup);
  }
  return lookup;
};

const refresh = <T>(what: string, lookup: Lookup<T>, load: () => Promise<T>): Promise<void> => {
  if (lookup.inflight) return lookup.inflight;
  lookup.attemptedAt = now();
  lookup.inflight = load()
    .then((value) => {
      lookup.value = value;
      lookup.fetchedAt = now();
    })
    .catch((error) => {
      // Keep the last good value; usable() stops trusting it after MAX_AGE_MS.
      logger.error(`Allowlist: could not read ${what} — ${error?.message ?? error}`);
    })
    .finally(() => {
      lookup.inflight = undefined;
    });
  return lookup.inflight;
};

const usable = <T>(lookup: Lookup<T>): boolean =>
  lookup.value !== null && now() - lookup.fetchedAt < MAX_AGE_MS;

/** Answers `hit(value)` from the cache, re-reading as the header comment describes. */
const ask = async <T>(what: string, lookup: Lookup<T>, load: () => Promise<T>, hit: (v: T) => boolean): Promise<boolean> => {
  const canRetry = now() - lookup.attemptedAt >= RETRY_MS;
  if (usable(lookup) && hit(lookup.value as T)) {
    if (now() - lookup.fetchedAt >= REFRESH_MS && canRetry) void refresh(what, lookup, load);
    return true;
  }
  if (lookup.inflight) await lookup.inflight;
  else if (canRetry) await refresh(what, lookup, load);
  return usable(lookup) && hit(lookup.value as T);
};

const loadOwner = (owner: string) => async (): Promise<Set<string>> => {
  const repos = new Set(await listOwner(owner));
  logger.info(`Allowlist: ${owner}/* = ${repos.size} public repo(s)`);
  return repos;
};

const ownerHasPublicRepo = (owner: string, repo: string): Promise<boolean> =>
  ask(`${owner}'s public repos`, lookupOf(owners, owner), loadOwner(owner), (repos) => repos.has(repo));

const exactEntryIsPublic = (repo: string): Promise<boolean> =>
  ask(`whether ${repo} is public`, lookupOf(exactEntries, repo), () => isRepoPublic(repo), (pub) => pub);

// --- config ------------------------------------------------------------------------

export const initAllowlist = (): void => {
  const file = process.env.ALLOWLIST_FILE || DEFAULT_PATH;

  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf-8");
  } catch {
    logger.warn(
      `No allowlist at ${file} — allowlist DISABLED, every repo will be served. ` +
        `Set ALLOWLIST_FILE to enable it.`
    );
    return;
  }

  let config: AllowlistConfig;
  try {
    config = JSON.parse(raw);
  } catch (error) {
    // Fail closed: a corrupt allowlist must never silently open the service up.
    logger.error(`Allowlist at ${file} is not valid JSON — refusing to start`, error);
    process.exit(-1);
  }

  loadAllowlistConfig(config);
  // Array.from, not spread: this tsconfig's target predates downlevelIteration.
  const total = Array.from(byHost.values()).reduce((n, r) => n + r.length, 0);
  logger.info(
    `Allowlist enabled from ${file}: ${byHost.size} host(s), ${total} entr(ies), ` +
      `default=${fallback.length === 0 ? "DENY-ALL" : `${fallback.length} entr(ies)`}`
  );

  // Read every wildcard owner's listing now, so the first visitor does not wait for it.
  for (const owner of wildcardOwners()) {
    void refresh(`${owner}'s public repos`, lookupOf(owners, owner), loadOwner(owner));
  }
};

/** Applies a parsed config. Exported for tests; initAllowlist() is the production path. */
export const loadAllowlistConfig = (config: AllowlistConfig): void => {
  byHost.clear();
  owners.clear();
  exactEntries.clear();
  fallback = (config.default ?? []).map(normalizeRepo);
  for (const [host, repos] of Object.entries(config.hosts ?? {})) {
    byHost.set(normalizeHost(host), repos.map(normalizeRepo));
  }
  enabled = true;
};

const wildcardOwners = (): string[] => {
  const all = [fallback, ...Array.from(byHost.values())].flat().filter(isWildcard).map((p) => p.slice(0, -2));
  return Array.from(new Set(all));
};

/** Repo patterns permitted on this Host. Empty array = nothing permitted. */
export const allowedFor = (host: string | undefined): string[] => {
  if (!enabled) return [];
  return byHost.get(normalizeHost(host ?? "")) ?? fallback;
};

export const isAllowlistEnabled = (): boolean => enabled;

/** For /healthz: what each wildcard resolved to, and when it was last read. */
export const ownerListingStats = (): Record<string, { publicRepos: number | null; listedAt: string | null }> => {
  const stats: Record<string, { publicRepos: number | null; listedAt: string | null }> = {};
  for (const [owner, lookup] of Array.from(owners.entries())) {
    stats[owner] = {
      publicRepos: usable(lookup) ? lookup.value!.size : null,
      listedAt: lookup.fetchedAt ? new Date(lookup.fetchedAt).toISOString() : null,
    };
  }
  return stats;
};

/** `repo` must already be normalized. */
const isAllowed = async (patterns: string[], repo: string): Promise<boolean> => {
  if (isOwnerTotal(repo)) return patterns.includes(repo);
  if (!isValidRepoName(repo)) return false;
  if (patterns.includes(repo)) return exactEntryIsPublic(repo);
  const owner = ownerOf(repo);
  if (!patterns.includes(`${owner}/*`)) return false;
  return ownerHasPublicRepo(owner, repo);
};

/**
 * Returns the repos from `repos` that this Host may NOT be served.
 * Empty result = the whole request is permitted. Pass normalized names (normalizeRepo) and
 * use those same names downstream.
 */
export const rejectedRepos = async (host: string | undefined, repos: string[]): Promise<string[]> => {
  if (!enabled) return [];
  const patterns = allowedFor(host);
  const verdicts = await Promise.all(repos.map((repo) => isAllowed(patterns, normalizeRepo(repo))));
  return repos.filter((_, i) => !verdicts[i]);
};

/** Test hooks: swap the GitHub reads and the clock. null restores the real one. */
export const __setGitHubForTests = (
  fns: { listOwner?: (owner: string) => Promise<string[]>; isRepoPublic?: (repo: string) => Promise<boolean> } | null
): void => {
  listOwner = fns?.listOwner ?? ((owner) => listPublicRepos(owner));
  isRepoPublic = fns?.isRepoPublic ?? ((repo) => checkRepoPublic(repo));
};
export const __setClockForTests = (fn: (() => number) | null): void => {
  now = fn ?? Date.now;
};
