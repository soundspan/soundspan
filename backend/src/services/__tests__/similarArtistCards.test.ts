const mockFindMany = jest.fn();
const mockImage = jest.fn();
jest.mock("../../utils/db", () => ({
    prisma: { artist: { findMany: mockFindMany } },
}));
jest.mock("../metadata/artistImageResolver", () => ({
    resolveArtistImage: mockImage,
}));

import { buildSimilarArtistCards } from "../similarArtistCards";

describe("buildSimilarArtistCards", () => {
    beforeEach(() => jest.resetAllMocks());

    it("finds a library artist by its normalized name", async () => {
        mockFindMany.mockResolvedValue([
            {
                id: "b",
                name: "Björk",
                normalizedName: "bjork",
                mbid: null,
                heroUrl: "native:b.jpg",
                _count: { albums: 3 },
            },
        ]);
        mockImage.mockRejectedValue(new Error("down"));

        const cards = await buildSimilarArtistCards([
            { name: "Björk", match: 1 },
            { name: "Moby", match: 0.5 },
        ]);

        expect(mockFindMany.mock.calls[0][0].where).toEqual({
            OR: [{ normalizedName: { in: ["bjork", "moby"] } }],
        });
        expect(cards).toMatchObject([
            {
                id: "b",
                inLibrary: true,
                ownedAlbumCount: 3,
                coverArt: "native:b.jpg",
            },
            {
                id: "Moby",
                inLibrary: false,
                ownedAlbumCount: 0,
                coverArt: null,
            },
        ]);
    });
});
