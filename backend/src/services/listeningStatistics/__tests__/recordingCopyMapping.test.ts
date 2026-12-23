import {
    goneSource,
    toGoneCopy,
    toLibraryCopy,
    toProviderCopy,
} from "../recordingCopyMapping";
import { access, goneTally } from "./fixtures";

type LibraryRow = Parameters<typeof toLibraryCopy>[0];

const removedAt = new Date(0);
const album = {
    id: "album",
    title: "Album",
    coverUrl: "cover",
    location: "LIBRARY",
    artist: { id: "artist", name: "Artist" },
} satisfies LibraryRow["album"];

function localRow(overrides: Partial<LibraryRow> = {}): LibraryRow {
    return {
        id: "a",
        title: "Song",
        origin: "LOCAL",
        removedAt: null,
        recordingMbid: "mbid",
        audioHash: "hash",
        dedupOfTrackId: null,
        dedupOfTrack: null,
        peerId: null,
        remoteId: null,
        federationPeer: null,
        album,
        ...overrides,
    };
}

const peerRow = (overrides: Partial<LibraryRow> = {}) =>
    localRow({
        origin: "FEDERATED",
        peerId: "peer",
        remoteId: "remote",
        federationPeer: { showDedupedCopies: false },
        album: { ...album, location: "FEDERATED" },
        ...overrides,
    });

describe("toLibraryCopy", () => {
    it("describes a local track with its links and identity", () => {
        expect(toLibraryCopy(localRow(), access())).toEqual({
            key: "library:a",
            source: "local",
            isStored: true,
            title: "Song",
            artist: { id: "artist", name: "Artist" },
            album: { id: "album", title: "Album", coverArt: "cover" },
            unplayableReason: null,
            recordingMbid: "mbid",
            audioHash: "hash",
            dedupOfKey: null,
            library: { isVisible: true, isDeduplicated: false },
        });
    });

    it.each([
        ["removed", { removedAt }],
        ["in a catalog album", { album: { ...album, location: "CATALOG" } }],
    ] as const)("keeps the names of a track %s, without links", (_n, row) => {
        const copy = toLibraryCopy(localRow(row), access());
        expect(copy).toMatchObject({
            artist: { id: null, name: "Artist" },
            album: { id: null, title: "Album" },
            unplayableReason: "track_removed",
            library: { isVisible: false },
        });
    });

    it.each([
        ["a playable peer", {}, ["peer"], null],
        ["a peer that cannot stream", {}, [], "peer_offline"],
        ["another playable peer", {}, ["other"], "peer_offline"],
        [
            "a row without remote id",
            { remoteId: null },
            ["peer"],
            "peer_offline",
        ],
        ["a removed row", { removedAt }, ["peer"], "track_removed"],
    ] as const)("decides playback for %s", (_name, row, peers, reason) => {
        const copy = toLibraryCopy(peerRow(row), access({}, ...peers));
        expect(copy.source).toBe("peer");
        expect(copy.unplayableReason).toBe(reason);
    });

    const linked = {
        dedupOfTrackId: "original",
        dedupOfTrack: { removedAt: null },
    };
    it.each([
        ["hidden behind its original", {}, true],
        [
            "shown when the original is removed",
            { dedupOfTrack: { removedAt } },
            false,
        ],
        [
            "shown when the peer shows duplicates",
            { federationPeer: { showDedupedCopies: true } },
            false,
        ],
    ])("marks a linked peer copy as %s", (_name, row, isDeduplicated) => {
        const copy = toLibraryCopy(peerRow({ ...linked, ...row }), access());
        expect(copy.dedupOfKey).toBe("library:original");
        expect(copy.library?.isDeduplicated).toBe(isDeduplicated);
    });

    it("never hides a local copy", () => {
        const copy = toLibraryCopy(localRow(linked), access());
        expect(copy.library?.isDeduplicated).toBe(false);
    });
});

describe("toProviderCopy", () => {
    const row = { title: "Song", artist: "Artist", album: "Album" };

    it.each([
        ["tidal", { tidal: true }, null],
        ["tidal", { youtube: true }, "provider_disconnected"],
        ["youtube", { youtube: true }, null],
        ["youtube", { tidal: true }, "provider_disconnected"],
    ] as const)("checks %s against %j", (source, providers, reason) => {
        const copy = toProviderCopy("key", source, row, access(providers));
        expect(copy).toMatchObject({
            key: "key",
            source,
            isStored: true,
            artist: { id: null, name: "Artist" },
            album: { id: null, title: "Album" },
            unplayableReason: reason,
            library: null,
        });
    });
});

describe("deleted tracks", () => {
    it.each([
        ["TIDAL", "tidal"],
        ["YOUTUBE_MUSIC", "youtube"],
        ["LIBRARY", "unknown"],
        ["DISCOVERY", "unknown"],
        ["DISCOVERY_KEPT", "unknown"],
    ] as const)("reads a %s play as %s", (source, expected) => {
        expect(goneSource({ source })).toBe(expected);
    });

    it.each([
        ["Song", "Artist", "Album"],
        ["Song", "Artist", null],
        [null, null, null],
    ])("keeps the recorded names %s, %s, %s", (title, artist, albumTitle) => {
        const tally = goneTally("library:x", {
            title,
            artist,
            album: albumTitle,
        });
        const copy = toGoneCopy("library:x", tally);
        expect(copy.isStored).toBe(false);
        expect(copy.unplayableReason).toBe("recording_deleted");
        expect(copy.title).toBe(title);
        expect(copy.artist?.name ?? null).toBe(artist);
        expect(copy.album?.title ?? null).toBe(albumTitle);
    });
});
