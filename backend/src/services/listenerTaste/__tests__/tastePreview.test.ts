jest.mock("../../../config", () => ({
    config: { features: { federation: false } },
}));
jest.mock("../../../utils/db", () => ({ prisma: {} }));

import {
    chosenArtistIds,
    spreadPreview,
    toPlayableTracks,
    type PreviewRow,
} from "../tastePreview";
import type { ResolvedSavedArtist } from "../tastePolicy";

const peer = { id: "peer", name: "Peer", outboundStatus: "ACTIVE" };
/** Only the columns that the payload reads. */
const row = (id: string, fields: object = {}) =>
    ({
        id,
        title: id,
        duration: 180,
        origin: "LOCAL",
        fileSize: BigInt(5_000_000_000),
        federationPeer: null,
        album: {
            id: "album",
            title: "Album",
            coverUrl: "/cover",
            artist: { id: "artist", name: "Artist" },
        },
        ...fields,
    }) as unknown as PreviewRow;

describe("playable tracks", () => {
    it("follow the requested order and skip missing ones", () => {
        const rows = [row("a"), row("b"), row("c")];
        const tracks = toPlayableTracks(rows, ["c", "gone", "a", "b"]);
        expect(tracks.map(({ id }) => id)).toEqual(["c", "a", "b"]);
    });

    it("can be sent as JSON and name a peer as their source", () => {
        const [local, remote] = toPlayableTracks(
            [
                row("local"),
                row("remote", { origin: "FEDERATED", federationPeer: peer }),
            ],
            ["local", "remote"],
        );
        expect(JSON.parse(JSON.stringify(local))).toMatchObject({
            fileSize: 5_000_000_000,
            artist: { id: "artist", name: "Artist" },
            album: { coverArt: "/cover" },
        });
        expect(local).not.toHaveProperty("streamSource");
        expect(remote).toMatchObject({
            streamSource: "peer",
            peer: { id: "peer", name: "Peer", online: true },
        });
    });
});

it("combines direct and saved artists once and skips unavailable ones", () => {
    const saved = (id: string | null) =>
        ({ artist: id === null ? null : { id } }) as ResolvedSavedArtist;
    expect(
        chosenArtistIds(
            [{ artistId: "a" }, { preferenceId: "row" }, { artistId: "b" }],
            [saved("b"), saved(null), saved("c")],
        ),
    ).toEqual(["a", "b", "c"]);
});

it("keeps songs of one artist apart and unknown artists separate", () => {
    const by = (id: string, artist: string | null) => ({
        id,
        artist: { id: artist },
    });
    const spread = spreadPreview([
        by("1", "x"),
        by("2", "x"),
        by("3", null),
        by("4", null),
    ]);
    const artists = spread.map(({ artist }) => artist.id);
    expect(spread).toHaveLength(4);
    expect(
        artists.some((id, index) => id === "x" && artists[index + 1] === "x"),
    ).toBe(false);
});
