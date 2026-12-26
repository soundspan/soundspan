/** The parts of a library artist page that need more than the artist row. */
import { discographyCacheTtlSeconds } from "../../services/metadata/discographyCachePolicy";
import { filterLibraryArtistReleaseGroups } from "../../services/metadata/discographyFiltering";
import { resolveAlbumCover } from "../../services/metadata/albumCoverResolver";
import {
    findFreshArtistCatalogReleaseGroups,
    logCatalogPersistenceError,
    persistCatalogReleaseGroups,
} from "../../services/metadata/catalogPersistence";
import { withFederatedTrackPlayback } from "../../services/federatedTrackPayload";
import type { readLibraryArtist } from "../../services/libraryArtistReads";
import { musicBrainzService } from "../../services/musicbrainz";
import { getSimilarArtists } from "../../services/musicData/similarArtists";
import { withinPageTime } from "../../services/musicData/sources";
import {
    getArtistTopSongs,
    type TopSong,
} from "../../services/musicData/topMusic";
import { buildSimilarArtistCards } from "../../services/similarArtistCards";
import { prisma } from "../../utils/db";
import { toErrorMessage } from "../../utils/errors";
import { logger } from "../../utils/logger";
import { isRealArtistMbid } from "../../utils/musicIds";
import { redisClient } from "../../utils/redis";
import {
    buildArtistTrackTitleIndex,
    filterDistinctDiscographyAlbums,
    findArtistTrackByTitle,
} from "./artistPageMatching";

const DAY_SECONDS = 24 * 60 * 60;
/** Seconds after which a failed discography lookup is tried again. */
const DISCOGRAPHY_RETRY_SECONDS = 120;
/** Songs and similar artists on the page. */
const PAGE_ROWS = 10;
const UNKNOWN_ALBUM = "Unknown Album";
const TRANSIENT_ERROR_CODES: ReadonlySet<string> = new Set([
    "ECONNRESET",
    "ECONNABORTED",
    "ETIMEDOUT",
    "EAI_AGAIN",
    "ENOTFOUND",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "ERR_SOCKET_CLOSED",
]);

type LibraryArtist = NonNullable<Awaited<ReturnType<typeof readLibraryArtist>>>;

/** Whether Redis holds rows. An empty list is worth a new lookup. */
function hasCachedRows(cached: string | null): cached is string {
    return Boolean(cached) && cached !== "NOT_FOUND" && cached !== "[]";
}

/** Keep rows for a day. An empty list can stem from an outage. */
async function cacheRows(key: string, rows: readonly unknown[]): Promise<void> {
    if (rows.length === 0) return;
    await redisClient.setEx(key, DAY_SECONDS, JSON.stringify(rows));
}

/** Store the real MusicBrainz id, unless another artist owns it. */
async function storeMbid(artistId: string, mbid: string): Promise<void> {
    const skip = () =>
        logger.debug(
            `MBID ${mbid} already exists for another artist, skipping update`,
        );
    try {
        // The check avoids noisy unique-constraint logs in common races.
        const owner = await prisma.artist.findUnique({
            where: { mbid },
            select: { id: true },
        });
        if (owner && owner.id !== artistId) return skip();
        await prisma.artist.update({
            where: { id: artistId },
            data: { mbid },
        });
    } catch (error) {
        // Another request can claim the id between the check and the update.
        if ((error as { code?: unknown }).code === "P2002") return skip();
        logger.error("Failed to update MBID:", error);
    }
}

/** MusicBrainz id for the lookups of the page. Searches for a missing one. */
export async function resolveArtistPageMbid(
    artist: LibraryArtist,
): Promise<string> {
    if (isRealArtistMbid(artist.mbid)) return artist.mbid;
    try {
        const [found] = await musicBrainzService.searchArtist(artist.name, 1);
        if (!found) return artist.mbid;
        await storeMbid(artist.id, found.id);
        return found.id;
    } catch (error) {
        logger.error("MusicBrainz search failed:", error);
        return artist.mbid;
    }
}

