/**
 * Adds up the star history of many repos, for the "owner/*" chart (all of an owner's public
 * repos as one line). Takes and returns GitHub's own weekly shape: { week, total, days }, where
 * `week` is the unix time of a Sunday and `days` has 7 counts. GitHub uses the same week starts
 * for every repo, so the sum is exact.
 */
export const sumWeeks = (histories) => {
  const daysByWeek = new Map();
  for (const { week, days } of histories.flat()) {
    const sum = daysByWeek.get(week) ?? [0, 0, 0, 0, 0, 0, 0];
    days.forEach((stars, day) => {
      sum[day] += Number(stars) || 0;
    });
    daysByWeek.set(week, sum);
  }

  const oldestFirst = [...daysByWeek].sort(([a], [b]) => a - b);
  return oldestFirst.map(([week, days]) => ({ week, total: sumOf(days), days }));
};

export const sumOf = (numbers) => numbers.reduce((sum, n) => sum + n, 0);
