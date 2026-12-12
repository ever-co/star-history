/**
 * Ever fork: tests for backend/allowlist.ts (the per-Host gate in front of /svg and /api/star-data).
 *
 * Run: backend/node_modules/.bin/tsx --test ever/test/*.test.ts
 */
import { test, beforeEach } from "node:test"
import assert from "node:assert/strict"
import {
    __setClockForTests,
    __setOwnerListerForTests,
    isValidRepoName,
    loadAllowlistConfig,
    ownerListingStats,
    rejectedRepos,
    OWNER_REFRESH_MS,
    OWNER_RETRY_MS,
} from "../../backend/allowlist"

const HOST = "stats-github.ever.co"

/** What GitHub "lists" per owner, and how often it was asked. */
let listings: Record<string, string[]>
let calls: string[]
let clock: number

const tick = (ms: number) => {
    clock += ms
}
/** Let a background refresh finish. */
const settle = () => new Promise((r) => setImmediate(r))

beforeEach(() => {
    listings = {
        "ever-co": ["ever-co/gauzy", "ever-co/teams"],
        "ever-works": ["ever-works/awesome-mcp-servers"],
    }
    calls = []
    clock = 1_000_000_000
    __setClockForTests(() => clock)
    __setOwnerListerForTests(async (owner) => {
        calls.push(owner)
        if (!(owner in listings)) throw new Error(`no such owner ${owner}`)
        return listings[owner]
    })
    loadAllowlistConfig({
        default: [],
        hosts: {
            [HOST]: ["ever-co/*", "ever-works/*", "ever-co/ever-gauzy"],
            "stats-github.cloc.com": ["cloc-co/zero"],
        },
    })
})

test("isValidRepoName accepts GitHub names and rejects anything that could bend a URL", () => {
    for (const ok of ["ever-co/gauzy", "Ever-Co/Ever.Gauzy", "a/b", "ever-works/.github", "x/a_b-c.d"]) {
        assert.equal(isValidRepoName(ok), true, ok)
    }
    for (const bad of [
        "ever-co/..",
        "ever-co/.",
        "ever-co/../../user",
        "ever-co/x/y",
        "ever-co",
        "/gauzy",
        "ever-co/",
        "-ever/x",
        "ever-co/a?b",
        "ever-co/a#b",
        "ever-co/a b",
        "ever-co/%2e%2e",
        `ever-co/${"a".repeat(101)}`,
        `${"a".repeat(40)}/x`,
    ]) {
        assert.equal(isValidRepoName(bad), false, bad)
    }
})

test("a wildcard serves the owner's public repos, case-insensitively", async () => {
    assert.deepEqual(await rejectedRepos(HOST, ["ever-co/gauzy", "Ever-Co/Teams", "ever-works/awesome-mcp-servers"]), [])
})

test("a repo missing from the public listing (private, or made up) is rejected", async () => {
    assert.deepEqual(await rejectedRepos(HOST, ["ever-co/now", "ever-co/gauzy"]), ["ever-co/now"])
})

test("exact entries still work for names GitHub no longer lists (renamed repos)", async () => {
    assert.deepEqual(await rejectedRepos(HOST, ["ever-co/ever-gauzy"]), [])
})

test("owners and hosts not on the list are rejected without asking GitHub", async () => {
    assert.deepEqual(await rejectedRepos(HOST, ["facebook/react"]), ["facebook/react"])
    assert.deepEqual(await rejectedRepos("unknown.example", ["ever-co/gauzy"]), ["ever-co/gauzy"])
    assert.deepEqual(await rejectedRepos("stats-github.cloc.com", ["ever-co/gauzy"]), ["ever-co/gauzy"])
    assert.deepEqual(calls, [])
})

test("Host matching ignores case and port", async () => {
    assert.deepEqual(await rejectedRepos("Stats-GitHub.Ever.co:443", ["ever-co/gauzy"]), [])
})

test("invalid names are rejected before the listing is consulted", async () => {
    assert.deepEqual(await rejectedRepos(HOST, ["ever-co/..", "ever-co/../../user"]), ["ever-co/..", "ever-co/../../user"])
    assert.deepEqual(calls, [])
})

test("made-up names re-read the listing at most once per OWNER_RETRY_MS", async () => {
    await rejectedRepos(HOST, ["ever-co/gauzy"])
    assert.equal(calls.length, 1)
    for (let i = 0; i < 50; i++) {
        assert.deepEqual(await rejectedRepos(HOST, [`ever-co/nope-${i}`]), [`ever-co/nope-${i}`])
    }
    assert.equal(calls.length, 1, "no re-read inside the retry window")
    tick(OWNER_RETRY_MS)
    await rejectedRepos(HOST, ["ever-co/nope-again"])
    assert.equal(calls.length, 2, "one re-read once the window has passed")
})

test("a repo that becomes public starts working after one retry window, with no config change", async () => {
    assert.deepEqual(await rejectedRepos(HOST, ["ever-co/now"]), ["ever-co/now"])
    listings["ever-co"] = [...listings["ever-co"], "ever-co/now"]
    tick(OWNER_RETRY_MS)
    assert.deepEqual(await rejectedRepos(HOST, ["ever-co/now"]), [])
})

test("a known repo is served at once while a stale listing refreshes in the background", async () => {
    await rejectedRepos(HOST, ["ever-co/teams"])
    listings["ever-co"] = ["ever-co/gauzy"] // teams went private
    tick(OWNER_REFRESH_MS)
    assert.deepEqual(await rejectedRepos(HOST, ["ever-co/teams"]), [], "stale answer while refreshing")
    await settle()
    assert.deepEqual(await rejectedRepos(HOST, ["ever-co/teams"]), ["ever-co/teams"], "gone after the refresh")
})

test("concurrent requests share one listing read", async () => {
    await Promise.all([
        rejectedRepos(HOST, ["ever-co/gauzy"]),
        rejectedRepos(HOST, ["ever-co/teams"]),
        rejectedRepos(HOST, ["ever-co/gauzy", "ever-works/awesome-mcp-servers"]),
    ])
    assert.deepEqual(calls.sort(), ["ever-co", "ever-works"])
})

test("a failed listing fails closed, and a later failure keeps the last good listing", async () => {
    __setOwnerListerForTests(async () => {
        throw new Error("GitHub down")
    })
    assert.deepEqual(await rejectedRepos(HOST, ["ever-co/gauzy"]), ["ever-co/gauzy"])

    __setOwnerListerForTests(async () => listings["ever-co"])
    tick(OWNER_RETRY_MS)
    assert.deepEqual(await rejectedRepos(HOST, ["ever-co/gauzy"]), [])

    __setOwnerListerForTests(async () => {
        throw new Error("GitHub down again")
    })
    tick(OWNER_REFRESH_MS)
    await rejectedRepos(HOST, ["ever-co/gauzy"])
    await settle()
    assert.deepEqual(await rejectedRepos(HOST, ["ever-co/gauzy"]), [])
    assert.equal(ownerListingStats()["ever-co"].publicRepos, 2)
})
