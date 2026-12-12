/**
 * Per-Host repo allowlist (Ever fork).
 *
 * Upstream star-history answers /svg for any repo on GitHub. This instance runs on
 * our own PATs, so it answers ONLY for the repos a Host's allowlist covers.
 *
 * Config file: ever/allowlist.json (override the path with ALLOWLIST_FILE). Two kinds of entry:
 *
 *   "owner/repo"  an exact repo. Used for the OLD names of renamed repos, which GitHub still
 *                 redirects but no longer lists under the owner.
 *   "owner/*"     every PUBLIC repo that owner has on GitHub right now. Resolved from GitHub's
 *                 own listing (GET /orgs/{owner}/repos?type=public), not from the name, so:
 *                   - a new or newly opened repo starts working with no edit here (the listing
 *                     is re-read every OWNER_REFRESH_MS, and at most once per OWNER_RETRY_MS
 *                     when a request names a repo the listing does not have yet);
 *                   - a PRIVATE repo never matches, even though our PAT can read it, so its
 *                     stars (and its existence) cannot leak through a public chart;
 *                   - a made-up name costs no PAT call: it is not in the listing, and the
 *                     listing is re-read at most once a minute however many names arrive.
 *
 * Any name that is not a valid GitHub "owner/repo" is rejected before matching, so "..",
 * "/" or "?" can never reach a GitHub API URL built from it.
 *
 * If no config is found the allowlist is DISABLED and every repo is allowed, which
 * preserves upstream behaviour for anyone running this fork without the file.
 */
import * as fs from "fs";
import * as path from "path";
import logger from "./logger.js";
import { getNextToken, markTokenExhausted } from "./token.js";

interface AllowlistConfig {
  default?: string[];
  hosts?: Record<string, string[]>;
}

const DEFAULT_PATH = path.join(process.cwd(), "..", "ever", "allowlist.json");

/** How old an owner's public-repo listing may get before it is re-read. */
export const OWNER_REFRESH_MS = 10 * 60 * 1000;
/** Minimum gap between two reads of one owner's listing (also after a failed read). */
export const OWNER_RETRY_MS = 60 * 1000;
const LISTING_PAGE_SIZE = 100;
const LISTING_MAX_PAGES = 20; // 2,000 repos per owner; ever-works has ~430 in all
const LISTING_TIMEOUT_MS = 15000;

let enabled = false;
let fallback: string[] = [];
const byHost = new Map<string, string[]>();

/** Strip port and lowercase, so "Stats-GitHub.Ever.co:443" matches "stats-github.ever.co". */
const normalizeHost = (host: string): string =>
  host.trim().toLowerCase().replace(/:\d+$/, "");

const normalizeRepo = (repo: string): string => repo.trim().toLowerCase();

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

// --- owner listings (what "owner/*" means) -----------------------------------------

/** Lowercased full names of an owner's public repos, as GitHub lists them. */
export type OwnerLister = (owner: string) => Promise<string[]>;

interface OwnerListing {
  repos: Set<string>;
  /** When `repos` was last read successfully (0 = never). */
  fetchedAt: number;
  /** When a read was last started, successful or not (throttles retries). */
  attemptedAt: number;
  inflight?: Promise<void>;
}

const owners = new Map<string, OwnerListing>();

