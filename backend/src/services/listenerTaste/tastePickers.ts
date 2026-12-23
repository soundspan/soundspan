/** Searchable, cursor-paged artist and genre choices from the visible library. */
import type { Prisma } from "@prisma/client";
import { prisma } from "../../utils/db";
import { escapeLikePattern } from "../../utils/likePattern";
import { searchCatalogGenres } from "./genreCatalog";
import {
    toGenrePage,
    type ArtistChoice,
    type ArtistCursor,
    type GenreChoice,
    type GenreCursor,
    type PickerPage,
    type PickerQuery,
} from "./pickerPages";
import { LOCAL_ARTIST_WHERE, PLAYABLE_ARTIST_WHERE } from "./playableArtists";

interface ArtistRow {
    id: string;
    name: string;
    displayName: string | null;
}

function artistSearchWhere(q: string): Prisma.ArtistWhereInput {
    if (!q) return {};
    const contains = {
        contains: escapeLikePattern(q),
        mode: "insensitive",
    } as const;
    return { OR: [{ name: contains }, { displayName: contains }] };
}

function afterArtist(cursor: ArtistCursor | null): Prisma.ArtistWhereInput {
    if (!cursor) return {};
    return {
        OR: [
            { name: { gt: cursor.name } },
            { name: cursor.name, id: { gt: cursor.id } },
        ],
    };
}

function readArtistRows(
    local: boolean,
    q: string,
    cursor: ArtistCursor | null,
    take: number,
): Promise<ArtistRow[]> {
    const origin = local
        ? LOCAL_ARTIST_WHERE
        : { ...PLAYABLE_ARTIST_WHERE, NOT: LOCAL_ARTIST_WHERE };
    return prisma.artist.findMany({
        where: { AND: [origin, artistSearchWhere(q), afterArtist(cursor)] },
        select: { id: true, name: true, displayName: true },
        orderBy: [{ name: "asc" }, { id: "asc" }],
        take,
    });
}

/** List playable artists: local ones by name, then the ones only peers have. */
export async function listArtistChoices({
    q,
    limit,
    cursor,
}: PickerQuery<ArtistCursor>): Promise<PickerPage<ArtistChoice, ArtistCursor>> {
    const wanted = limit + 1;
    const local =
        cursor?.local === false
            ? []
            : await readArtistRows(true, q, cursor, wanted);
    const remote =
        local.length === wanted
            ? []
            : await readArtistRows(
                  false,
                  q,
                  cursor?.local === false ? cursor : null,
                  wanted - local.length,
              );
    const rows = [
        ...local.map((row) => ({ ...row, local: true })),
        ...remote.map((row) => ({ ...row, local: false })),
    ];
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
        items: page.map((row) => ({
            artistId: row.id,
            name: row.displayName ?? row.name,
            local: row.local,
        })),
        nextCursor:
            last && rows.length > limit
                ? { local: last.local, name: last.name, id: last.id }
                : null,
    };
}

/** List the genres of the visible library. */
export async function listGenreChoices(
    query: PickerQuery<GenreCursor>,
): Promise<PickerPage<GenreChoice, GenreCursor>> {
    const rows = await searchCatalogGenres({
        ...query,
        limit: query.limit + 1,
    });
    return toGenrePage(rows, query.limit);
}
