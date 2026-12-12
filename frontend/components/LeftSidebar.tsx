import { useEffect, useState } from "react"
import Link from "next/link"
import leaderboardData from "@gh-data/leaderboard.json"
import weeklyRankingData from "@gh-data/weekly-ranking.json"
import starCountData from "@gh-data/star-count.json"
import { formatNumber } from "../helpers/format"
import { EASTER_EGG_REPOS } from "../helpers/consts"
import { currentBrand } from "../helpers/brand"

const leaderboard = leaderboardData as { updated_at: string; repos: { name: string; stars_total: number }[] }
const weeklyRanking = weeklyRankingData as { updated_at: string; repos: { name: string; new_stars: number; stars_total: number }[] }
const starCount = starCountData as { updated_at: string; tiers: { threshold: number; label: string; count: number }[] }

type Tab = "weekly" | "alltime" | "pyramid"

const tabs: { key: Tab; label: string }[] = [
    { key: "weekly", label: "Weekly" },
    { key: "alltime", label: "All-time" },
    { key: "pyramid", label: "Pyramid" },
]

const LeftSidebar: React.FC = () => {
    // Ever fork: default to All-time. Across our repos most weekly deltas are 0, so the
    // Weekly tab opened on a wall of "+0" and looked broken.
    const [activeTab, setActiveTab] = useState<Tab>("alltime")

    // Ever fork: one build serves every host, and each host is branded for one org, so list
    // only that org's repos (the backend charts both Ever orgs on both Ever hosts). Resolved
    // after mount like the rest of the brand; the list stays invisible until then so the
    // other orgs' rows never flash.
    const [org, setOrg] = useState<string | null>(null)
    useEffect(() => setOrg(currentBrand().org.toLowerCase()), [])
    const ownRepo = (name: string) => org !== null && name.toLowerCase().startsWith(`${org}/`)
    const orgRepos = leaderboard.repos.filter((r) => ownRepo(r.name))
    const tiers = starCount.tiers
        .map((t) => ({ ...t, count: orgRepos.filter((r) => r.stars_total >= t.threshold).length }))
        .filter((t) => t.threshold === 0 || t.count > 0)

    const items = activeTab === "weekly"
        ? weeklyRanking.repos.filter((r) => ownRepo(r.name)).map((r) => ({ name: r.name, metric: `+${formatNumber(r.new_stars)}`, metricClass: "accent-text" }))
        : orgRepos.map((r) => ({ name: r.name, metric: formatNumber(r.stars_total), metricClass: "text-gray-400 dark:text-gray-500" }))

    const updatedAt = activeTab === "weekly" ? weeklyRanking.updated_at
        : activeTab === "alltime" ? leaderboard.updated_at
        : starCount.updated_at

    return (
        <div className={`sidebar-sticky ${org === null ? "invisible" : ""}`}>
            <div className="pt-4">
                <div className="flex justify-center gap-4 mb-3">
                    {tabs.map((tab) => (
                        <button
                            key={tab.key}
                            onClick={() => setActiveTab(tab.key)}
                            className={`text-xs font-medium pb-1 border-b-2 transition-colors ${
                                activeTab === tab.key
                                    ? "text-gray-900 border-gray-900 dark:text-gray-100 dark:border-gray-100"
                                    : "text-gray-400 border-transparent hover:text-gray-600 dark:text-gray-500 dark:hover:text-gray-300"
                            }`}
                        >
                            {tab.label}
                        </button>
                    ))}
                </div>
                {activeTab === "pyramid" ? (
                    <div className="space-y-2 mt-1">
                        {tiers.filter((tier) => tier.threshold > 1).map((tier, _, filtered) => {
                            const total = tiers.find((t) => t.threshold === 0)?.count ?? filtered[filtered.length - 1].count
                            const widthPct = (tier.count / filtered[filtered.length - 1].count) * 100
                            const pct = (tier.count / total) * 100
                            const pctLabel = pct < 0.0001 ? `${pct.toFixed(5)}%` : pct < 0.001 ? `${pct.toFixed(4)}%` : pct < 0.01 ? `${pct.toFixed(3)}%` : pct < 0.1 ? `${pct.toFixed(2)}%` : `${pct.toFixed(1)}%`
                            return (
                                <div key={tier.threshold}>
                                    <div className="flex items-baseline justify-between text-xs mb-0.5">
                                        <span className="text-gray-700 font-medium dark:text-gray-200">
                                            ★ {tier.label}
                                        </span>
                                        <span className="text-gray-400 dark:text-gray-500">
                                            {formatNumber(tier.count)} <span className="text-gray-300">({pctLabel})</span>
                                        </span>
                                    </div>
                                    <div
                                        className="h-3 rounded-sm"
                                        style={{
                                            width: `${widthPct}%`,
                                            backgroundColor: "#16a34a",
                                        }}
                                    />
                                </div>
                            )
                        })}
                    </div>
                ) : (
                    <ol className="space-y-0.5">
                        {items.map((item, i) => {
                            const [orgName, repoName] = item.name.split("/")
                            return (
                                <li key={item.name} className="relative group">
                                    <Link
                                        href={`/${item.name.toLowerCase()}`}
                                        className="flex items-center gap-2 py-1 text-sm cursor-pointer"
                                    >
                                        <span className="text-xs text-gray-400 w-4 shrink-0 dark:text-gray-500">
                                            {i + 1}
                                        </span>
                                        <img
                                            src={`https://github.com/${orgName}.png?size=32`}
                                            alt=""
                                            width={16}
                                            height={16}
                                            className="rounded-full shrink-0"
                                        />
                                        <span className="truncate text-gray-700 group-hover:text-blue-600 dark:text-gray-300 dark:group-hover:text-blue-400">
                                            {repoName}
                                        </span>
                                        {EASTER_EGG_REPOS.has(item.name.toLowerCase()) ? (
                                            <span className="flex-1 min-w-0 relative h-6 lobster-container">
                                                <img
                                                    src="/assets/lobster.png"
                                                    alt="Lobster"
                                                    width={20}
                                                    height={20}
                                                    className="lobster-static absolute top-0 bottom-0 my-auto left-0"
                                                />
                                                <img
                                                    src="/assets/lobster-animated.gif"
                                                    alt="Lobster"
                                                    width={20}
                                                    height={20}
                                                    className="lobster-animated absolute top-0 bottom-0 my-auto left-0"
                                                />
                                            </span>
                                        ) : (
                                            <span className="flex-1 min-w-0" />
                                        )}
                                        <span className={`text-xs shrink-0 ${item.metricClass}`}>
                                            {item.metric}
                                        </span>
                                    </Link>
                                    <span className="pointer-events-none absolute left-full top-1/2 -translate-y-1/2 ml-2 hidden group-hover:block whitespace-nowrap rounded bg-gray-800 px-2 py-1 text-xs text-white shadow z-10">
                                        {item.name} {item.metric}
                                    </span>
                                </li>
                            )
                        })}
                    </ol>
                )}
                <p className="text-[10px] text-gray-300 mt-3">
                    Updated {updatedAt}
                </p>
            </div>
        </div>
    )
}

export default LeftSidebar
