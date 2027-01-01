import assert from "node:assert/strict";
import test from "node:test";
import type {
    LikedPlaylistTrack,
    PlaylistDetailTrack,
    PlaylistDetailTrackItem,
} from "../../lib/api";
import type { Track } from "../../lib/audio-state-context";
import type { SyncQueueItem } from "../../lib/listen-together-socket";
import { toAudioTrack as likedToAudioTrack } from "../../app/playlist/my-liked/likedPlaylistUtils";
import { toLocalTrack } from "../../lib/listenTogetherContextState";
import {
    isPlayableTrackItem,
    toAudioTrack as playlistToAudioTrack,
} from "../../lib/playlistItemPlayback";
import { toPlayerTrack } from "../../lib/toPlayerTrack";

type Payload = PlaylistDetailTrack & {
    provider: { tidalTrackId: number | null; youtubeVideoId: string | null };
};

const NO_PROVIDER = { tidalTrackId: null, youtubeVideoId: null };
const PEER = { id: "peer-1", name: "Attic", online: true };

function payload(
    fields: Partial<Payload> & Pick<Payload, "id">,
    albumLoudness: {
        albumLoudnessLufs?: number | null;
        albumTruePeakDb?: number | null;
    } = {},
): Payload {
    return {
        title: `Title ${fields.id}`,
        duration: 200,
        provider: NO_PROVIDER,
        album: {
            id: "album-1",
            title: "Album",
            coverArt: "cover.jpg",
            artist: { id: "artist-1", name: "Artist" },
            ...albumLoudness,
        },
        ...fields,
    };
}

const MEASURED = { loudnessLufs: -7.5, truePeakDb: -0.3 };
const MEASURED_ALBUM = { albumLoudnessLufs: -8.5, albumTruePeakDb: -0.1 };

/** Payloads as `formatPlaylistDetailTrack` sends them, one for each source. */
const SOURCES = {
    library: payload(
        { id: "track-1", source: "local", ...MEASURED },
        MEASURED_ALBUM,
    ),
    peer: payload(
        {
            id: "track-2",
            source: "federated",
            streamSource: "peer",
            peer: PEER,
            ...MEASURED,
        },
        MEASURED_ALBUM,
    ),
    tidal: payload({
        id: "tidal:42",
        source: "tidal",
        streamSource: "tidal",
        tidalTrackId: 42,
        provider: { tidalTrackId: 42, youtubeVideoId: null },
    }),
    youtube: payload({
        id: "yt:video-1",
        source: "youtube",
        streamSource: "youtube",
        youtubeVideoId: "video-1",
        provider: { tidalTrackId: null, youtubeVideoId: "video-1" },
    }),
};
type SourceName = keyof typeof SOURCES;
const SOURCE_NAMES = Object.keys(SOURCES) as SourceName[];

function toLiked(track: Payload): LikedPlaylistTrack {
    return {
        ...track,
        trackNo: null,
        filePath: null,
        likedAt: "2026-01-01T00:00:00.000Z",
        artist: { id: "artist-1", name: "Artist" },
        album: {
            ...track.album,
            id: "album-1",
            coverArt: track.album.coverArt ?? null,
        },
    };
}

function toGroupItem(name: SourceName): SyncQueueItem {
    const track = SOURCES[name];
    const source = name === "library" ? "local" : name;
    return {
        id: track.id,
        title: track.title,
        duration: track.duration,
        loudnessLufs: track.loudnessLufs,
        truePeakDb: track.truePeakDb,
        artist: { id: "artist-1", name: "Artist" },
        album: { ...track.album, id: "album-1", coverArt: "cover.jpg" },
        originSource: source,
        mediaSource: source,
        localTrackId:
            source === "local" || source === "peer" ? track.id : undefined,
        streamSource:
            source === "tidal" || source === "youtube" ? source : undefined,
        tidalTrackId: track.tidalTrackId,
        youtubeVideoId: track.youtubeVideoId,
    };
}

