/**
 * Loads the artists that steer a listener's suggestions. Plays and likes count
 * the same from every source. Read-only: it never contacts a provider.
 *
 * WARNING: Do not feed this profile to Discover Weekly or to any other path
 * that acquires music by itself.
 */
import type { Prisma } from "@prisma/client";
import { extractPrimaryArtist } from "../../utils/artistNormalization";
import { prisma } from "../../utils/db";
import { MAX_PROVIDER_DISLIKES, providerDislikeWhere } from "../trackDislikes";
import { loadGenreTrackIds } from "./genreTracks";
import { PLAYABLE_ARTIST_WHERE } from "./playableArtists";
import {
    loadDislikedTrackIds,
    loadTasteHints,
    type TasteHints,
} from "./tasteHints";
import {
    artistKey,
    buildTasteProfile,
    DISLIKE_WEIGHT,
    LIKE_WEIGHT,
    PICK_WEIGHT,
    PLAY_WEIGHT,
    type SeedOrigin,
    type TasteProfile,
    type TasteSeed,
    type TasteSignal,
} from "./tasteProfilePolicy";

const DAY_MS = 24 * 60 * 60 * 1000;
const PLAY_WINDOW_DAYS = 180;
const MAX_PLAYS = 500;
const MAX_LIKES = 300;
/** Library artists offered as seeds. Not all of them have stored neighbors. */
const LIBRARY_ARTISTS = 200;

const artistSelect = {
    select: { id: true, name: true, mbid: true },
} satisfies Prisma.ArtistDefaultArgs;
const trackArtistSelect = {
    select: { album: { select: { artist: artistSelect } } },
} satisfies Prisma.TrackDefaultArgs;
const remoteArtistSelect = {
    select: {
        artist: true,
        artistEntity: artistSelect,
        albumEntity: { select: { artist: artistSelect } },
    },
} as const;

type ArtistRow = { id: string; name: string; mbid: string };
type TrackRow = { album: { artist: ArtistRow } } | null;
type RemoteRow = {
    artist: string;
    artistEntity: ArtistRow | null;
    albumEntity: { artist: ArtistRow } | null;
} | null;

const toSignal = (
    artist: ArtistRow,
    weight: number,
    origin?: SeedOrigin,
): TasteSignal => ({
    name: artist.name,
    artistId: artist.id,
    mbid: artist.mbid,
    weight,
    origin,
});

function toRemoteSignals(
    row: RemoteRow,
    weight: number,
    origin?: SeedOrigin,
): TasteSignal[] {
    if (!row) return [];
    if (row.artistEntity) return [toSignal(row.artistEntity, weight, origin)];
    const songArtist = extractPrimaryArtist(row.artist);
    const albumArtist = row.albumEntity?.artist;
    // A compilation names no artist, but the song itself does.
    if (!albumArtist || artistKey(albumArtist.name) === null) {
        return [{ name: songArtist, weight, origin }];
    }
    // The album artist steers. The listener knows the song's artist as well.
    return [
        toSignal(albumArtist, weight, origin),
        { name: songArtist, weight: 0 },
    ];
}

/** One stored play with whatever still identifies its artist. */
interface PlayRow {
    track: TrackRow;
    trackTidal: RemoteRow;
    trackYtMusic: RemoteRow;
    recordedArtist: string | null;
}

/** Name the artist of a play, also after its song was removed. */
function toPlaySignals(play: PlayRow): TasteSignal[] {
    if (play.track) {
        return [toSignal(play.track.album.artist, PLAY_WEIGHT, "played")];
    }
    const remote = play.trackTidal ?? play.trackYtMusic;
    if (remote) return toRemoteSignals(remote, PLAY_WEIGHT, "played");
    if (!play.recordedArtist) return [];
    const name = extractPrimaryArtist(play.recordedArtist);
    return [{ name, weight: PLAY_WEIGHT, origin: "played" }];
}

async function loadPlaySignals(
    userId: string,
    now: Date,
): Promise<TasteSignal[]> {
    const plays = await prisma.play.findMany({
        where: {
            userId,
            playedAt: {
                gte: new Date(now.getTime() - PLAY_WINDOW_DAYS * DAY_MS),
            },
        },
        orderBy: [{ playedAt: "desc" }, { id: "asc" }],
        take: MAX_PLAYS,
        select: {
            recordedArtist: true,
            track: trackArtistSelect,
            trackTidal: remoteArtistSelect,
            trackYtMusic: remoteArtistSelect,
        },
    });
    return plays.flatMap(toPlaySignals);
}

