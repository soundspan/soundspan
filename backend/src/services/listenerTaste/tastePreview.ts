/** Builds a playable sample from unsaved choices. Read-only. */
import { prisma } from "../../utils/db";
import {
    TRACK_BROWSE_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../../utils/librarySorting";
import { separateArtists } from "../../utils/separateArtists";
import { transformRadioTrack } from "../libraryRadioTrackResponse";
import { withFederatedTrackPlayback } from "../federatedTrackPayload";
import { selectTasteTrackIds, type TasteChoices } from "./tasteHints";
import { normalizeGenre } from "./tastePolicy";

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

/** Sample at most 20 tracks for the choices, without the listener's dislikes. */
export async function previewTasteTracks(
    userId: string,
    choices: TasteChoices,
) {
    const ids = await selectTasteTrackIds({
        userId,
        choices: {
            artistIds: [...new Set(choices.artistIds)],
            genres: [...new Set(choices.genres.map(normalizeGenre))],
        },
        limit: TASTE_PREVIEW_LIMIT,
    });
    if (ids.length === 0) return [];
    const order = new Map(ids.map((id, index) => [id, index]));
    const rows = await loadPreviewRows(ids);
    rows.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    return separateArtists(
        rows.map(toPreviewTrack),
        (track) => track.artist.id ?? track.id,
    );
}
