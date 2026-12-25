const mockAlbums = jest.fn();
jest.mock("../../../utils/db", () => ({
    prisma: {
        album: { findMany: mockAlbums },
        federationPeer: { findMany: async () => [] },
    },
}));

import { findOwnedReleases } from "../ownedReleases";

/** Tell whether an untagged library album counts as the release. */
async function owns(libraryTitle: string, releaseTitle: string) {
    mockAlbums.mockResolvedValue([
        {
            rgMbid: "temp-1",
            matchedRgMbid: null,
            title: libraryTitle,
            primaryType: "Album",
            artist: { name: "Taylor Swift", mbid: "temp-2" },
        },
    ]);
    const owned = await findOwnedReleases([
        {
            rgMbid: "rg-1",
            title: releaseTitle,
            artistName: "Taylor Swift",
            artistMbids: [],
            primaryType: "Album",
        },
    ]);
    return owned.has("rg-1");
}

describe("findOwnedReleases for untagged albums", () => {
    it.each([
        ["Fearless", "fearless"],
        ["Fearless (Deluxe Edition)", "Fearless"],
        ["Fearless [Remastered]", "Fearless"],
        ["Fearless", "Fearless (Platinum Edition)"],
        ["Red (Taylor's Version) [Deluxe]", "Red (Taylor's Version)"],
    ])("%s is %s", async (library, release) => {
        expect(await owns(library, release)).toBe(true);
    });

    it.each([
        ["Fearless", "Fearless (Taylor\u2019s Version)"],
        ["Fearless", "Fearless (Live)"],
        ["Fearless", "Fearless (Live, Deluxe Edition)"],
        ["Fearless", "Fearless (Acoustic Version)"],
        ["Fearless", "Fearless II"],
    ])("%s is not %s", async (library, release) => {
        expect(await owns(library, release)).toBe(false);
    });
});
