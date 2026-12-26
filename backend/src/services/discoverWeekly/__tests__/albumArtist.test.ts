const mockReleaseGroup = jest.fn();
jest.mock("../../musicbrainz", () => ({
    musicBrainzService: { getReleaseGroup: mockReleaseGroup },
}));

import { checkAlbumArtist } from "../albumArtist";

const credit = (name: string, creditedAs?: string) => ({
    "artist-credit": [{ name: creditedAs, artist: { id: "mbid", name } }],
});

describe("checkAlbumArtist", () => {
    it.each([
        ["the same artist", credit("Björk")],
        ["another spelling", credit("Guðmundsdóttir", "Bjork")],
    ])("reads the id of %s", async (_, reply) => {
        mockReleaseGroup.mockResolvedValue(reply);
        await expect(checkAlbumArtist("rg", "Björk")).resolves.toEqual({
            isOther: false,
            mbid: "mbid",
        });
    });

    it("notices an album of somebody else", async () => {
        mockReleaseGroup.mockResolvedValue(credit("The Doors"));
        await expect(checkAlbumArtist("rg", "The Band")).resolves.toEqual({
            isOther: true,
        });
    });

    it.each([null, { "artist-credit": [] }])(
        "judges nothing without a credit: %j",
        async (reply) => {
            mockReleaseGroup.mockResolvedValue(reply);
            await expect(checkAlbumArtist("rg", "Air")).resolves.toEqual({
                isOther: false,
            });
        },
    );

    it("judges nothing during an outage", async () => {
        mockReleaseGroup.mockRejectedValue(new Error("busy"));
        await expect(checkAlbumArtist("rg", "Air")).resolves.toEqual({
            isOther: false,
        });
    });
});