async function loadLikeSignals(userId: string): Promise<TasteSignal[]> {
    const newest = {
        where: { userId },
        orderBy: { likedAt: "desc" as const },
        take: MAX_LIKES,
    };
    const [library, remote] = await Promise.all([
        prisma.likedTrack.findMany({
            ...newest,
            select: { track: trackArtistSelect },
        }),
        prisma.likedRemoteTrack.findMany({
            ...newest,
            select: {
                trackTidal: remoteArtistSelect,
                trackYtMusic: remoteArtistSelect,
            },
        }),
    ]);
    return [
        ...library.map(({ track }) =>
            toSignal(track.album.artist, LIKE_WEIGHT, "liked"),
        ),
        ...remote.flatMap((like) =>
            toRemoteSignals(
                like.trackTidal ?? like.trackYtMusic,
                LIKE_WEIGHT,
                "liked",
            ),
        ),
    ];
}

async function loadTrackArtists(trackIds: string[]): Promise<ArtistRow[]> {
    if (trackIds.length === 0) return [];
    const tracks = await prisma.track.findMany({
        where: { id: { in: trackIds } },
        ...trackArtistSelect,
    });
    return tracks.map((track) => track.album.artist);
}

async function loadLibraryDislikes(userId: string): Promise<TasteSignal[]> {
    const artists = await loadTrackArtists(
        await loadDislikedTrackIds(prisma, userId),
    );
    return artists.map((artist) => toSignal(artist, DISLIKE_WEIGHT));
}

async function loadRemoteDislikes(userId: string): Promise<TasteSignal[]> {
    const dislikes = await prisma.dislikedRemoteTrack.findMany({
        where: providerDislikeWhere(userId),
        orderBy: { dislikedAt: "desc" },
        take: MAX_PROVIDER_DISLIKES,
        select: {
            trackTidal: remoteArtistSelect,
            trackYtMusic: remoteArtistSelect,
        },
    });
    return dislikes.flatMap(({ trackTidal, trackYtMusic }) =>
        toRemoteSignals(trackTidal ?? trackYtMusic, DISLIKE_WEIGHT),
    );
}

/** Artists of the picked genres. The listener did not pick them by name. */
async function loadGenreSignals(
    userId: string,
    { genres, weight }: TasteHints,
    now: Date,
): Promise<TasteSignal[]> {
    if (genres.length === 0) return [];
    // The kept songs can be older than a dislike.
    const [trackIds, dislikedIds] = await Promise.all([
        loadGenreTrackIds(userId, genres, now),
        loadDislikedTrackIds(prisma, userId),
    ]);
    const disliked = new Set(dislikedIds);
    const artists = await loadTrackArtists(
        trackIds.filter((id) => !disliked.has(id)),
    );
    return artists.map((artist) => toSignal(artist, weight, "library"));
}

/** Saved picks. They fade as the listener builds up history. */
async function loadPickSignals(
    userId: string,
    now: Date,
): Promise<TasteSignal[]> {
    const hints = await loadTasteHints(userId);
    if (hints.weight <= 0) return [];
    const [artists, byGenre] = await Promise.all([
        prisma.artist.findMany({
            where: { id: { in: hints.artistIds } },
            ...artistSelect,
        }),
        loadGenreSignals(userId, hints, now),
    ]);
    return [
        ...artists.map((artist) =>
            toSignal(artist, PICK_WEIGHT * hints.weight, "picked"),
        ),
        ...byGenre,
    ];
}

/**
 * The artists with the most songs in the library, without those the listener
 * already has an opinion about.
 */
export async function loadLibrarySeeds(
    knownKeys: ReadonlySet<string>,
): Promise<TasteSeed[]> {
    const artists = await prisma.artist.findMany({
        where: PLAYABLE_ARTIST_WHERE,
        // Stored counts cover local songs. Albums rank the artists of peers.
        orderBy: [
            { totalTrackCount: "desc" },
            { albums: { _count: "desc" } },
            { id: "asc" },
        ],
        take: LIBRARY_ARTISTS,
        ...artistSelect,
    });
    return buildTasteProfile(
        // The weight falls with the rank, so the largest artists stay first.
        artists.map((artist, rank) =>
            toSignal(artist, 1 - rank / LIBRARY_ARTISTS, "library"),
        ),
    ).seeds.filter(({ key }) => !knownKeys.has(key));
}

/**
 * Load the listener's taste profile. A listener without any usable evidence
 * starts from the artists with the most songs in the library.
 */
export async function loadTasteProfile(
    userId: string,
    now: Date = new Date(),
): Promise<TasteProfile> {
    const signals = (
        await Promise.all([
            loadPlaySignals(userId, now),
            loadLikeSignals(userId),
            loadLibraryDislikes(userId),
            loadRemoteDislikes(userId),
            loadPickSignals(userId, now),
        ])
    ).flat();
    const profile = buildTasteProfile(signals);
    if (profile.seeds.length > 0) return profile;
    return { ...profile, seeds: await loadLibrarySeeds(profile.knownKeys) };
}
