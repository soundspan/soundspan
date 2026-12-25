/**
 * Finds the copies of chart songs in the library and on linked servers. It
 * reads stored rows only.
 */
import type { ChartSong, Prisma } from "@prisma/client";
import { songTitleKey } from "@soundspan/media-metadata-contract";
import { prisma } from "../../utils/db";
import { buildTrackPreferenceScoreMapForUser } from "../libraryTrackPreferences";
import { selectableTrackWhere } from "../listenerTaste/tasteHints";
import { loadPlayableTracks } from "../listenerTaste/tastePreview";
import { artistKey } from "../listenerTaste/tasteProfilePolicy";
import { withGuestCredit } from "./trendingPolicy";

/** The facts that identify a song. */
export type WantedSong = Pick<
    ChartSong,
    "songKey" | "title" | "artistName" | "artistMbid" | "durationSec" | "isrc"
>;

/** A song in the player's format. */
export type PlayableTrack = Awaited<
    ReturnType<typeof loadPlayableTracks>
>[number];

/** What the library and the listener say about one song. */
export interface LibraryCopy {
    /** The copy to play, or null when none can play now. */
    track: PlayableTrack | null;
    /** True when the listener dislikes any copy. */
    isDisliked: boolean;
}

/** Most tracks compared per page load. */
const MAX_CANDIDATES = 5_000;
/** A longer gap means another cut, such as an extended mix without a label. */
const MAX_LENGTH_GAP_SECONDS = 30;

const candidateSelect = {
    id: true,
    title: true,
    duration: true,
    isrc: true,
    origin: true,
    album: {
        select: {
            artist: {
                select: { name: true, normalizedName: true, mbid: true },
            },
        },
    },
} satisfies Prisma.TrackSelect;

type Candidate = Prisma.TrackGetPayload<{ select: typeof candidateSelect }>;

/**
 * The start of a title up to the first sign that can be written in another way,
 * such as an apostrophe or an accent. It narrows the query, not the match.
 */
export function plainStart(title: string): string {
    return /^[a-z0-9 ]*/i.exec(title.trim())?.[0].trim() ?? "";
}

function titleFilter(songs: readonly WantedSong[]): Prisma.TrackWhereInput {
    const starts = [...new Set(songs.map(({ title }) => plainStart(title)))];
    // A title without a plain start can only be compared after the query.
    if (starts.includes("")) return {};
    return {
        OR: starts.map((start) => ({
            title: { startsWith: start, mode: "insensitive" },
        })),
    };
}

async function findCandidates(
    songs: readonly WantedSong[],
): Promise<Candidate[]> {
    const artists = await prisma.artist.findMany({
        where: {
            OR: [
                {
                    normalizedName: {
                        in: songs.flatMap((s) => artistKey(s.artistName) ?? []),
                    },
                },
                { mbid: { in: songs.flatMap((s) => s.artistMbid ?? []) } },
            ],
        },
        select: { id: true },
    });
    const byArtist = prisma.track.findMany({
        where: {
            album: { artistId: { in: artists.map(({ id }) => id) } },
            ...titleFilter(songs),
        },
        select: candidateSelect,
        orderBy: { id: "asc" },
        take: MAX_CANDIDATES,
    });
    // The same recording can be filed under another artist, as on a soundtrack.
    const byIsrc = prisma.track.findMany({
        where: { isrc: { in: songs.flatMap(({ isrc }) => isrc ?? []) } },
        select: candidateSelect,
        orderBy: { id: "asc" },
        take: MAX_CANDIDATES,
    });
    return (await Promise.all([byArtist, byIsrc])).flat();
}

function lengthGap(song: WantedSong, { duration }: Candidate): number {
    if (!song.durationSec || duration <= 0) return 0;
    return Math.abs(song.durationSec - duration);
}

function isCopy(song: WantedSong, candidate: Candidate): boolean {
    if (song.isrc && candidate.isrc === song.isrc) return true;
    const { artist } = candidate.album;
    const isArtist =
        artist.normalizedName === artistKey(song.artistName) ||
        (song.artistMbid !== null && artist.mbid === song.artistMbid);
    return (
        isArtist &&
        lengthGap(song, candidate) <= MAX_LENGTH_GAP_SECONDS &&
        songTitleKey(withGuestCredit(candidate.title)) ===
            songTitleKey(song.title)
    );
}

/** Ids of every copy of a song: local files first, then the closest length. */
export function rankCopies(
    song: WantedSong,
    candidates: readonly Candidate[],
): string[] {
    const isPeer = ({ origin }: Candidate) => Number(origin !== "LOCAL");
    const ids = candidates
        .filter((candidate) => isCopy(song, candidate))
        .sort(
            (left, right) =>
                isPeer(left) - isPeer(right) ||
                lengthGap(song, left) - lengthGap(song, right) ||
                left.id.localeCompare(right.id),
        )
        .map(({ id }) => id);
    return [...new Set(ids)];
}

async function loadTracksById(
    ids: string[],
): Promise<Map<string, PlayableTrack>> {
    const playable = await prisma.track.findMany({
        where: { ...selectableTrackWhere(), id: { in: ids } },
        select: { id: true },
    });
    const tracks = await loadPlayableTracks(playable.map(({ id }) => id));
    return new Map(tracks.map((track) => [track.id, track]));
}

/** Find the library copy of each song, by song key. */
export async function findLibraryCopies(
    userId: string,
    songs: readonly WantedSong[],
): Promise<Map<string, LibraryCopy>> {
    const candidates = await findCandidates(songs);
    const copies = songs.map((song) => ({
        songKey: song.songKey,
        ids: rankCopies(song, candidates),
    }));
    const ids = copies.flatMap((copy) => copy.ids);
    const [tracks, scores] = await Promise.all([
        loadTracksById(ids),
        buildTrackPreferenceScoreMapForUser(userId, ids),
    ]);
    return new Map(
        copies.map((copy) => {
            const id = copy.ids.find((candidate) => tracks.has(candidate));
            return [
                copy.songKey,
                {
                    track: (id && tracks.get(id)) || null,
                    isDisliked: copy.ids.some((c) => (scores.get(c) ?? 0) < 0),
                },
            ];
        }),
    );
}
