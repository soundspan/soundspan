/** Pin an outstanding provider request to the worker that submitted it. */
import { asPlainObject } from "../../utils/plainObject";
import { hasYoutubeAlbumAttempt } from "./youtubeAlbumTransfer";

/** One album queue claim also bounds the grace period for uncertain submissions. */
export const ALBUM_DOWNLOAD_CLAIM_TTL_MS = 15 * 60_000;

/** Providers with persisted transfer identities must survive a settings change. */
export function submittedAlbumSource(value: unknown) {
    const metadata = asPlainObject(value);
    if (hasYoutubeAlbumAttempt(metadata)) return "youtube";
    if (
        metadata.currentSource === "tidal" &&
        metadata.tidalAlbumId !== undefined
    )
        return "tidal";
    return null;
}

/** Give an in-flight POST time to finish. A YouTube receipt can be polled immediately. */
export function awaitingAlbumReceipt(value: unknown, now: number): boolean {
    const metadata = asPlainObject(value);
    const source = submittedAlbumSource(metadata);
    if (!source || typeof metadata.albumSubmittedAt !== "string") return false;
    if (source === "youtube" && metadata.youtubeAlbumJobId !== undefined)
        return false;
    const start = Date.parse(metadata.albumSubmittedAt);
    return (
        Number.isFinite(start) &&
        now - start < ALBUM_DOWNLOAD_CLAIM_TTL_MS &&
        start <= now + ALBUM_DOWNLOAD_CLAIM_TTL_MS
    );
}
