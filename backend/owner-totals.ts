/**
 * Ever fork: the combined star history of an owner's public repos, for the "owner/*" series.
 *
 * Read from gh/data/star-totals.json, which ever/seed-gh-data.mjs writes in the daily refresh.
 * Adding the repos up here instead would cost ~465 GitHub requests for ever-co in every pod:
 * two pods starting together would pass GitHub's 900 requests a minute, and a rate-limited
 * token stops every other chart too.
 */
import * as fs from "fs";
import * as path from "path";
import logger from "./logger.js";
import { starHistoryToRecords, type StarHistoryWeek, type StarRecord } from "../shared/common/star-history.js";

const TOTALS_PATH = path.join(process.cwd(), "..", "gh", "data", "star-totals.json");

export interface OwnerTotal {
  avatar_url: string;
  repos: number;
  stars_total: number;
  weeks: StarHistoryWeek[];
}

export interface OwnerTotals {
  /** The owner's combined star records, or null when there is no combined history for it. */
  records(owner: string, now?: number): StarRecord[] | null;
  avatarUrl(owner: string): string;
}

export const ownerTotalsFrom = (owners: Record<string, OwnerTotal>): OwnerTotals => {
  const byOwner = new Map(Object.entries(owners).map(([owner, total]) => [owner.toLowerCase(), total]));
  return {
    records: (owner, now = Date.now()) => {
      const total = byOwner.get(owner.toLowerCase());
      if (!total) return null;
      const records = starHistoryToRecords(total.weeks, now);
      return records.length > 0 ? records : null;
    },
    avatarUrl: (owner) => byOwner.get(owner.toLowerCase())?.avatar_url ?? "",
  };
};

/** A missing or unreadable file only turns the "owner/*" series off; repo charts do not need it. */
export const loadOwnerTotals = (file = TOTALS_PATH): OwnerTotals => {
  try {
    const { owners } = JSON.parse(fs.readFileSync(file, "utf-8"));
    logger.info(`Loaded combined star history of ${Object.keys(owners).join(", ")}`);
    return ownerTotalsFrom(owners);
  } catch (error: any) {
    logger.warn(`No combined star history from ${file}: ${error?.message ?? error}`);
    return ownerTotalsFrom({});
  }
};
