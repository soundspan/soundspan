/**
 * Vibe radio: songs that sound like one source song, best match first. Artist,
 * genre and random songs follow when there are too few matches.
 */
import { prisma } from "../utils/db";
import {
    TRACK_BROWSE_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../utils/librarySorting";
import { logger } from "../utils/logger";
import { loadVibeRadioCandidateIds } from "./libraryRadioCache";
import {
    rejectRadio,
    type RadioPicks,
    type RadioQueueInput,
    type RadioRejection,
    type VibeSourceFeatures,
} from "./libraryRadioQueue";
import { fillVibeQueue } from "./libraryRadioVibeFallbacks";
import {
    isEnhanced,
    rankVibeMatches,
    vibeFeatureSelect,
} from "./libraryRadioVibeScoring";
import { withoutDislikedTracks } from "./trackDislikes";

function loadSourceTrack(trackId: string) {
    return prisma.track.findUnique({
        where: {
            id: trackId,
            ...TRACK_VISIBLE_WHERE,
            AND: [TRACK_BROWSE_WHERE],
        },
        include: {
            album: {
                select: {
                    artistId: true,
                    genres: true,
                    artist: { select: { id: true, name: true } },
                },
            },
        },
    });
}

type SourceTrack = NonNullable<Awaited<ReturnType<typeof loadSourceTrack>>>;

function logSourceTrack(source: SourceTrack): void {
    const enhanced = isEnhanced(source);
    logger.debug(
        `[Radio:vibe] Source: "${source.title}" by ${source.album.artist.name}`,
    );
    logger.debug(
        `[Radio:vibe] Analysis mode: ${enhanced ? "ENHANCED" : "STANDARD"}`,
    );
    logger.debug(
        `[Radio:vibe] Source features: BPM=${source.bpm}, Energy=${source.energy}, Valence=${source.valence}`,
    );
    if (!enhanced) return;
    logger.debug(
        `[Radio:vibe] ML Moods: Happy=${source.moodHappy}, Sad=${source.moodSad}, Relaxed=${source.moodRelaxed}, Aggressive=${source.moodAggressive}, Party=${source.moodParty}, Acoustic=${source.moodAcoustic}, Electronic=${source.moodElectronic}`,
    );
}

const toSourceFeatures = (source: SourceTrack): VibeSourceFeatures => ({
    bpm: source.bpm,
    energy: source.energy,
    valence: source.valence,
    arousal: source.arousal,
    danceability: source.danceability,
    keyScale: source.keyScale,
    instrumentalness: source.instrumentalness,
    // Enhanced mode features (all 7 ML mood predictions)
    moodHappy: source.moodHappy,
    moodSad: source.moodSad,
    moodRelaxed: source.moodRelaxed,
    moodAggressive: source.moodAggressive,
    moodParty: source.moodParty,
    moodAcoustic: source.moodAcoustic,
    moodElectronic: source.moodElectronic,
    analysisMode: isEnhanced(source) ? "enhanced" : "standard",
});

/** The genres of an album, which the database stores as unchecked JSON. */
const toGenreNames = (genres: SourceTrack["album"]["genres"]): string[] =>
    Array.isArray(genres) ? (genres as string[]) : [];

/** Rank the nearest songs by embedding with the audio features and tags. */
async function findVibeMatches(
    source: SourceTrack,
    sourceTrackId: string,
    userId: string | undefined,
): Promise<string[]> {
    const candidateIds = await withoutDislikedTracks(
        userId,
        await loadVibeRadioCandidateIds(sourceTrackId),
    );
    if (candidateIds.length === 0) return [];
    const candidates = await prisma.track.findMany({
        where: {
            ...TRACK_VISIBLE_WHERE,
            ...TRACK_BROWSE_WHERE,
            id: { in: candidateIds },
            analysisStatus: "completed",
        },
        select: vibeFeatureSelect,
    });
    logger.debug(
        `[Radio:vibe] Found ${candidates.length} analyzed tracks to compare`,
    );
    return candidates.length > 0 ? rankVibeMatches(source, candidates) : [];
}

/** Songs that sound like the source song, then songs from the fallbacks. */
export async function buildVibeQueue({
    value: sourceTrackId,
    limit,
    userId,
}: RadioQueueInput): Promise<RadioPicks | RadioRejection> {
    if (!sourceTrackId) {
        return rejectRadio(400, "Track ID required for vibe matching");
    }
    logger.debug(
        `[Radio:vibe] Starting vibe match for track: ${sourceTrackId}`,
    );
    const source = await loadSourceTrack(sourceTrackId);
    if (!source) return rejectRadio(404, "Track not found");
    logSourceTrack(source);

    const trackIds = await fillVibeQueue(
        await findVibeMatches(source, sourceTrackId, userId),
        {
            trackId: sourceTrackId,
            artistId: source.album.artistId,
            genres: toGenreNames(source.album.genres),
        },
        limit,
    );
    logger.debug(`[Radio:vibe] Final vibe queue: ${trackIds.length} tracks`);
    return {
        ok: true,
        trackIds,
        vibeSource: {
            trackId: sourceTrackId,
            features: toSourceFeatures(source),
        },
    };
}