const MAPPERS: Record<string, (name: SourceName) => Track> = {
    "the shared mapper": (name) => toPlayerTrack(SOURCES[name]),
    "a playlist": (name) => {
        const item: PlaylistDetailTrackItem = {
            id: "item-1",
            type: "track",
            sort: 0,
            track: SOURCES[name],
        };
        assert.ok(isPlayableTrackItem(item));
        return playlistToAudioTrack(item);
    },
    "liked songs": (name) => likedToAudioTrack(toLiked(SOURCES[name])),
    "a Listen Together group": (name) => toLocalTrack(toGroupItem(name)),
};

for (const [mapper, map] of Object.entries(MAPPERS)) {
    for (const name of SOURCE_NAMES) {
        test(`${mapper} keeps source, ids and loudness of a ${name} track`, () => {
            const expected = SOURCES[name];
            const track = map(name);
            const inGroup = mapper === "a Listen Together group";

            assert.equal(track.id, expected.id);
            assert.equal(track.title, expected.title);
            assert.equal(track.duration, 200);
            assert.deepEqual(
                { id: track.artist.id, name: track.artist.name },
                { id: "artist-1", name: "Artist" },
            );
            assert.equal(track.album.id, "album-1");
            assert.equal(track.album.coverArt, "cover.jpg");
            assert.equal(track.streamSource, expected.streamSource);
            assert.equal(track.tidalTrackId, expected.tidalTrackId);
            assert.equal(track.youtubeVideoId, expected.youtubeVideoId);
            // A group item names its origin and carries no peer record.
            if (!inGroup) {
                assert.equal(track.source, expected.source);
                assert.deepEqual(track.peer, expected.peer);
            }

            assert.equal(
                track.loudnessLufs ?? null,
                expected.loudnessLufs ?? null,
            );
            assert.equal(track.truePeakDb ?? null, expected.truePeakDb ?? null);
            assert.equal(
                track.album.albumLoudnessLufs ?? null,
                expected.album.albumLoudnessLufs ?? null,
            );
            assert.equal(
                track.album.albumTruePeakDb ?? null,
                expected.album.albumTruePeakDb ?? null,
            );
        });
    }
}

test("a mix row keeps its cover, album id and loudness", () => {
    const track = toPlayerTrack({
        id: "track-1",
        title: "Song",
        duration: 200,
        albumId: "album-1",
        ...MEASURED,
        album: {
            title: "Album",
            coverUrl: "cover.jpg",
            artist: { id: "artist-1", name: "Artist" },
            ...MEASURED_ALBUM,
        },
    });
    assert.equal(track.album.id, "album-1");
    assert.equal(track.album.coverArt, "cover.jpg");
    assert.equal(track.loudnessLufs, -7.5);
    assert.equal(track.album.albumLoudnessLufs, -8.5);
});

test("a provider id that is only in the provider record is kept", () => {
    const tidal = toPlayerTrack({
        ...SOURCES.tidal,
        streamSource: undefined,
        tidalTrackId: undefined,
    });
    assert.equal(tidal.streamSource, "tidal");
    assert.equal(tidal.tidalTrackId, 42);
});

test("missing names and an invalid TIDAL id do not reach the player", () => {
    const track = toPlayerTrack({
        id: "tidal:missing:row",
        title: "Song",
        duration: 1,
        source: "tidal",
        tidalTrackId: "not a number",
    });
    assert.equal(track.artist.name, "Unknown Artist");
    assert.equal(track.album.title, "Unknown Album");
    assert.equal(track.tidalTrackId, undefined);
});

test("a group drops the loudness when the listener plays another copy", () => {
    const item = toGroupItem("peer");
    const onTidal = toLocalTrack(
        { ...item, mediaSource: undefined },
        {
            queueIndex: 0,
            available: true,
            source: "tidal",
            tidalTrackId: 42,
        },
    );
    assert.equal(onTidal.streamSource, "tidal");
    assert.equal(onTidal.loudnessLufs ?? null, null);
    assert.equal(onTidal.album.albumLoudnessLufs ?? null, null);

    const otherFile = toLocalTrack(item, {
        queueIndex: 0,
        available: true,
        source: "local",
        localTrackId: "another-track",
    });
    assert.equal(otherFile.id, "another-track");
    assert.equal(otherFile.loudnessLufs ?? null, null);

    const sameFile = toLocalTrack(item, {
        queueIndex: 0,
        available: true,
        source: "local",
        localTrackId: item.localTrackId,
    });
    assert.equal(sameFile.loudnessLufs, -7.5);
});
