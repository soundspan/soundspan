/**
 * Finds the copies of chart songs in the library and on linked servers. It
 * reads stored rows only.
 */
import type { ChartSong, Prisma } from "@prisma/client";
import {
    foldText,
    readSongTitle,
    songTitleKey,
} from "@soundspan/media-metadata-contract";
import { prisma } from "../../utils/db";
import { decodeFederationIdentity } from "../../utils/federationDedup";
import { isRealArtistMbid } from "../../utils/musicIds";
import { buildTrackPreferenceScoreMapForUser } from "../libraryTrackPreferences";
import { selectableTrackWhere } from "../listenerTaste/tasteHints";
import { loadPlayableTracks } from "../listenerTaste/tastePreview";
import { artistKey } from "../listenerTaste/tasteProfilePolicy";
import { encodeForPeers, inBothCases } from "./libraryIdentity";
import { MAX_LENGTH_GAP_SECONDS, withGuestCredit } from "./trendingPolicy";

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
const MAX_CANDIDATES = 20_000;

/** Lengths that agree this closely are the same recording. */
const SAME_LENGTH_SECONDS = 3;

const candidateSelect = {
    id: true,
    title: true,
    duration: true,
    isrc: true,
    origin: true,
    album: {
        select: {
            artist: { select: { name: true, mbid: true } },
        },
    },
} satisfies Prisma.TrackSelect;

type Candidate = Prisma.TrackGetPayload<{ select: typeof candidateSelect }>;

/** Artists that a song can be filed under, whatever id their row carries. */
async function findArtistIds(songs: readonly WantedSong[]): Promise<string[]> {
    const names = songs.flatMap((song) => artistKey(song.artistName) ?? []);
    const mbids = songs.flatMap(({ artistMbid }) => artistMbid ?? []);
    const rows = await prisma.artist.findMany({
        where: {
            OR: [
                { normalizedName: { in: names } },
                { mbid: { in: inBothCases(mbids) } },
                { mbid: { in: await encodeForPeers(mbids) } },
            ],
        },
        select: { id: true },
    });
    return rows.map(({ id }) => id);
}

async function findCandidates(
    songs: readonly WantedSong[],
): Promise<Candidate[]> {
    const find = (where: Prisma.TrackWhereInput) =>
        prisma.track.findMany({
            where,
            select: candidateSelect,
            orderBy: { id: "asc" },
            take: MAX_CANDIDATES,
        });
    const artistIds = await findArtistIds(songs);
    // The same recording can be filed under another artist, as on a soundtrack.
    const isrcs = songs.flatMap(({ isrc }) => isrc ?? []);
    const found = await Promise.all([
        find({ album: { artistId: { in: artistIds } } }),
        find({ isrc: { in: isrcs } }),
    ]);
    return found.flat();
}

/** A candidate with its folded title, which is slow to compute per pair. */
type Comparable = Candidate & { foldedTitle: string };

/** Prepare a library track for {@link rankCopies}. */
export const toComparable = (candidate: Candidate): Comparable => ({
    ...candidate,
    foldedTitle: foldText(candidate.title),
});

const titleKey = (title: string): string =>
    songTitleKey(withGuestCredit(title));

/** Seconds between two lengths, or null when one is unknown. */
function lengthGap(song: WantedSong, { duration }: Candidate): number | null {
    if (!song.durationSec || duration <= 0) return null;
    return Math.abs(song.durationSec - duration);
}

/**
 * Tell whether the song and the track have the same artist. The chart can name
 * an old MusicBrainz id, and two artists can share a name. A name with another
 * id counts only when the lengths agree too.
 */
function isSameArtist(song: WantedSong, candidate: Candidate): boolean {
    const { name, mbid } = candidate.album.artist;
    const id = decodeFederationIdentity(mbid).toLowerCase();
    if (id === song.artistMbid) return true;
    if (artistKey(name) !== artistKey(song.artistName)) return false;
    if (song.artistMbid === null || !isRealArtistMbid(id)) return true;
    const gap = lengthGap(song, candidate);
    return gap !== null && gap <= SAME_LENGTH_SECONDS;
}

/**
 * Tell whether the track is the song in the same version. Every edition of a
 * song contains its plain name, so that quick check comes first.
 */
function isSameSong(
    song: WantedSong,
    plainName: string,
    candidate: Comparable,
): boolean {
    return (
        candidate.foldedTitle.includes(plainName) &&
        (lengthGap(song, candidate) ?? 0) <= MAX_LENGTH_GAP_SECONDS &&
        titleKey(candidate.title) === titleKey(song.title) &&
        isSameArtist(song, candidate)
    );
}

/** Ids of every copy of a song: local files first, then the closest length. */
export function rankCopies(
    song: WantedSong,
    candidates: readonly Comparable[],
): string[] {
    const plainName = foldText(readSongTitle(song.title).name);
    const isPeer = ({ origin }: Candidate) => Number(origin !== "LOCAL");
    const gapOf = (candidate: Candidate) => lengthGap(song, candidate) ?? 0;
    const ids = candidates
        .filter(
            (candidate) =>
                (song.isrc !== null && candidate.isrc === song.isrc) ||
                isSameSong(song, plainName, candidate),
        )
        .sort(
            (left, right) =>
                isPeer(left) - isPeer(right) ||
                gapOf(left) - gapOf(right) ||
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
    const candidates = (await findCandidates(songs)).map(toComparable);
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
