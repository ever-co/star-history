/**
 * Ever fork: tests for backend/allowlist.ts (the per-Host gate in front of /svg and /api/star-data).
 *
 * Run: backend/node_modules/.bin/tsx --test ever/test/*.test.ts
 */
import { test, beforeEach } from "node:test"
import assert from "node:assert/strict"
import {
    __setClockForTests,
    __setGitHubForTests,
    checkRepoPublic,
    isValidRepoName,
    listPublicRepos,
    loadAllowlistConfig,
    ownerListingStats,
    rejectedRepos,
    MAX_AGE_MS,
    REFRESH_MS as OWNER_REFRESH_MS,
    RETRY_MS as OWNER_RETRY_MS,
} from "../../backend/allowlist"

const HOST = "stats-github.ever.co"

const setLister = (listOwner: (owner: string) => Promise<string[]>) =>
    __setGitHubForTests({
        listOwner,
        isRepoPublic: async (repo) => {
            calls.push(`repo:${repo}`)
            return publicExact.has(repo)
        },
    })

/** What GitHub "lists" per owner, which exact entries are public, and how often it was asked. */
let listings: Record<string, string[]>
let publicExact: Set<string>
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
    // ever-co/ever-gauzy redirects to the public ever-co/gauzy; cloc-co/zero to the PRIVATE ever-co/zero.
    publicExact = new Set(["ever-co/ever-gauzy"])
    calls = []
    clock = 1_000_000_000
    __setClockForTests(() => clock)
    setLister(async (owner) => {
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

test("the combined owner/* chart is served only where the Host lists that wildcard", async () => {
    assert.deepEqual(await rejectedRepos(HOST, ["ever-co/*", "ever-co/gauzy"]), [])
    assert.deepEqual(await rejectedRepos(HOST, ["someone-else/*", "*/*"]), ["someone-else/*", "*/*"])
    assert.deepEqual(await rejectedRepos("stats-github.cloc.com", ["cloc-co/*", "ever-co/*"]), ["cloc-co/*", "ever-co/*"])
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

test("an exact entry whose repo is (or became) private is rejected", async () => {
    // cloc-co/zero redirects to the private ever-co/zero: it charted that repo until 2026-12-12.
    assert.deepEqual(await rejectedRepos("stats-github.cloc.com", ["cloc-co/zero"]), ["cloc-co/zero"])
})

test("an exact entry is checked once, then served from the cache", async () => {
    for (let i = 0; i < 5; i++) assert.deepEqual(await rejectedRepos(HOST, ["ever-co/ever-gauzy"]), [])
    assert.deepEqual(calls.filter((c) => c.startsWith("repo:")), ["repo:ever-co/ever-gauzy"])
})

test("an exact entry that goes private drops out after the next background refresh", async () => {
    assert.deepEqual(await rejectedRepos(HOST, ["ever-co/ever-gauzy"]), [])
    publicExact.delete("ever-co/ever-gauzy")
    tick(OWNER_REFRESH_MS)
    await rejectedRepos(HOST, ["ever-co/ever-gauzy"])
    await settle()
    assert.deepEqual(await rejectedRepos(HOST, ["ever-co/ever-gauzy"]), ["ever-co/ever-gauzy"])
})

test("a lookup with no successful read for MAX_AGE_MS fails closed", async () => {
    assert.deepEqual(await rejectedRepos(HOST, ["ever-co/gauzy"]), [])
    setLister(async () => {
        throw new Error("GitHub down for hours")
    })
    tick(MAX_AGE_MS)
    assert.deepEqual(await rejectedRepos(HOST, ["ever-co/gauzy"]), ["ever-co/gauzy"])
    assert.equal(ownerListingStats()["ever-co"].publicRepos, null)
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
    setLister(async () => {
        throw new Error("GitHub down")
    })
    assert.deepEqual(await rejectedRepos(HOST, ["ever-co/gauzy"]), ["ever-co/gauzy"])

    setLister(async () => listings["ever-co"])
    tick(OWNER_RETRY_MS)
    assert.deepEqual(await rejectedRepos(HOST, ["ever-co/gauzy"]), [])

    setLister(async () => {
        throw new Error("GitHub down again")
    })
    tick(OWNER_REFRESH_MS)
    await rejectedRepos(HOST, ["ever-co/gauzy"])
    await settle()
    assert.deepEqual(await rejectedRepos(HOST, ["ever-co/gauzy"]), [])
    assert.equal(ownerListingStats()["ever-co"].publicRepos, 2)
})

// --- the real GitHub reads, with a fake fetch ----------------------------------------

const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const repo = (full_name: string, isPrivate = false) => ({ full_name, private: isPrivate, visibility: isPrivate ? "private" : "public" })

test("listPublicRepos pages through an org and drops anything not public", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => repo(`Ever-Co/r${i}`))
    const page2 = [repo("ever-co/last"), repo("ever-co/secret", true), { full_name: "ever-co/internal", private: false, visibility: "internal" }]
    const urls: string[] = []
    const names = await listPublicRepos("ever-co", async (url) => {
        urls.push(url)
        return json(/[?&]page=1(&|$)/.test(url) ? page1 : page2)
    })
    assert.equal(names.length, 101)
    assert.equal(names[0], "ever-co/r0")
    assert.ok(names.includes("ever-co/last"))
    assert.ok(!names.includes("ever-co/secret") && !names.includes("ever-co/internal"))
    assert.equal(urls.length, 2)
    assert.ok(urls.every((u) => u.startsWith("https://api.github.com/orgs/ever-co/repos?type=public&")))
})

test("listPublicRepos falls back to /users/ for a user account", async () => {
    const urls: string[] = []
    const names = await listPublicRepos("someone", async (url) => {
        urls.push(url)
        return url.includes("/orgs/") ? json({ message: "Not Found" }, 404) : json([repo("someone/tool")])
    })
    assert.deepEqual(names, ["someone/tool"])
    assert.ok(urls[1].startsWith("https://api.github.com/users/someone/repos?type=owner&"))
})

test("listPublicRepos throws on any other error, so the last good listing is kept", async () => {
    await assert.rejects(listPublicRepos("ever-co", async () => json({ message: "boom" }, 502)), /502/)
})

test("checkRepoPublic follows the answer GitHub gives for the (possibly old) name", async () => {
    assert.equal(await checkRepoPublic("ever-co/ever-gauzy", async () => json(repo("ever-co/gauzy"))), true)
    assert.equal(await checkRepoPublic("cloc-co/zero", async () => json(repo("ever-co/zero", true))), false)
    assert.equal(await checkRepoPublic("ever-co/gone", async () => json({ message: "Not Found" }, 404)), false)
    await assert.rejects(checkRepoPublic("ever-co/x", async () => json({}, 500)), /500/)
})
