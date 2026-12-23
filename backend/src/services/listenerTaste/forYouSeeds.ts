import { prisma } from "../../utils/db";
import {
    TRACK_BROWSE_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../../utils/librarySorting";
import { loadTasteHints } from "./tasteHints";
import { tasteSeedSlots } from "./tastePolicy";

const SEED_ARTIST_COUNT = 3;
const RECENT_PLAY_COUNT = 50;
const playedTrackWhere = { ...TRACK_VISIBLE_WHERE, ...TRACK_BROWSE_WHERE };

/** Rank artist ids by how often they occur, most frequent first. */
function rankArtistIds(artistIds: string[]): string[] {
    const counts = new Map<string, number>();
    for (const id of artistIds) counts.set(id, (counts.get(id) ?? 0) + 1);
    return [...counts.entries()]
        .sort(([, left], [, right]) => right - left)
        .map(([id]) => id);
}

/** Rank the artists behind the listener's most recent plays. */
async function loadRecentArtistIds(userId: string): Promise<string[]> {
    const plays = await prisma.play.findMany({
        where: { userId, track: { is: playedTrackWhere } },
        orderBy: { playedAt: "desc" },
        take: RECENT_PLAY_COUNT,
        select: {
            track: {
                select: {
                    album: { select: { artist: { select: { id: true } } } },
                },
            },
        },
    });
    return rankArtistIds(
        plays.flatMap((play) => play.track?.album.artist.id ?? []),
    );
}

/** Whether the whole history, not only recent plays, covers enough artists. */
async function hasEnoughPlayedArtists(userId: string): Promise<boolean> {
    const artists = await prisma.artist.findMany({
        where: {
            albums: {
                some: {
                    tracks: {
                        some: {
                            ...playedTrackWhere,
                            plays: { some: { userId } },
                        },
                    },
                },
            },
        },
        select: { id: true },
        take: SEED_ARTIST_COUNT,
    });
    return artists.length >= SEED_ARTIST_COUNT;
}

/**
 * Pick the seed artists for "Recommended For You". Recently played artists
 * come first. While the whole history covers fewer than three artists, saved
 * artists fill a share of the open seeds that shrinks with the hint weight.
 */
export async function loadForYouSeedArtistIds(
    userId: string,
): Promise<string[]> {
    const recent = await loadRecentArtistIds(userId);
    const played = recent.slice(0, SEED_ARTIST_COUNT);
    const openSlots = SEED_ARTIST_COUNT - played.length;
    if (openSlots === 0 || (await hasEnoughPlayedArtists(userId))) {
        return played;
    }
    const { artistIds, weight } = await loadTasteHints(userId);
    const saved = artistIds.filter((id) => !played.includes(id));
    return [...played, ...saved.slice(0, tasteSeedSlots(openSlots, weight))];
}
