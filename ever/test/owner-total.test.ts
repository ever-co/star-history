/**
 * Ever fork: tests for the "owner/*" series (all of an owner's public repos as one line).
 *
 * Run: backend/node_modules/.bin/tsx --test ever/test/*.test.ts
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { loadOwnerTotals, ownerTotalsFrom } from "../../backend/owner-totals"
import { convertDataToChartData } from "../../shared/common/chart"
import { githubUrl, isOwnerTotal, ownerOfLabel, seriesLabel } from "../../shared/common/owner-total"

const OCT_4 = Date.UTC(2026, 9, 4) / 1000
const OCT_11 = Date.UTC(2026, 9, 11) / 1000
const OCT_20 = Date.UTC(2026, 9, 20)

const totals = ownerTotalsFrom({
    "ever-co": {
        avatar_url: "https://avatars.example.com/ever-co",
        repos: 85,
        stars_total: 14,
        weeks: [
            { week: OCT_4, total: 10, days: [0, 4, 0, 0, 6, 0, 0] },
            { week: OCT_11, total: 4, days: [0, 0, 4, 0, 0, 0, 0] },
        ],
    },
    empty: { avatar_url: "", repos: 3, stars_total: 0, weeks: [] },
})

test("only owner/* is an owner total", () => {
    assert.ok(isOwnerTotal("ever-co/*"))
    for (const name of ["ever-co/gauzy", "ever-co", "*/*", "/*", "ever-co/*/x", "ever-co/**", "../*"]) {
        assert.ok(!isOwnerTotal(name), name)
    }
})

test("the combined curve starts at the first star and ends at the total", () => {
    const records = totals.records("Ever-Co", OCT_20)!
    assert.equal(records[0].count, 4)
    assert.equal(records[records.length - 1].count, 14)
})

test("an owner without combined history, or without stars, has no curve", () => {
    assert.equal(totals.records("someone-else"), null)
    assert.equal(totals.records("empty"), null)
})

test("a missing data file turns the series off instead of failing the server", () => {
    assert.equal(loadOwnerTotals("no/such/star-totals.json").records("ever-co"), null)
})

test("the series has a readable name and links to the owner's page", () => {
    const starRecords = [{ date: "2026/10/04", count: 4 }]
    const names = ["ever-co/*", "ever-co/gauzy"]
    const chart = convertDataToChartData(names.map((repo) => ({ repo, starRecords, logoUrl: "" })), "Date")
    const labels = chart.datasets.map((d) => d.label)
    assert.deepEqual(labels, ["ever-co (all repos)", "ever-co/gauzy"])
    // One owner: the chart keeps the owner's logo in its title.
    assert.deepEqual(labels.map(ownerOfLabel), ["ever-co", "ever-co"])
    assert.equal(seriesLabel("ever-co/gauzy"), "ever-co/gauzy")
    assert.equal(githubUrl("ever-co/*"), "https://github.com/ever-co")
    assert.equal(githubUrl("ever-co/gauzy"), "https://github.com/ever-co/gauzy")
})
