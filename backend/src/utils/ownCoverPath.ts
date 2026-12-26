import type { Request } from "express";

const COVER_ART_PATH = "/api/library/cover-art";
const FORWARDED_PARAMETERS = ["size", "token"] as const;

/**
 * Builds a redirect to a cover that stays on this server. The browser policy
 * blocks images from other hosts, also behind a redirect. An image request has
 * no authorization header, so the size and the query token must move along.
 */
export function ownCoverPath(
    query: Request["query"],
    coverUrl: string,
): string {
    const isOwnPath = coverUrl.startsWith(COVER_ART_PATH);
    const path = isOwnPath
        ? coverUrl
        : `${COVER_ART_PATH}?url=${encodeURIComponent(coverUrl)}`;
    const forwarded = FORWARDED_PARAMETERS.flatMap((name) => {
        const value = query[name];
        return typeof value === "string"
            ? [`${name}=${encodeURIComponent(value)}`]
            : [];
    });
    if (forwarded.length === 0) return path;
    return `${path}${path.includes("?") ? "&" : "?"}${forwarded.join("&")}`;
}
