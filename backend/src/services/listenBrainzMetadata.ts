/** Reads the open music metadata of ListenBrainz. It needs no account. */
import axios from "axios";
import { z } from "zod";
import { BRAND_USER_AGENT } from "../config/brand";
import { rateLimiter } from "./rateLimiter";

const API_URL = "https://api.listenbrainz.org/1";
const TIMEOUT_MS = 10_000;
/** Time in which lookups gather for one request. */
const COLLECT_MS = 50;
const MAX_IDS = 50;
/** Songs read to find the albums of a genre. */
const GENRE_SONGS = 50;

const tagRow = z.object({
    tag: z.string().trim().min(1),
    count: z.number(),
    /** Set for tags that MusicBrainz accepts as genres. */
    genre_mbid: z.string().nullish(),
});
const tagsOf = z.object({
    artist: z.array(tagRow).optional().catch([]),
    release_group: z.array(tagRow).optional().catch([]),
});
const artistReply = z.array(
    z.object({ artist_mbid: z.string(), tag: tagsOf.nullish() }),
);
const releaseGroupReply = z.record(
    z.string(),
    z.object({ tag: tagsOf.nullish() }),
);

const recordingIds = z.array(z.object({ recording_mbid: z.string().min(1) }));
const recordings = z.record(
    z.string(),
    z.object({
        artist: z.object({ name: z.string().trim().min(1) }),
        release: z
            .object({ name: z.string().trim().min(1) })
            .nullish()
            .catch(null),
    }),
);

async function get(
    path: string,
    params: Record<string, string | number>,
): Promise<unknown> {
    const { data } = await rateLimiter.execute("listenbrainz", () =>
        axios.get<unknown>(`${API_URL}${path}`, {
            params,
            headers: { "User-Agent": BRAND_USER_AGENT },
            timeout: TIMEOUT_MS,
        }),
    );
    return data;
}

/** What ListenBrainz can describe. */
export type ListenBrainzEntity = "artist" | "release_group";

type Tags = z.output<typeof tagRow>[];

/** Tags of every known id in a reply. */
function tagsById(
    entity: ListenBrainzEntity,
    reply: unknown,
): Map<string, Tags> {
    if (entity === "artist")
        return new Map(
            artistReply
                .parse(reply)
                .map(({ artist_mbid, tag }) => [
                    artist_mbid,
                    tag?.artist ?? [],
                ]),
        );
    return new Map(
        Object.entries(releaseGroupReply.parse(reply)).map(
            ([mbid, { tag }]) => [mbid, tag?.release_group ?? []],
        ),
    );
}

function toGenres(tags: Tags): string[] {
    return tags
        .filter(({ genre_mbid, count }) => Boolean(genre_mbid) && count > 0)
        .sort((left, right) => right.count - left.count)
        .map(({ tag }) => tag);
}

interface Waiting {
    mbid: string;
    resolve: (genres: string[]) => void;
    reject: (error: unknown) => void;
}

const waiting: Record<ListenBrainzEntity, Waiting[]> = {
    artist: [],
    release_group: [],
};

/** Ask for a group of ids at once and answer everybody who waits for one. */
async function answerGroup(
    entity: ListenBrainzEntity,
    group: readonly Waiting[],
): Promise<void> {
    try {
        const reply = await get(`/metadata/${entity}/`, {
            [`${entity}_mbids`]: [
                ...new Set(group.map(({ mbid }) => mbid)),
            ].join(","),
            inc: "tag",
        });
        const tags = tagsById(entity, reply);
        for (const { mbid, resolve } of group)
            resolve(toGenres(tags.get(mbid) ?? []));
    } catch (error) {
        for (const { reject } of group) reject(error);
    }
}

function answerWaiting(entity: ListenBrainzEntity): void {
    const all = waiting[entity].splice(0);
    for (let start = 0; start < all.length; start += MAX_IDS)
        void answerGroup(entity, all.slice(start, start + MAX_IDS));
}

/**
 * Genres of an artist or album, most voted first. Throws when it fails.
 * Enrichment asks for many albums at the same time. They share a request,
 * because ListenBrainz limits the number of requests.
 */
export function loadListenBrainzGenres(
    entity: ListenBrainzEntity,
    mbid: string,
): Promise<string[]> {
    return new Promise((resolve, reject) => {
        waiting[entity].push({ mbid: mbid.toLowerCase(), resolve, reject });
        if (waiting[entity].length === 1)
            setTimeout(() => answerWaiting(entity), COLLECT_MS);
    });
}

/**
 * Albums with well-known songs of a genre, one per artist. ListenBrainz picks
 * other songs at each call. Throws when the lookup fails.
 */
export async function loadListenBrainzGenreAlbums(
    genre: string,
): Promise<{ name: string; artist: { name: string } }[]> {
    const songs = recordingIds.parse(
        await get("/lb-radio/tags", {
            tag: genre.trim().toLowerCase(),
            operator: "or",
            // The better known half of the songs
            pop_begin: 50,
            pop_end: 100,
            count: GENRE_SONGS,
        }),
    );
    if (songs.length === 0) return [];
    const found = recordings.parse(
        await get("/metadata/recording/", {
            recording_mbids: songs.map((song) => song.recording_mbid).join(","),
            inc: "artist release",
        }),
    );
    const albums = new Map<
        string,
        { name: string; artist: { name: string } }
    >();
    for (const { recording_mbid } of songs) {
        if (!Object.hasOwn(found, recording_mbid)) continue;
        const { artist, release } = found[recording_mbid];
        if (!release || albums.has(artist.name)) continue;
        albums.set(artist.name, {
            name: release.name,
            artist: { name: artist.name },
        });
    }
    return [...albums.values()];
}