/** Read the release groups from the cache, the catalog or MusicBrainz. */
async function readReleaseGroups(
    artist: LibraryArtist,
    mbid: string,
    cacheKey: string,
): Promise<any[]> {
    const cached = await redisClient.get(cacheKey);
    if (cached && cached !== "NOT_FOUND") return JSON.parse(cached);
    const catalog = await findFreshArtistCatalogReleaseGroups({
        artistId: artist.id,
        catalogSyncedAt: artist.catalogSyncedAt,
    });
    const releaseGroups: any[] =
        catalog ??
        (await musicBrainzService.getReleaseGroups(mbid, ["album", "ep"], 100));
    await redisClient.setEx(
        cacheKey,
        discographyCacheTtlSeconds(releaseGroups.length),
        JSON.stringify(releaseGroups),
    );
    if (catalog === null) {
        void persistCatalogReleaseGroups({
            artistId: artist.id,
            releaseGroups,
        }).catch(logCatalogPersistenceError);
    }
    return releaseGroups;
}

async function readCachedCover(rgMbid: string): Promise<string | null> {
    try {
        const cached = await redisClient.get(`caa:${rgMbid}`);
        return cached && cached !== "NOT_FOUND" ? cached : null;
    } catch {
        return null;
    }
}

async function describeReleaseGroup(
    artist: LibraryArtist,
    rg: any,
    isOwned: boolean,
) {
    const coverUrl = await readCachedCover(rg.id);
    const firstRelease: string | undefined = rg["first-release-date"];
    return {
        id: rg.id,
        rgMbid: rg.id,
        title: rg.title,
        year: firstRelease ? parseInt(firstRelease.substring(0, 4)) : null,
        type: rg["primary-type"],
        coverUrl,
        coverArt: coverUrl,
        artistId: artist.id,
        owned: isOwned,
        trackCount: 0,
        tracks: [],
        source: "musicbrainz" as const,
    };
}

function isTransientError(error: any): boolean {
    const status = Number(error?.response?.status);
    return (
        TRANSIENT_ERROR_CODES.has(String(error?.code || "")) ||
        (status >= 500 && status <= 599)
    );
}

/** Log a failed discography lookup and hold back the next one for a while. */
async function noteDiscographyFailure(
    artist: LibraryArtist,
    cacheKey: string,
    error: unknown,
): Promise<void> {
    if (isTransientError(error))
        logger.warn(
            `[Artist] MusicBrainz discography lookup failed for ${artist.name}: ${toErrorMessage(error)}`,
        );
    else logger.error("Failed to fetch MusicBrainz discography:", error);
    try {
        await redisClient.setEx(
            cacheKey,
            DISCOGRAPHY_RETRY_SECONDS,
            JSON.stringify([]),
        );
    } catch (cacheError) {
        logger.debug(
            "[Artist] Failed to write transient discography fallback cache:",
            cacheError,
        );
    }
}

/**
 * Add albums that the library does not have. Library albums take precedence,
 * because they have files. `isComplete` is false when the lookup failed.
 */
export async function loadDiscography<
    Album extends Parameters<typeof filterDistinctDiscographyAlbums>[0][number],
>(artist: LibraryArtist, mbid: string, dbAlbums: Album[]) {
    if (!isRealArtistMbid(mbid)) return { albums: dbAlbums, isComplete: true };
    const cacheKey = `discography:${mbid}`;
    try {
        const owned = new Set(artist.ownedAlbums.map(({ rgMbid }) => rgMbid));
        const releaseGroups = filterLibraryArtistReleaseGroups(
            await readReleaseGroups(artist, mbid, cacheKey),
        );
        const external = await Promise.all(
            releaseGroups.map((rg: any) =>
                describeReleaseGroup(artist, rg, owned.has(rg.id)),
            ),
        );
        return {
            albums: [
                ...dbAlbums,
                ...filterDistinctDiscographyAlbums(dbAlbums, external),
            ],
            isComplete: true,
        };
    } catch (error) {
        await noteDiscographyFailure(artist, cacheKey, error);
        return { albums: dbAlbums, isComplete: false };
    }
}

function libraryTracksOf(artist: LibraryArtist) {
    return artist.albums.flatMap((album) =>
        album.tracks.map(({ federationPeer, ...track }) =>
            withFederatedTrackPlayback(track, federationPeer),
        ),
    );
}

type LibraryTrack = ReturnType<typeof libraryTracksOf>[number];
type PlayCounts = ReadonlyMap<string | null, number>;

