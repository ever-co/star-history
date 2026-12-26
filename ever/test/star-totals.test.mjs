/**
 * Ever fork: tests for ever/star-totals.mjs (the sum behind the "owner/*" chart).
 *
 * Run: node --test ever/test/star-totals.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { sumWeeks } from "../star-totals.mjs";

const OCT_4 = Date.UTC(2026, 9, 4) / 1000;
const OCT_11 = Date.UTC(2026, 9, 11) / 1000;

test("the same week of two repos is added day by day", () => {
  const gauzy = [{ week: OCT_11, total: 6, days: [1, 2, 3, 0, 0, 0, 0] }];
  const teams = [{ week: OCT_11, total: 5, days: [0, 1, 0, 0, 0, 0, 4] }];
  assert.deepEqual(sumWeeks([gauzy, teams]), [{ week: OCT_11, total: 11, days: [1, 3, 3, 0, 0, 0, 4] }]);
});

test("weeks only one repo has are kept, oldest first", () => {
  // GitHub answers newest week first, and a younger repo has fewer weeks.
  const older = [
    { week: OCT_11, total: 1, days: [1, 0, 0, 0, 0, 0, 0] },
    { week: OCT_4, total: 2, days: [0, 2, 0, 0, 0, 0, 0] },
  ];
  const younger = [{ week: OCT_11, total: 3, days: [3, 0, 0, 0, 0, 0, 0] }];
  const weeks = sumWeeks([older, younger]);
  assert.deepEqual(weeks.map((w) => [w.week, w.total]), [[OCT_4, 2], [OCT_11, 4]]);
});

test("the inputs are not changed, and no repos means no weeks", () => {
  const repo = [{ week: OCT_11, total: 1, days: [1, 0, 0, 0, 0, 0, 0] }];
  sumWeeks([repo, repo]);
  assert.deepEqual(repo[0].days, [1, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(sumWeeks([]), []);
});
