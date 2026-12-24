/** Conservative duplicate lookup shared by Lidarr imports and timeout recovery. */
import type { Prisma } from "@prisma/client";
import { escapeLikePattern } from "../../utils/likePattern";
import { asPlainObject } from "../../utils/plainObject";

function normalized(value: unknown): string {
    return typeof value === "string" ? value.toLowerCase().trim() : "";
}

/** Keep accents and punctuation when matching an artist and album. */
export function albumNames(input: unknown) {
    const fields = asPlainObject(input);
    return {
        artist: normalized(fields.artistName),
        album: normalized(fields.albumTitle),
    };
}

/** Reject incomplete pairs, including two missing names. */
export function hasAlbumNames(
    input: unknown,
    pair: ReturnType<typeof albumNames>,
): boolean {
    if (!pair.artist || !pair.album) return false;
    const candidate = albumNames(input);
    return candidate.artist === pair.artist && candidate.album === pair.album;
}

function nameFilter(
    field: string,
    value: string,
): Prisma.DownloadJobWhereInput {
    // JavaScript lowercases dotted I and final sigma differently from some
    // PostgreSQL collations. Use the longest unaffected literal to narrow the
    // result. Prisma uses LIKE with PostgreSQL's default backslash escape.
    const literal = value
        .split(/i\u0307|ς/u)
        .reduce(
            (longest, part) => (part.length > longest.length ? part : longest),
            "",
        );
    return {
        metadata: {
            path: [field],
            string_contains: escapeLikePattern(literal),
            mode: "insensitive",
        },
    };
}

/**
 * Match the full normalized pair after narrowing the projected rows in
 * PostgreSQL. A song job names its album too, but never stands for the album.
 */
export async function namedDownload(
    tx: Pick<Prisma.TransactionClient, "downloadJob">,
    input: unknown,
    where: Prisma.DownloadJobWhereInput,
) {
    const pair = albumNames(input);
    if (!pair.artist || !pair.album) return;
    const candidates = await tx.downloadJob.findMany({
        where: {
            AND: [
                where,
                { type: { not: "track" } },
                nameFilter("artistName", pair.artist),
                nameFilter("albumTitle", pair.album),
            ],
        },
        select: { id: true, metadata: true },
    });
    return candidates.find((job) => hasAlbumNames(job.metadata, pair));
}