async function loadPlayCounts(
    userId: string,
    tracks: readonly LibraryTrack[],
): Promise<PlayCounts> {
    const plays = await prisma.play.groupBy({
        by: ["trackId"],
        where: { userId, trackId: { in: tracks.map(({ id }) => id) } },
        _count: { id: true },
    });
    return new Map(plays.map((play) => [play.trackId, play._count.id]));
}

function describeLibraryTrack(track: LibraryTrack, playCounts: PlayCounts) {
    return {
        ...track,
        artist: track.album.artist,
        userPlayCount: playCounts.get(track.id) || 0,
        album: { ...track.album, coverArt: track.album.coverUrl },
    };
}

const toCount = (value: string | undefined): number =>
    value ? parseInt(value) : 0;

/** Describe a song that the library lacks. It has no album id. */
async function describeMissingSong(artist: LibraryArtist, song: TopSong) {
    const albumTitle: string = song.album?.["#text"] || UNKNOWN_ALBUM;
    const cover =
        albumTitle === UNKNOWN_ALBUM
            ? null
            : await resolveAlbumCover({
                  artistName: artist.name,
                  albumTitle,
              }).catch(() => null);
    return {
        id: `lastfm-${artist.mbid || artist.name}-${song.name}`,
        title: song.name,
        playCount: toCount(song.playcount),
        listeners: toCount(song.listeners),
        duration: toCount(song.duration),
        url: song.url,
        artist: { name: artist.name },
        album: { title: albumTitle, coverArt: cover?.url ?? null },
        userPlayCount: 0,
    };
}

async function readTopSongs(
    artist: LibraryArtist,
    mbid: string,
): Promise<TopSong[]> {
    const cacheKey = `top-tracks:${artist.id}`;
    const cached = await redisClient.get(cacheKey);
    if (hasCachedRows(cached)) return JSON.parse(cached);
    const songs = await withinPageTime(() =>
        getArtistTopSongs(
            isRealArtistMbid(mbid) ? mbid : "",
            artist.name,
            PAGE_ROWS,
        ),
    );
    await cacheRows(cacheKey, songs);
    return songs;
}

/**
 * The best-known songs of the artist, from the library where it has them.
 * Without a list of them, songs of the library stand in.
 */
export async function loadTopTracks(
    artist: LibraryArtist,
    mbid: string,
    userId: string,
) {
    const libraryTracks = libraryTracksOf(artist);
    const playCounts = await loadPlayCounts(userId, libraryTracks);
    const fallback = () =>
        libraryTracks
            .slice(0, PAGE_ROWS)
            .map((track) => describeLibraryTrack(track, playCounts));
    try {
        const songs = await readTopSongs(artist, mbid);
        if (songs.length === 0) return fallback();
        const tracksByTitle = buildArtistTrackTitleIndex(libraryTracks);
        return await Promise.all(
            songs.slice(0, PAGE_ROWS).map((song) => {
                const track = findArtistTrackByTitle(tracksByTitle, song.name);
                if (!track) return describeMissingSong(artist, song);
                return {
                    ...describeLibraryTrack(track, playCounts),
                    playCount: toCount(song.playcount),
                    listeners: toCount(song.listeners),
                };
            }),
        );
    } catch (error) {
        logger.error(`Failed to get top tracks for ${artist.name}:`, error);
        return fallback();
    }
}

/** Similar artists: those that enrichment stored, or else a new lookup. */
export async function loadSimilarArtists(artist: LibraryArtist, mbid: string) {
    const stored = artist.similarArtistsJson as
        { name: string; mbid: string | null; match: number }[] | null;
    if (stored && stored.length > 0)
        return buildSimilarArtistCards(stored.slice(0, PAGE_ROWS));
    const cacheKey = `similar-artists:${artist.id}`;
    const cached = await redisClient.get(cacheKey);
    if (hasCachedRows(cached)) return JSON.parse(cached);
    try {
        const cards = await buildSimilarArtistCards(
            await withinPageTime(() =>
                getSimilarArtists(
                    isRealArtistMbid(mbid) ? mbid : "",
                    artist.name,
                    PAGE_ROWS,
                ),
            ),
        );
        await cacheRows(cacheKey, cards);
        return cards;
    } catch (error) {
        logger.error("[Artist] Failed to fetch similar artists:", error);
        return [];
    }
}
