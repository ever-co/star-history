import { useState, useEffect } from "react"
import { useAppStore } from "../store"
import utils from "@shared/common/utils"
import toast from "../helpers/toast"
import { SketchStarIcon } from "./SketchIcons"
import { absoluteApiUrl } from "../helpers/consts"
import { isOwnerTotal, ownerOf } from "@shared/common/owner-total"

const readmeOf = (series: string) => {
    if (isOwnerTotal(series)) {
        const owner = ownerOf(series)
        // An organisation's page on GitHub shows this file.
        return { name: `the ${owner} organization's`, url: `https://github.com/${owner}/.github/blob/HEAD/profile/README.md` }
    }
    return { name: series.split("/")[1], url: `https://github.com/${series}/blob/HEAD/README.md` }
}

const EmbedChart: React.FC = () => {
    const store = useAppStore()
    const [singleRepo, setSingleRepo] = useState<string | null>(null)

    useEffect(() => {
        setSingleRepo(store.repos.length === 1 ? store.repos[0] : null)
    }, [store.repos])

    const readme = singleRepo ? readmeOf(singleRepo) : null

    const buildQueryParams = (theme?: string) => {
        const type = store.chartMode === "Date" ? "date" : "timeline"
        let params = `repos=${store.repos.join(",")}&type=${type}`
        if (theme) params += `&theme=${theme}`
        if (store.useLogScale) params += `&logscale`
        params += `&legend=${store.legendPosition}`
        return params
    }

    // Absolute: this snippet gets pasted into a README on github.com, where a
    // same-origin "/svg?..." would resolve against github.com and 404.
    const apiBase = absoluteApiUrl()

    const embedCode = `## Star History\n\n[![Star History Chart](${apiBase}/svg?${buildQueryParams()})](${typeof window !== "undefined" ? window.location.href : ""})`

    const embedDarkModeCode = `## Star History\n\n<a href="${typeof window !== "undefined" ? window.location.href : ""}">\n <picture>\n   <source media="(prefers-color-scheme: dark)" srcset="${apiBase}/svg?${buildQueryParams("dark")}" />\n   <source media="(prefers-color-scheme: light)" srcset="${apiBase}/svg?${buildQueryParams()}" />\n   <img alt="Star History Chart" src="${apiBase}/svg?${buildQueryParams()}" />\n </picture>\n</a>`

    const handleCopyBtnClick = () => {
        utils.copyTextToClipboard(embedCode)
        toast.succeed("Embed markdown code copied")
    }

    const handleDarkModeCopyBtnClick = () => {
        utils.copyTextToClipboard(embedDarkModeCode)
        toast.succeed("Embed markdown code copied")
    }

    return (
        <div className="w-full h-auto px-3 mx-auto max-w-4xl flex flex-col justify-start items-center">
            <p className="leading-8 mb-3">
                <SketchStarIcon size={18} /> Show this chart on {readme ? readme.name : "your repository's"}{" "}
                {readme ? (
                    <a className="link-mono" href={readme.url} target="_blank">
                        README.md
                    </a>
                ) : (
                    <span className="font-mono text-gray-500">README.md</span>
                )}{" "}
                with the following code (
                <a className="link-mono" href="https://github.com/star-history/star-history?tab=readme-ov-file#sparkles-star-history-sparkles" target="_blank">
                    example
                </a>
                ):
            </p>
            <div className="w-full bg-gray-100 text-dark rounded-md shadow">
                <pre className="w-full p-4 font-mono break-all whitespace-pre-wrap text-sm">{embedCode}</pre>
                <div style={{ display: "flex" }}>
                    <p
                        className="text-center py-4 accent-bg text-white font-mono rounded-b-md cursor-pointer"
                        style={{
                            width: "70%",
                            borderBottomRightRadius: 0
                        }}
                        onClick={handleCopyBtnClick}
                    >
                        Copy to GitHub README.md
                    </p>
                    <div className="bg-gray-100" style={{ width: "1px" }} />
                    <p
                        className="text-center py-4 px-3 bg-gray-200 text-dark font-mono rounded-b-md cursor-pointer hover:bg-gray-300"
                        style={{
                            width: "30%",
                            minWidth: "max-content",
                            borderBottomLeftRadius: 0
                        }}
                        onClick={handleDarkModeCopyBtnClick}
                    >
                        (dark theme supported)
                    </p>
                </div>
            </div>
        </div>
    )
}

export default EmbedChart
