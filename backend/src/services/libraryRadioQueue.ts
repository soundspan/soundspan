/**
 * Turns the songs that a radio builder picked into the queue a listener gets.
 * The builders decide which songs fit. This module leaves out disliked songs,
 * limits artists, applies the listener's preferences and loads the tracks.
 */
import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import { separateArtists } from "../utils/separateArtists";
import { shuffleArray } from "../utils/shuffle";
import {
    diversifyIds,
    loadRadioTracks,
    type RadioTrackRow,
} from "./libraryRadioStationSelection";
import { transformRadioTrack } from "./libraryRadioTrackResponse";
import { logVibeQueue } from "./libraryRadioVibeLog";
import { buildTrackPreferenceScoreMapForUser } from "./libraryTrackPreferences";
import { withoutDislikedTracks } from "./trackDislikes";
import { applyTrackPreferenceOrderBias } from "./trackPreference";

/** The part of a radio request that builders read. */
export interface RadioQueueInput {
    value?: string;
    limit: number;
    userId?: string;
}

/** Audio features of the source song, which the player shows next to a match. */
export interface VibeSourceFeatures {
    bpm: number | null;
    energy: number | null;
    valence: number | null;
    arousal: number | null;
    danceability: number | null;
    keyScale: string | null;
    instrumentalness: number | null;
    moodHappy: number | null;
    moodSad: number | null;
    moodRelaxed: number | null;
    moodAggressive: number | null;
    moodParty: number | null;
    moodAcoustic: number | null;
    moodElectronic: number | null;
    analysisMode: "enhanced" | "standard";
}

/** Songs that a builder picked, best first where the station keeps the order. */
export interface RadioPicks {
    ok: true;
    trackIds: string[];
    vibeSource?: { trackId: string; features: VibeSourceFeatures };
}

/** A request that a builder cannot serve. */
export interface RadioRejection {
    ok: false;
    status: 400 | 401 | 403 | 404;
    message: string;
}

/** One radio type: its builder and how its queue is finished. */
export interface RadioStation {
    /** Name in log lines. */
    name: string;
    build: (input: RadioQueueInput) => Promise<RadioPicks | RadioRejection>;
    /** Start from the builder's order instead of shuffling the songs. */
    keepsOrder: boolean;
    /** The builder already limits how often one artist appears. */
    limitsArtists: boolean;
    /** Leave out disliked songs and move preferred songs forward. */
    recommends: boolean;
}

/** The body of a radio response. */
interface RadioQueue {
    tracks: ReturnType<typeof transformRadioTrack>[];
    sourceFeatures?: VibeSourceFeatures;
}

/** Report the songs that a builder picked. */
export const pickTracks = (trackIds: string[]): RadioPicks => ({
    ok: true,
    trackIds,
});

/** Report why a builder cannot serve a request. */
export const rejectRadio = (
    status: RadioRejection["status"],
    message: string,
): RadioRejection => ({ ok: false, status, message });

/** Cut the picks to the queue length without letting one artist dominate. */
async function selectQueueIds(
    station: RadioStation,
    trackIds: string[],
    limit: number,
): Promise<string[]> {
    if (station.keepsOrder) return trackIds.slice(0, limit);
    if (station.limitsArtists) return shuffleArray(trackIds).slice(0, limit);

    const selected = await diversifyIds(trackIds, limit, prisma);
    logger.debug(
        `[Radio:${station.name}] Artist-weighted selection: ${selected.length}/${Math.min(trackIds.length, limit * 4)} tracks`,
    );
    return selected.slice(0, limit);
}

async function applyPreferences(
    station: RadioStation,
    trackIds: string[],
    userId: string | undefined,
): Promise<string[]> {
    const scores = await buildTrackPreferenceScoreMapForUser(userId, trackIds);
    if (scores.size === 0) return trackIds;
    logger.debug(
        `[Radio:${station.name}] Applied light preference weighting using ${scores.size} track preferences`,
    );
    return applyTrackPreferenceOrderBias(trackIds, scores);
}

/** Restore the order of `trackIds`, which an `IN` query does not keep. */
function sortByIds(rows: RadioTrackRow[], trackIds: string[]): RadioTrackRow[] {
    const rowById = new Map(rows.map((row) => [row.id, row]));
    return trackIds.flatMap((id) => rowById.get(id) ?? []);
}

/** Finish the queue of a station from the songs that its builder picked. */
export async function finishRadioQueue(
    station: RadioStation,
    { limit, userId }: RadioQueueInput,
    { trackIds, vibeSource }: RadioPicks,
): Promise<RadioQueue> {
    const allowedIds = station.recommends
        ? await withoutDislikedTracks(userId, trackIds)
        : trackIds;
    const selectedIds = await selectQueueIds(station, allowedIds, limit);
    const finalIds = station.recommends
        ? await applyPreferences(station, selectedIds, userId)
        : selectedIds;
    if (finalIds.length === 0) return { tracks: [] };

    const rows = await loadRadioTracks(finalIds, prisma);
    const ordered = station.keepsOrder ? sortByIds(rows, finalIds) : rows;
    if (vibeSource) await logVibeQueue(vibeSource.trackId, ordered);

    const tracks = ordered.map((row) =>
        transformRadioTrack(row, vibeSource?.features),
    );
    return {
        tracks: station.keepsOrder
            ? tracks
            : separateArtists(
                  shuffleArray(tracks),
                  (track) => track.artist?.id ?? `unknown:${track.id}`,
              ),
        ...(vibeSource && { sourceFeatures: vibeSource.features }),
    };
}
