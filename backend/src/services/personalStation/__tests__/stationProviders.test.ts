jest.mock("../../../config", () => ({
    config: { features: { federation: false } },
}));
jest.mock("../../../utils/db", () => ({ prisma: {} }));

import type {
    HydratedRemoteLibraryTrack,
    RemoteLibraryTrack,
} from "../../remoteLibrary/types";
import { sampleProviderRows, toProviderLane } from "../stationProviders";

const row = (id: string): RemoteLibraryTrack => ({
    provider: "tidal",
    providerRowId: id,
    title: id,
    artistId: null,
    albumId: null,
    albumLocation: null,
    albumArtistId: null,
    albumMatchedRgMbid: null,
    albumMatchedInLibrary: false,
    likedAt: new Date(0),
    mappings: [{ id: "m", trackId: `library-${id}` }],
});
const details = {
    title: "Song",
    artist: "Björk",
    album: "Album",
    duration: 180,
    artistId: null,
    albumId: null,
    artistEntity: null,
    albumEntity: null,
};
const tidal = (id: string, tidalId: number): HydratedRemoteLibraryTrack => ({
    ...row(id),
    provider: "tidal",
    track: { ...details, id, tidalId },
});
const youtube = (id: string, videoId: string): HydratedRemoteLibraryTrack => ({
    ...row(id),
    provider: "youtube",
    track: { ...details, id, videoId, thumbnailUrl: null },
});

it("uses recently heard songs only for places that stay open", () => {
    const rows = ["a", "b", "c"].map(row);
    // One song was heard itself, the other through its library copy.
    const recent = new Set(["tidal:a", "track:library-b"]);
    const pick = (take: number) =>
        sampleProviderRows(rows, recent, take, () => 0).map(
            ({ providerRowId }) => providerRowId,
        );
    expect(pick(1)).toEqual(["c"]);
    expect(pick(2)[0]).toBe("c");
    expect(pick(9)).toHaveLength(3);
});

it("offers streamable songs as familiar and visibly remote", () => {
    const { candidates, payloads } = toProviderLane([
        tidal("t", 7),
        youtube("y", "video"),
        tidal("broken", 0),
        youtube("blank", " "),
    ]);
    expect(candidates).toEqual([
        expect.objectContaining({
            id: "tidal:7",
            keys: ["tidal:t", "track:library-t"],
            artistKey: "bjork",
            source: "tidal",
            lane: "familiar",
            energy: null,
        }),
        expect.objectContaining({ id: "yt:video", source: "youtube" }),
    ]);
    expect(payloads.get("tidal:7")).toMatchObject({ streamSource: "tidal" });
    expect(payloads.size).toBe(2);
});
