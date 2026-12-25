import {
    foldText,
    withoutAlbumEditions,
} from "@soundspan/media-metadata-contract";

/**
 * Name one release, so that its editions and its copies in other catalogs
 * agree. A single and an album can share a title.
 */
export function releaseKey(release: {
    title: string;
    artist: string;
    kind: string | null;
}): string {
    const { title, artist, kind } = release;
    const name = foldText(withoutAlbumEditions(title));
    return `${foldText(artist)}:${name}:${kind === "single" ? "single" : ""}`;
}
