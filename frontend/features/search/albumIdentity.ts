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

interface DatedRelease {
    title: string;
    year: number | null;
    trackCount: number | null;
}

const hasEdition = ({ title }: DatedRelease): boolean =>
    foldText(withoutAlbumEditions(title)) !== foldText(title);

/**
 * Report whether two albums only share their title, as the first albums of
 * Peter Gabriel do. A reissue often differs in one fact, so both must differ.
 */
export function isNamesake(a: DatedRelease, b: DatedRelease): boolean {
    const differs = (fact: "year" | "trackCount") =>
        a[fact] !== null && b[fact] !== null && a[fact] !== b[fact];
    return (
        differs("year") &&
        differs("trackCount") &&
        !hasEdition(a) &&
        !hasEdition(b)
    );
}
