/**
 * Ever fork: the "owner/*" series, one line that adds up the stars of all of an owner's public
 * repos. It is written like the allowlist's wildcard and goes wherever a repo name goes: in
 * /svg?repos=, in /api/star-data?repos= and in the page's #hash.
 */
const OWNER_TOTAL = /^[a-z0-9][a-z0-9-]{0,38}\/\*$/i

export const isOwnerTotal = (name: string): boolean => OWNER_TOTAL.test(name)

export const ownerOf = (name: string): string => name.split("/")[0]

/** What a series is called on the chart. */
export const seriesLabel = (name: string): string => {
    if (isOwnerTotal(name)) return `${ownerOf(name)} (all repos)`
    return name
}

/** The owner a chart label belongs to, for both "owner/repo" and "owner (all repos)". */
export const ownerOfLabel = (label: string): string => label.split(/[/ ]/)[0]

export const githubUrl = (name: string): string => {
    if (isOwnerTotal(name)) return `https://github.com/${ownerOf(name)}`
    return `https://github.com/${name}`
}
