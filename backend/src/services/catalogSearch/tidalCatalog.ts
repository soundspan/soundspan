import { createHash } from "node:crypto";
import { z } from "zod";
import { prisma } from "../../utils/db";
import { readTidalSession } from "../tidalCredentials";
import { SHARED_TIDAL_LISTENER } from "../tidalSharing";
import { tidalStreamingService } from "../tidalStreaming";
import { optionalCount, optionalText, parseRows } from "./parseRows";
import {
    ARTIST_LIMIT,
    type CatalogArtist,
    type CatalogPage,
    type CatalogPageRequest,
    type CatalogSong,
    hasNextPage,
    SONG_PAGE_SIZE,
} from "./types";

const tidalId = z.coerce.number().int().positive();
// The sidecar sends this text when TIDAL names no artist.
const knownArtist = z
    .string()
    .trim()
    .min(1)
    .refine((name) => name !== "Unknown");

// TIDAL names a remix, a live version or a remaster apart from the title.
function fullTitle(title: string, version: string | null): string {
    if (!version) return title;
    const label = version.toLowerCase();
    const isNamed = ["(", "[", "- "].some((start) =>
        title.toLowerCase().includes(start + label),
    );
    return isNamed ? title : `${title} (${version})`;
}

const songRow = z
    .object({
        id: tidalId,
        title: z.string().trim().min(1),
        version: optionalText,
        artist: knownArtist,
        album: z.object({ title: optionalText }).nullish().catch(null),
        duration: optionalCount,
        isrc: optionalText,
        thumbnailUrl: optionalText,
    })
    .transform((row): CatalogSong => ({
        provider: "tidal",
        id: `tidal:${row.id}`,
        title: fullTitle(row.title, row.version),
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

const searchReply = z.object({
    tracks: z.array(z.unknown()),
    artists: z.array(z.unknown()),
});

/**
 * Run a read on the TIDAL session that serves this listener, which can be the
 * shared account. Null when TIDAL is off or the listener has no session.
 */
export function withTidalListener<T>(
    userId: string,
    read: (listener: string) => Promise<T>,
): Promise<T | null> {
    return readTidalSession(
        userId,
        () => tidalStreamingService.isEnabled(),
        (_current, _retired, listener) => read(listener),
    );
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

/** Load one page of TIDAL songs for a session. */
export async function loadTidalSongs(
    listener: string,
    { query, page }: CatalogPageRequest,
): Promise<CatalogPage<CatalogSong>> {
    const reply = searchReply.parse(
        await tidalStreamingService.search(listener, query, {
            limit: SONG_PAGE_SIZE,
            offset: (page - 1) * SONG_PAGE_SIZE,
        }),
    );
    return {
        items: parseRows(reply.tracks, songRow),
        hasMore: hasNextPage(reply.tracks.length, page),
    };
}

/** Load the TIDAL artists for a search. */
export async function loadTidalArtists(
    listener: string,
    { query }: CatalogPageRequest,
): Promise<CatalogPage<CatalogArtist>> {
    const reply = searchReply.parse(
        await tidalStreamingService.search(listener, query, {
            limit: ARTIST_LIMIT,
            offset: 0,
        }),
    );
    return { items: parseRows(reply.artists, artistRow), hasMore: false };
}
