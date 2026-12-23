import { splitTrackKeys, toTracksByKey } from "../playableTracks";
import { access } from "./fixtures";

type Rows = Parameters<typeof toTracksByKey>[0];

const album = {
    id: "album",
    title: "Album",
    coverUrl: null,
    artist: { id: "artist", name: "Artist", mbid: "mbid" },
};
const localRow = (overrides: object = {}) =>
    ({
        id: "a",
        title: "Song",
        displayTitle: "Song (Remaster)",
        duration: 200,
        trackNo: 1,
        filePath: "a.flac",
        origin: "LOCAL",
        removedAt: null,
        peerId: null,
        remoteId: null,
        federationPeer: null,
        album,
        ...overrides,
    }) as Rows["local"][number];
const peerRow = (overrides: object = {}) =>
    localRow({
        id: "p",
        origin: "FEDERATED",
        filePath: null,
        peerId: "peer",
        remoteId: "remote",
        // Active, but `playablePeerIds` decides whether it can stream.
        federationPeer: { id: "peer", name: "Attic", outboundStatus: "ACTIVE" },
        ...overrides,
    });
const provider = {
    title: "Song",
    artist: "Artist",
    album: "Album",
    duration: 180,
    artistId: null,
    albumId: null,
    createdAt: new Date(0),
};
const tidalRow = {
    ...provider,
    id: "tidal-row",
    tidalId: 42,
    isrc: null,
    quality: null,
    explicit: null,
};
const youtubeRow = {
    ...provider,
    id: "youtube-row",
    videoId: "v",
    thumbnailUrl: null,
};

const serialize = (rows: Partial<Rows>, availability = access()) =>
    toTracksByKey({ local: [], tidal: [], youtube: [], ...rows }, availability);

describe("splitTrackKeys", () => {
    it("sorts keys by source and drops unreadable ones", () => {
        expect(
            splitTrackKeys(["tidal:42", "library:a", "odd", "ytmusic:v:1"]),
        ).toEqual({
            trackIds: ["a"],
            tidalTrackIds: [42],
            youtubeVideoIds: ["v:1"],
        });
    });
});

describe("toTracksByKey", () => {
    it("keys every row by its track key", () => {
        const tracks = serialize({
            local: [localRow()],
            tidal: [tidalRow],
            youtube: [youtubeRow],
        });
        expect([...tracks].map(([key, { id }]) => [key, id])).toEqual([
            ["library:a", "a"],
            ["tidal:42", "tidal:42"],
            ["ytmusic:v", "yt:v"],
        ]);
    });

    it("leaves a playable local track without a playback block", () => {
        const track = serialize({ local: [localRow()] }).get("library:a");
        expect(track).toMatchObject({
            displayTitle: "Song (Remaster)",
            source: "local",
        });
        expect(track).not.toHaveProperty("playback");
        expect(track).not.toHaveProperty("streamSource");
    });

    it.each([
        ["playable", {}, ["peer"], true, undefined],
        ["not playable", {}, [], false, "peer_offline"],
        [
            "removed",
            { removedAt: new Date(0) },
            ["peer"],
            true,
            "track_removed",
        ],
    ])("keeps the peer of a %s track", (_name, row, peers, online, reason) => {
        const track = serialize(
            { local: [peerRow(row)] },
            access({}, ...peers),
        ).get("library:p");
        expect(track).toMatchObject({
            streamSource: "peer",
            peer: { id: "peer", name: "Attic", online },
        });
        expect(track?.playback?.reason).toBe(reason);
    });

    it.each([
        ["tidal:42", { tidal: true }, undefined],
        ["tidal:42", { youtube: true }, "provider_disconnected"],
        ["ytmusic:v", { youtube: true }, undefined],
        ["ytmusic:v", { tidal: true }, "provider_disconnected"],
    ])("checks the service of %s against %j", (key, providers, reason) => {
        const tracks = serialize(
            { tidal: [tidalRow], youtube: [youtubeRow] },
            access(providers),
        );
        expect(tracks.get(key)?.playback?.reason).toBe(reason);
    });
});
