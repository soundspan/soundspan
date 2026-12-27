/**
 * Artist radio: about 40% songs of the artist, the rest from similar artists in
 * the library. Similar artists come from Last.fm, then from shared genres.
 */
import { prisma } from "../utils/db";
import {
    TRACK_BROWSE_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../utils/librarySorting";
import { logger } from "../utils/logger";
import { getMergedGenres } from "../utils/metadataOverrides";
import { shuffleArray } from "../utils/shuffle";
import {
    getRadioArtistCapForLimit,
    getRelaxedRadioArtistCapForLimit,
    selectTracksWithArtistDiversity,
} from "./libraryRadioBuilder";
import {
    pickTracks,
    rejectRadio,
    type RadioPicks,
    type RadioQueueInput,
    type RadioRejection,
} from "./libraryRadioQueue";
import { loadNewestDislikedTrackIds } from "./trackDislikes";

/** Below this number of Last.fm matches, shared genres add more artists. */
const MIN_SIMILAR_ARTISTS = 5;
const ORIGINAL_ARTIST_SHARE = 0.4;
/** Vibe score of a song without enough analysis to compare. */
const NEUTRAL_VIBE_SCORE = 0.5;

interface VibeFeatures {
    bpm: number | null;
    energy: number | null;
    valence: number | null;
    danceability: number | null;
}

type AverageVibe = Record<keyof VibeFeatures, number>;

interface ArtistTrack extends VibeFeatures {
    id: string;
}

interface SimilarTrack extends ArtistTrack {
    artistId: string;
}

const trackVibeSelect = {
    id: true,
    bpm: true,
    energy: true,
    valence: true,
    danceability: true,
} as const;

function averageVibe(tracks: ArtistTrack[]): AverageVibe | null {
    const analyzed = tracks.filter((t) => t.bpm || t.energy || t.valence);
    if (analyzed.length === 0) return null;
    const average = (feature: keyof VibeFeatures) =>
        analyzed.reduce((sum, track) => sum + (track[feature] || 0), 0) /
        analyzed.length;
    return {
        bpm: average("bpm"),
        energy: average("energy"),
        valence: average("valence"),
        danceability: average("danceability"),
    };
}

/** Artists with an album in the library, except the station's artist. */
async function loadOtherLibraryArtistIds(artistId: string): Promise<string[]> {
    const ownedArtists = await prisma.ownedAlbum.findMany({
        select: { artistId: true },
        distinct: ["artistId"],
    });
    const libraryArtistIds = new Set(ownedArtists.map((o) => o.artistId));
    libraryArtistIds.delete(artistId);
    logger.debug(
        `[Radio:artist] Library has ${libraryArtistIds.size} other artists`,
    );
    return [...libraryArtistIds];
}

async function loadLastfmSimilarArtistIds(
    artistId: string,
    libraryArtistIds: string[],
): Promise<string[]> {
    const similarInLibrary = await prisma.similarArtist.findMany({
        where: {
            fromArtistId: artistId,
            toArtistId: { in: libraryArtistIds },
        },
        orderBy: { weight: "desc" },
        take: 15,
    });
    logger.debug(
        `[Radio:artist] Found ${similarInLibrary.length} Last.fm similar artists in library`,
    );
    return similarInLibrary.map((s) => s.toArtistId);
}

/** Count the genres that contain, or are part of, one of the other genres. */
function countSharedGenres(genres: string[], otherGenres: string[]): number {
    return genres.filter((genre) =>
        otherGenres.some(
            (other) =>
                other.toLowerCase().includes(genre.toLowerCase()) ||
                genre.toLowerCase().includes(other.toLowerCase()),
        ),
    ).length;
}

/** The ten library artists that share the most genres with the artist. */
async function findGenreMatchedArtistIds(
    artistId: string,
    libraryArtistIds: string[],
): Promise<string[]> {
    const artist = await prisma.artist.findUnique({
        where: { id: artistId },
        select: { genres: true, userGenres: true },
    });
    const artistGenres = getMergedGenres(artist || {});
    if (artistGenres.length === 0) return [];

    const candidates = await prisma.artist.findMany({
        where: { id: { in: libraryArtistIds } },
        select: { id: true, genres: true, userGenres: true },
    });
    return candidates
        .map((candidate) => ({
            id: candidate.id,
            score: countSharedGenres(artistGenres, getMergedGenres(candidate)),
        }))
        .filter((candidate) => candidate.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 10)
        .map((candidate) => candidate.id);
}

async function findSimilarArtistIds(artistId: string): Promise<string[]> {
    const libraryArtistIds = await loadOtherLibraryArtistIds(artistId);
    const similarIds = await loadLastfmSimilarArtistIds(
        artistId,
        libraryArtistIds,
    );
    if (
        similarIds.length >= MIN_SIMILAR_ARTISTS ||
        libraryArtistIds.length === 0
    ) {
        return similarIds;
    }
    const genreIds = await findGenreMatchedArtistIds(
        artistId,
        libraryArtistIds,
    );
    const combinedIds = [...new Set([...similarIds, ...genreIds])];
    logger.debug(
        `[Radio:artist] After genre matching: ${combinedIds.length} similar artists`,
    );
    return combinedIds;
}

async function loadSimilarTracks(
    artistIds: string[],
    dislikedIds: Set<string>,
): Promise<SimilarTrack[]> {
    if (artistIds.length === 0) return [];
    const rows = await prisma.track.findMany({
        where: {
            ...TRACK_VISIBLE_WHERE,
            ...TRACK_BROWSE_WHERE,
            album: { artistId: { in: artistIds } },
        },
        select: { ...trackVibeSelect, album: { select: { artistId: true } } },
    });
    const tracks = rows
        .filter((track) => !dislikedIds.has(track.id))
        .map(({ album, ...track }) => ({ ...track, artistId: album.artistId }));
    logger.debug(
        `[Radio:artist] Found ${tracks.length} tracks from similar artists`,
    );
    return tracks;
}

/** Score from 0 to 1 how close a song is to the artist's average vibe. */
function scoreVibe(track: VibeFeatures, average: AverageVibe): number {
    if (!track.bpm && !track.energy && !track.valence) {
        return NEUTRAL_VIBE_SCORE;
    }
    const scores: number[] = [];
    if (track.bpm && average.bpm) {
        // BPM within 20 = good match
        const bpmDiff = Math.abs(track.bpm - average.bpm);
        scores.push(Math.max(0, 1 - bpmDiff / 40));
    }
    for (const feature of ["energy", "valence", "danceability"] as const) {
        if (track[feature] !== null && average[feature]) {
            const diff = Math.abs((track[feature] || 0) - average[feature]);
            scores.push(1 - diff);
        }
    }
    if (scores.length === 0) return NEUTRAL_VIBE_SCORE;
    return scores.reduce((sum, score) => sum + score, 0) / scores.length;
}

/** Sort songs by closeness to the artist's vibe, if there is one to compare. */
function rankByVibe(
    tracks: SimilarTrack[],
    average: AverageVibe | null,
): SimilarTrack[] {
    if (!average || tracks.length === 0) return tracks;
    const ranked = tracks
        .map((track) => ({ track, score: scoreVibe(track, average) }))
        .sort((a, b) => b.score - a.score);
    logger.debug(
        `[Radio:artist] Applied vibe boost, top score: ${ranked[0].score.toFixed(2)}`,
    );
    return ranked.map(({ track }) => track);
}

/** Pick from the best matches first, with a limit per similar artist. */
function selectSimilarTracks(
    rankedTracks: SimilarTrack[],
    count: number,
    limit: number,
): SimilarTrack[] {
    const strictCap = getRadioArtistCapForLimit(limit);
    const relaxedCap = getRelaxedRadioArtistCapForLimit(limit);
    const selected = selectTracksWithArtistDiversity(
        [
            ...shuffleArray(rankedTracks.slice(0, count * 3)),
            ...rankedTracks.slice(count * 3),
        ],
        count,
        strictCap,
        relaxedCap,
    );
    const uniqueArtists = new Set(selected.map((t) => t.artistId)).size;
    logger.debug(
        `[Radio:artist] Similar artist diversity cap strict=${strictCap}, relaxed=${relaxedCap}, unique artists=${uniqueArtists}`,
    );
    return selected;
}

function mixArtistTracks(
    artistTracks: ArtistTrack[],
    similarTracks: SimilarTrack[],
    limit: number,
): string[] {
    const originalCount = Math.min(
        Math.ceil(limit * ORIGINAL_ARTIST_SHARE),
        artistTracks.length,
    );
    const similarCount = Math.min(limit - originalCount, similarTracks.length);
    const original = shuffleArray(artistTracks).slice(0, originalCount);
    const similar = selectSimilarTracks(similarTracks, similarCount, limit);
    logger.debug(
        `[Radio:artist] Final mix: ${original.length} original + ${similar.length} similar = ${original.length + similar.length} tracks`,
    );
    return [...original, ...similar].map((track) => track.id);
}

/** Songs of an artist mixed with songs of similar library artists. */
export async function buildArtistQueue({
    value: artistId,
    limit,
    userId,
}: RadioQueueInput): Promise<RadioPicks | RadioRejection> {
    if (!artistId) {
        return rejectRadio(400, "Artist ID required for artist radio");
    }
    logger.debug(`[Radio:artist] Starting artist radio for: ${artistId}`);
    const artistTracks = await prisma.track.findMany({
        where: {
            ...TRACK_VISIBLE_WHERE,
            ...TRACK_BROWSE_WHERE,
            album: { artistId },
        },
        select: trackVibeSelect,
    });
    logger.debug(
        `[Radio:artist] Found ${artistTracks.length} tracks from artist`,
    );
    if (artistTracks.length === 0) return pickTracks([]);

    const dislikedIds = new Set(await loadNewestDislikedTrackIds(userId));
    const average = averageVibe(artistTracks);
    logger.debug(`[Radio:artist] Artist vibe:`, average);
    const similarTracks = rankByVibe(
        await loadSimilarTracks(
            await findSimilarArtistIds(artistId),
            dislikedIds,
        ),
        average,
    );
    const allowedTracks = artistTracks.filter(({ id }) => !dislikedIds.has(id));
    return pickTracks(mixArtistTracks(allowedTracks, similarTracks, limit));
}

/** Artist radio for the library artist with this name, in any letter case. */
export async function buildArtistNameQueue(
    input: RadioQueueInput,
): Promise<RadioPicks | RadioRejection> {
    const name = (input.value ?? "").trim();
    if (!name) {
        return rejectRadio(
            400,
            "Artist name is required for artist-name radio",
        );
    }
    const artist = await prisma.artist.findFirst({
        where: { name: { equals: name, mode: "insensitive" } },
        select: { id: true },
    });
    if (!artist) return pickTracks([]);
    return buildArtistQueue({ ...input, value: artist.id });
}
