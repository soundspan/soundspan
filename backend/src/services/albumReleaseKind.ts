/** Release kinds that MusicBrainz, TIDAL and YouTube Music have in common. */
const ALBUM_RELEASE_KINDS = ["album", "ep", "single"] as const;

/** Kind of an album release. */
export type AlbumReleaseKind = (typeof ALBUM_RELEASE_KINDS)[number];

/** Read the kind a catalog reports. Null when it is missing or not in use here. */
export function readAlbumReleaseKind(value: unknown): AlbumReleaseKind | null {
    if (typeof value !== "string") return null;
    const kind = value.trim().toLowerCase();
    return ALBUM_RELEASE_KINDS.find((known) => known === kind) ?? null;
}

/**
 * Report whether a download of one kind must not bring the other. Catalogs
 * disagree on where an EP starts and ends, so the same release can be a single
 * or an album elsewhere. A single and an album with one title are two releases.
 */
export function isReleaseKindConflict(
    wanted: AlbumReleaseKind | null,
    found: AlbumReleaseKind | null,
): boolean {
    return (
        (wanted === "single" && found === "album") ||
        (wanted === "album" && found === "single")
    );
}