const githubGet = async (url: string): Promise<Response> => {
  const token = getNextToken();
  if (!token) throw new Error("all GitHub tokens are rate-limited");
  const res = await fetch(url, {
    headers: {
      Authorization: `token ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "ever-star-history",
    },
    signal: AbortSignal.timeout(LISTING_TIMEOUT_MS),
  });
  if (res.status === 403 || res.status === 429) markTokenExhausted(token);
  return res;
};

/**
 * Every public repo of an organisation (or, if the owner is a user, of that user).
 * `type=public` and the `private` check below both hold, so a token that can read the
 * owner's private repos still never returns one.
 */
const listPublicReposFromGitHub: OwnerLister = async (owner) => {
  const repos: string[] = [];
  const sources = [
    `https://api.github.com/orgs/${owner}/repos?type=public`,
    // /users/{u}/repos lists only public repos (it takes all|owner|member, not "public").
    `https://api.github.com/users/${owner}/repos?type=owner`,
  ];
  for (const base of sources) {
    for (let page = 1; page <= LISTING_MAX_PAGES; page++) {
      const res = await githubGet(`${base}&per_page=${LISTING_PAGE_SIZE}&page=${page}`);
      // /orgs/{user} is a 404: fall through to /users/{user}.
      if (res.status === 404 && page === 1 && base.includes("/orgs/")) break;
      if (!res.ok) throw new Error(`GitHub ${res.status} listing ${owner}'s repos`);
      const items = (await res.json()) as { full_name?: string; private?: boolean; visibility?: string }[];
      for (const r of items) {
        if (r.full_name && r.private === false && (r.visibility ?? "public") === "public") {
          repos.push(r.full_name.toLowerCase());
        }
      }
      if (items.length < LISTING_PAGE_SIZE) return repos;
    }
    if (repos.length > 0) return repos;
  }
  return repos;
};

let lister: OwnerLister = listPublicReposFromGitHub;
let now: () => number = Date.now;

const refreshOwner = (owner: string, listing: OwnerListing): Promise<void> => {
  if (listing.inflight) return listing.inflight;
  listing.attemptedAt = now();
  listing.inflight = lister(owner)
    .then((repos) => {
      listing.repos = new Set(repos.map(normalizeRepo));
      listing.fetchedAt = now();
      logger.info(`Allowlist: ${owner}/* = ${listing.repos.size} public repo(s)`);
    })
    .catch((error) => {
      // Keep serving the last good listing; with none, the owner's wildcard matches nothing
      // (fail closed) until a later read succeeds.
      logger.error(`Allowlist: could not list ${owner}'s public repos — ${error?.message ?? error}`);
    })
    .finally(() => {
      listing.inflight = undefined;
    });
  return listing.inflight;
};

const listingOf = (owner: string): OwnerListing => {
  let listing = owners.get(owner);
  if (!listing) {
    listing = { repos: new Set(), fetchedAt: 0, attemptedAt: 0 };
    owners.set(owner, listing);
  }
  return listing;
};

/** True if `repo` (normalized, valid) is one of `owner`'s public repos. */
const ownerHasPublicRepo = async (owner: string, repo: string): Promise<boolean> => {
  const listing = listingOf(owner);
  const canRetry = now() - listing.attemptedAt >= OWNER_RETRY_MS;
  const stale = now() - listing.fetchedAt >= OWNER_REFRESH_MS;

  if (listing.repos.has(repo)) {
    // Known repo: answer now, refresh a stale listing in the background (so a repo that
    // went private drops out within OWNER_REFRESH_MS).
    if (stale && canRetry) void refreshOwner(owner, listing);
    return true;
  }
  // Unknown repo: it may have just been created, opened or renamed. Re-read and wait, but
  // at most once per OWNER_RETRY_MS, so a stream of made-up names cannot spend the PATs.
  if (listing.inflight) await listing.inflight;
  else if (canRetry) await refreshOwner(owner, listing);
  return listing.repos.has(repo);
};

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
    void refreshOwner(owner, listingOf(owner));
  }
};

/** Applies a parsed config. Exported for tests; initAllowlist() is the production path. */
export const loadAllowlistConfig = (config: AllowlistConfig): void => {
  byHost.clear();
  owners.clear();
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

/** For /healthz: how many public repos each wildcard owner resolved to, and when. */
export const ownerListingStats = (): Record<string, { publicRepos: number; listedAt: string | null }> => {
  const stats: Record<string, { publicRepos: number; listedAt: string | null }> = {};
  for (const [owner, listing] of Array.from(owners.entries())) {
    stats[owner] = {
      publicRepos: listing.repos.size,
      listedAt: listing.fetchedAt ? new Date(listing.fetchedAt).toISOString() : null,
    };
  }
  return stats;
};

const isAllowed = async (patterns: string[], repo: string): Promise<boolean> => {
  if (!isValidRepoName(repo)) return false;
  if (patterns.includes(repo)) return true;
  const owner = ownerOf(repo);
  if (!patterns.includes(`${owner}/*`)) return false;
  return ownerHasPublicRepo(owner, repo);
};

/**
 * Returns the repos from `repos` that this Host may NOT be served.
 * Empty result = the whole request is permitted.
 */
export const rejectedRepos = async (host: string | undefined, repos: string[]): Promise<string[]> => {
  if (!enabled) return [];
  const patterns = allowedFor(host);
  const verdicts = await Promise.all(repos.map((repo) => isAllowed(patterns, normalizeRepo(repo))));
  return repos.filter((_, i) => !verdicts[i]);
};

/** Test hooks: swap the GitHub listing and the clock. */
export const __setOwnerListerForTests = (fn: OwnerLister | null): void => {
  lister = fn ?? listPublicReposFromGitHub;
};
export const __setClockForTests = (fn: (() => number) | null): void => {
  now = fn ?? Date.now;
};
