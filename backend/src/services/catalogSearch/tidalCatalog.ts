import { createHash } from "node:crypto";
import { z } from "zod";
import { prisma } from "../../utils/db";
import { coalesceInFlightByKey } from "../../utils/singleflight";
import { readTidalSession, TidalUnavailableError } from "../tidalCredentials";
import { qualifiedTidalTitle } from "../tidalTitle";
import { isTidalShared, SHARED_TIDAL_LISTENER } from "../tidalSharing";
import { tidalStreamingService } from "../tidalStreaming";
import {
    optionalCount,
    optionalIsrc,
    optionalText,
    parseRows,
    releaseKind,
} from "./parseRows";
import {
    ARTIST_LIMIT,
    type CatalogAlbum,
    type CatalogArtist,
    type CatalogPage,
    type CatalogPageRequest,
    type CatalogSong,
    hasNextPage,
    CATALOG_PAGE_SIZE,
} from "./types";

const tidalId = z.coerce.number().int().positive();
// The sidecar sends this text when TIDAL names no artist.
const knownArtist = z
    .string()
    .trim()
    .min(1)
    .refine((name) => name !== "Unknown");

const songRow = z
    .object({
        id: tidalId,
        title: z.string().trim().min(1),
        version: optionalText,
        artist: knownArtist,
        album: z.object({ title: optionalText }).nullish().catch(null),
        duration: optionalCount,
        isrc: optionalIsrc,
        thumbnailUrl: optionalText,
    })
    .transform((row): CatalogSong => ({
        provider: "tidal",
        id: `tidal:${row.id}`,
        title: qualifiedTidalTitle(row.title, row.version),
        artist: row.artist,
        album: row.album?.title ?? null,
        durationSec: row.duration,
        image: row.thumbnailUrl,
        isrc: row.isrc,
        mbid: null,
        listeners: null,
        tidalTrackId: row.id,
    }));

function pictureUrl(picture: string | null): string | null {
    return picture
        ? `https://resources.tidal.com/images/${picture.replace(/-/g, "/")}/320x320.jpg`
        : null;
}

const artistRow = z
    .object({ id: tidalId, name: knownArtist, picture: optionalText })
    .transform((row): CatalogArtist => ({
        provider: "tidal",
        id: `tidal:${row.id}`,
        name: row.name,
        image: pictureUrl(row.picture),
        mbid: null,
        listeners: null,
    }));

const albumRow = z
    .object({
        id: tidalId,
        title: z.string().trim().min(1),
        artist: knownArtist,
        cover: optionalText,
        type: releaseKind,
        releaseDate: optionalText,
        numberOfTracks: optionalCount,
    })
    .transform((row): CatalogAlbum => ({
        provider: "tidal",
        id: `tidal:${row.id}`,
        title: row.title,
        artist: row.artist,
        image: pictureUrl(row.cover),
        kind: row.type,
        year: Number(/^\d{4}/.exec(row.releaseDate ?? "")?.[0]) || null,
        trackCount: row.numberOfTracks,
    }));

const searchReply = z.object({
    tracks: z.array(z.unknown()),
    albums: z.array(z.unknown()),
    artists: z.array(z.unknown()),
});

/** Report whether this listener searches with a saved TIDAL account. */
async function hasSavedAccount(userId: string): Promise<boolean> {
    if (!(await tidalStreamingService.isEnabled())) return false;
    if (await isTidalShared()) return true;
    const settings = await prisma.userSettings.findUnique({
        where: { userId },
        select: { tidalOAuthJson: true },
    });
    return !!settings?.tidalOAuthJson;
}

/**
 * Run a read on the TIDAL session that serves this listener, which can be the
 * shared account. Null when TIDAL is off or the listener has no account. Throws
 * when a saved account does not open, which must not look like an empty page.
 */
export async function withTidalListener<T>(
    userId: string,
    read: (listener: string) => Promise<T>,
): Promise<T | null> {
    const result = await readTidalSession(
        userId,
        () => tidalStreamingService.isEnabled(),
        (_current, _retired, listener) => read(listener),
    );
    if (result === null && (await hasSavedAccount(userId)))
        throw new TidalUnavailableError("The saved TIDAL account did not open");
    return result;
}

/**
 * Name the TIDAL account behind a session. Accounts can see different catalogs,
 * so results stay with the account that found them, also after a new sign-in.
 */
export async function tidalAccountKey(listener: string): Promise<string> {
    const account =
        listener === SHARED_TIDAL_LISTENER
            ? await prisma.systemSettings.findUnique({
                  where: { id: "default" },
                  select: { tidalUserId: true, tidalCountryCode: true },
              })
            : await prisma.userSettings.findUnique({
                  where: { userId: listener },
                  select: { tidalOAuthJson: true },
              });
    return createHash("sha256")
        .update(JSON.stringify([listener, account]))
        .digest("hex")
        .slice(0, 32);
}

/** The session that searches, and the account behind it. */
export interface TidalSearcher {
    listener: string;
    account: string;
}

const running = new Map<string, Promise<z.infer<typeof searchReply>>>();

/** Load one reply. Search asks for songs and albums at once, and one has both. */
async function searchPage(
    { listener, account }: TidalSearcher,
    { query, page }: CatalogPageRequest,
    limit = CATALOG_PAGE_SIZE,
) {
    const offset = (page - 1) * limit;
    const key = JSON.stringify([account, query, limit, offset]);
    return coalesceInFlightByKey(running, key, async () =>
        searchReply.parse(
            await tidalStreamingService.search(listener, query, {
                limit,
                offset,
            }),
        ),
    );
}

/** Load one page of TIDAL albums for a session. */
export async function loadTidalAlbums(
    searcher: TidalSearcher,
    request: CatalogPageRequest,
): Promise<CatalogPage<CatalogAlbum>> {
    const reply = await searchPage(searcher, request);
    return {
        items: parseRows(reply.albums, albumRow),
        hasMore: hasNextPage(reply.albums.length, request.page),
    };
}

/** Load one page of TIDAL songs for a session. */
export async function loadTidalSongs(
    searcher: TidalSearcher,
    request: CatalogPageRequest,
): Promise<CatalogPage<CatalogSong>> {
    const { page } = request;
    const reply = await searchPage(searcher, request);
    return {
        items: parseRows(reply.tracks, songRow),
        hasMore: hasNextPage(reply.tracks.length, page),
    };
}

/** Load the TIDAL artists for a search. */
export async function loadTidalArtists(
    searcher: TidalSearcher,
    { query, userId }: CatalogPageRequest,
): Promise<CatalogPage<CatalogArtist>> {
    const request = { query, userId, page: 1 };
    const reply = await searchPage(searcher, request, ARTIST_LIMIT);
    return { items: parseRows(reply.artists, artistRow), hasMore: false };
}
