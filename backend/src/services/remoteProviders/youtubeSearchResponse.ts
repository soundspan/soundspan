import { asPlainObject, isPlainObject } from "../../utils/plainObject";
import { YouTubeReadStopped } from "./youtubeRetry";

/** Texts that the sidecar and the backend use for a missing artist. */
export const UNNAMED_YOUTUBE_ARTISTS: ReadonlySet<string> = new Set([
    "Unknown",
    "Unknown Artist",
]);

function resultList(value: unknown): unknown[] {
    const { results } = asPlainObject(value);
    if (!Array.isArray(results)) throw new YouTubeReadStopped();
    return results;
}

function searchRecord(item: unknown): item is Record<string, unknown> {
    // The canonical mapper accepts missing entries alongside usable results.
    if (item === null) return false;
    if (!isPlainObject(item)) throw new YouTubeReadStopped();
    for (const key of ["title", "artist", "videoId"] as const) {
        if (item[key] != null && typeof item[key] !== "string")
            throw new YouTubeReadStopped();
    }
    return true;
}

/** Check the catalog envelope and the fields used as text by the scorer. */
export function readYouTubeSearch(value: unknown) {
    const rows = resultList(value);
    const results = rows.filter(searchRecord);
    if (rows.length && !results.length) throw new YouTubeReadStopped();
    const { total } = asPlainObject(value);
    return {
        results,
        total:
            typeof total === "number" &&
            Number.isSafeInteger(total) &&
            total >= 0
                ? total
                : results.length,
    };
}

/** Preserve the original positions. Never score a row for a different query. */
export function readYouTubeBatch(value: unknown, expected: number) {
    const rows = resultList(value);
    if (rows.length !== expected) throw new YouTubeReadStopped();
    return rows.map((row) => {
        const { error } = asPlainObject(row);
        if (error != null && typeof error !== "string")
            throw new YouTubeReadStopped();
        return {
            ...readYouTubeSearch(row),
            error: error ? "search failed" : null,
        };
    });
}
