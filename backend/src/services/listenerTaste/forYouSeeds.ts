import { prisma } from "../../utils/db";
import {
    TRACK_BROWSE_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../../utils/librarySorting";
import { loadTasteHints } from "./tasteHints";

const SEED_ARTIST_COUNT = 3;
const RECENT_PLAY_COUNT = 50;

/** Rank artist ids by how often they occur, most frequent first. */
function rankArtistIds(artistIds: string[]): string[] {
    const counts = new Map<string, number>();
    for (const id of artistIds) counts.set(id, (counts.get(id) ?? 0) + 1);
    return [...counts.entries()]
        .sort(([, left], [, right]) => right - left)
        .map(([id]) => id);
}

/**
 * Pick the seed artists for "Recommended For You". Recently played artists
 * come first. Saved artists fill the remaining seeds while hints still count.
 */
export async function loadForYouSeedArtistIds(
    userId: string,
): Promise<string[]> {
    const plays = await prisma.play.findMany({
        where: {
            userId,
            track: { ...TRACK_VISIBLE_WHERE, ...TRACK_BROWSE_WHERE },
        },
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
    const played = rankArtistIds(
        plays.flatMap((play) => play.track?.album.artist.id ?? []),
    );
    if (played.length >= SEED_ARTIST_COUNT) {
        return played.slice(0, SEED_ARTIST_COUNT);
    }
    const hints = await loadTasteHints(userId);
    const saved = hints.weight > 0 ? hints.artistIds : [];
    return [...new Set([...played, ...saved])].slice(0, SEED_ARTIST_COUNT);
}
