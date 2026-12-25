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
import { chunkArray } from "../../utils/async";
import { prisma } from "../../utils/db";
import { decodeFederationIdentity } from "../../utils/federationDedup";
import { isRealArtistMbid } from "../../utils/musicIds";
import { buildTrackPreferenceScoreMapForUser } from "../libraryTrackPreferences";
import { selectableTrackWhere } from "../listenerTaste/tasteHints";
import { loadPlayableTracks } from "../listenerTaste/tastePreview";
import { artistKey } from "../listenerTaste/tasteProfilePolicy";
import {
    encodeForPeers,
    inBothCases,
    isrcSpellings,
    plainIsrc,
} from "./libraryIdentity";
import { MAX_LENGTH_GAP_SECONDS } from "./trendingPolicy";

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

/** Artists whose tracks one query reads. */
const ARTISTS_PER_QUERY = 5;
/** Most tracks read per query, so 4,000 per artist on average. */
const MAX_TRACKS_PER_QUERY = 20_000;
const IDENTITIES_PER_QUERY = 5_000;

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
    const mbids = inBothCases(songs.flatMap((song) => song.artistMbid ?? []));
    const encoded = await encodeForPeers(mbids);
    const filters: Prisma.ArtistWhereInput[] = [
        { normalizedName: { in: names } },
        // A corrected name can differ from its stored key.
        { name: { in: songs.map((song) => song.artistName) } },
        { mbid: { in: mbids } },
        ...chunkArray(encoded, IDENTITIES_PER_QUERY).map((batch) => ({
            mbid: { in: batch },
        })),
    ];
    const ids = new Set<string>();
    for (const where of filters) {
        const rows = await prisma.artist.findMany({
            where,
            select: { id: true },
        });
        rows.forEach(({ id }) => ids.add(id));
    }
    return [...ids];
}

async function findCandidates(
    songs: readonly WantedSong[],
): Promise<Candidate[]> {
    const isrcs = isrcSpellings(songs.flatMap(({ isrc }) => isrc ?? []));
    const filters: Prisma.TrackWhereInput[] = [
        // The recording can be filed under another artist, as on a soundtrack.
        { isrc: { in: isrcs } },
        ...chunkArray(await findArtistIds(songs), ARTISTS_PER_QUERY).map(
            (artistIds) => ({ album: { artistId: { in: artistIds } } }),
        ),
    ];
    const found: Candidate[] = [];
    for (const where of filters) {
        const rows = await prisma.track.findMany({
            where,
            select: candidateSelect,
            orderBy: { id: "asc" },
            take: MAX_TRACKS_PER_QUERY,
        });
        found.push(...rows);
    }
    return found;
}

/** A candidate with the facts that are slow to compute per pair. */
type Comparable = Candidate & {
    foldedTitle: string;
    plainIsrc: string | null;
};

/** Prepare a library track for {@link rankCopies}. */
export const toComparable = (candidate: Candidate): Comparable => ({
    ...candidate,
    foldedTitle: foldText(candidate.title),
    plainIsrc: candidate.isrc && plainIsrc(candidate.isrc),
});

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
 * song contains its first word, so that quick check comes first.
 */
function isSameSong(
    song: WantedSong,
    firstWord: string,
    candidate: Comparable,
): boolean {
    return (
        candidate.foldedTitle.includes(firstWord) &&
        songTitleKey(candidate.title) === songTitleKey(song.title) &&
        isSameArtist(song, candidate)
    );
}

/**
 * Ids of every copy of a song: local files first, then the exact recording, then
 * the closest length.
 */
export function rankCopies(
    song: WantedSong,
    candidates: readonly Comparable[],
): string[] {
    const words = readSongTitle(song.title).name.split(" ");
    // A title can start with a sign, as in "... Ready For It?".
    const firstWord = foldText(
        words.find((word) => /[\p{L}\p{N}]/u.test(word)) ?? "",
    );
    const hasIsrc = (candidate: Comparable) =>
        song.isrc !== null && candidate.plainIsrc === song.isrc;
    const isPeer = ({ origin }: Candidate) => Number(origin !== "LOCAL");
    const gapOf = (candidate: Candidate) =>
        lengthGap(song, candidate) ?? MAX_LENGTH_GAP_SECONDS;
    const ids = candidates
        .filter(
            (candidate) =>
                // A file can carry the ISRC of another cut by mistake.
                gapOf(candidate) <= MAX_LENGTH_GAP_SECONDS &&
                (hasIsrc(candidate) || isSameSong(song, firstWord, candidate)),
        )
        .sort(
            (left, right) =>
                isPeer(left) - isPeer(right) ||
                Number(hasIsrc(right)) - Number(hasIsrc(left)) ||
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
