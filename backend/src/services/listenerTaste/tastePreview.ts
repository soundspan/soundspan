/** Builds a playable sample from unsaved choices. Read-only. */
import { prisma } from "../../utils/db";
import {
    TRACK_BROWSE_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../../utils/librarySorting";
import { separateArtists } from "../../utils/separateArtists";
import { transformRadioTrack } from "../libraryRadioTrackResponse";
import { withFederatedTrackPlayback } from "../federatedTrackPayload";
import type { ListeningPreferencesInput } from "./listeningPreferences";
import { loadArtistsForSavedRows } from "./playableArtists";
import type { ArtistChoiceInput } from "./preferencePlan";
import { selectTasteTrackIds } from "./tasteHints";
import { normalizeGenre, resolveSavedArtists } from "./tastePolicy";

/** Most tracks one preview returns. */
export const TASTE_PREVIEW_LIMIT = 20;

function loadPreviewRows(trackIds: string[]) {
    return prisma.track.findMany({
        where: {
            ...TRACK_VISIBLE_WHERE,
            ...TRACK_BROWSE_WHERE,
            id: { in: trackIds },
        },
        include: {
            album: {
                include: { artist: { select: { id: true, name: true } } },
            },
            federationPeer: {
                select: { id: true, name: true, outboundStatus: true },
            },
        },
    });
}

type PreviewRow = Awaited<ReturnType<typeof loadPreviewRows>>[number];

function toPreviewTrack(row: PreviewRow) {
    const { origin, fileSize } = row;
    return withFederatedTrackPlayback(
        { ...transformRadioTrack(row, null), origin, fileSize },
        row.federationPeer,
    );
}

/**
 * Load playback payloads for library tracks in the order of `trackIds`. Tracks
 * that left the visible library are skipped.
 */
export async function loadPlayableTracks(trackIds: string[]) {
    if (trackIds.length === 0) return [];
    const order = new Map(trackIds.map((id, index) => [id, index]));
    const rows = await loadPreviewRows(trackIds);
    rows.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    return rows.map(toPreviewTrack);
}

/**
 * Resolve choices to artist ids. A saved row counts only when it belongs to
 * this listener. An unknown or unavailable artist adds nothing.
 */
async function resolveArtistIds(
    userId: string,
    choices: readonly ArtistChoiceInput[],
): Promise<string[]> {
    const preferenceIds = choices.flatMap(
        (choice) => choice.preferenceId ?? [],
    );
    const rows =
        preferenceIds.length === 0
            ? []
            : await prisma.listenerArtistPreference.findMany({
                  where: { userId, id: { in: preferenceIds } },
              });
    const playable = await loadArtistsForSavedRows(prisma, rows);
    const saved = resolveSavedArtists(rows, playable).flatMap(({ artist }) =>
        artist ? [artist.id] : [],
    );
    const direct = choices.flatMap((choice) => choice.artistId ?? []);
    return [...new Set([...direct, ...saved])];
}

/** Sample at most 20 tracks for the choices, without the listener's dislikes. */
export async function previewTasteTracks(
    userId: string,
    input: ListeningPreferencesInput,
) {
    const ids = await selectTasteTrackIds({
        userId,
        choices: {
            artistIds: await resolveArtistIds(userId, input.artists),
            genres: [...new Set(input.genres.map(normalizeGenre))],
        },
        limit: TASTE_PREVIEW_LIMIT,
    });
    return separateArtists(
        await loadPlayableTracks(ids),
        (track) => track.artist.id ?? track.id,
    );
}
