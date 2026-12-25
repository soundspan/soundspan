const mockFindMany = jest.fn();
jest.mock("../../../utils/db", () => ({
    prisma: { artist: { findMany: mockFindMany } },
}));

import type { TasteSeed } from "../../listenerTaste/tasteProfilePolicy";
import { loadArtistWeights } from "../releaseArtists";

const AIR = "0383dadf-2a4e-4d10-a46a-e9e041da8eb3";
const TWIN = AIR.replace("0", "1");

const seed = (key: string, weight: number, artistId?: string): TasteSeed => ({
    key,
    name: key,
    artistId: artistId ?? null,
    weight,
    origin: "played",
});
const row = (id: string, normalizedName: string, mbid: string) => ({
    id,
    normalizedName,
    mbid,
});
const weigh = async (...seeds: TasteSeed[]) => [
    ...(await loadArtistWeights(seeds)),
];

describe("loadArtistWeights", () => {
    it("uses the id of the played artist, also when a namesake exists", async () => {
        mockFindMany.mockResolvedValue([
            row("a", "air", AIR.toUpperCase()),
            row("b", "air", TWIN),
        ]);
        expect(await weigh(seed("air", 3, "a"))).toEqual([[AIR, 3]]);
    });

    it("finds a streamed artist by name only when the name is unique", async () => {
        mockFindMany.mockResolvedValue([
            row("a", "air", AIR),
            row("s", "air", "temp-remote-1"),
        ]);
        expect(await weigh(seed("air", 2, "s"))).toEqual([[AIR, 2]]);
        mockFindMany.mockResolvedValue([
            row("a", "air", AIR),
            row("b", "air", TWIN),
        ]);
        expect(await weigh(seed("air", 2))).toEqual([]);
    });

    it("reads the real id that an artist of a peer carries", async () => {
        const encoded = Buffer.from(AIR).toString("base64url");
        const ofPeer = row("p", "air", `federation:peer:${encoded}`);
        mockFindMany.mockResolvedValue([ofPeer]);
        expect(await weigh(seed("air", 2, "p"))).toEqual([[AIR, 2]]);
        // The same artist on both servers is no namesake.
        mockFindMany.mockResolvedValue([ofPeer, row("a", "air", AIR)]);
        expect(await weigh(seed("air", 2))).toEqual([[AIR, 2]]);
    });

    it("keeps the larger weight of two spellings and skips unknown artists", async () => {
        mockFindMany.mockResolvedValue([row("a", "air", AIR)]);
        expect(
            await weigh(seed("air", 5, "a"), seed("aïr", 1, "a"), seed("x", 9)),
        ).toEqual([[AIR, 5]]);
    });

    it("reads nothing for a listener without artists", async () => {
        mockFindMany.mockClear();
        expect(await weigh()).toEqual([]);
        expect(mockFindMany).not.toHaveBeenCalled();
    });
});
