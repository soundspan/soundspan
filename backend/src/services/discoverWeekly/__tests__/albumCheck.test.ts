const mockReleaseGroup = jest.fn();
jest.mock("../../musicbrainz", () => ({
    musicBrainzService: { getReleaseGroup: mockReleaseGroup },
}));

import { checkAlbum } from "../albumCheck";

const credit = (name: string, extra: object = {}) => ({
    "primary-type": "Album",
    "artist-credit": [{ artist: { id: "mbid", name } }],
    ...extra,
});

describe("checkAlbum", () => {
    it.each([
        ["the same artist", credit("Björk")],
        [
            "another spelling",
            credit("", {
                "artist-credit": [
                    { name: "Bjork", artist: { id: "mbid", name: "B." } },
                ],
            }),
        ],
        ["an EP", credit("Björk", { "primary-type": "EP" })],
        [
            "an album that names the artist second",
            credit("", {
                "artist-credit": [
                    { artist: { id: "first", name: "Dirty Projectors" } },
                    { artist: { id: "mbid", name: "Björk" } },
                ],
            }),
        ],
    ])("accepts %s and reads the artist id", async (_, reply) => {
        mockReleaseGroup.mockResolvedValue(reply);
        await expect(checkAlbum("rg", "Björk")).resolves.toEqual({
            isUsable: true,
            artistMbid: "mbid",
        });
    });

    it.each([
        ["an album of somebody else", credit("The Doors")],
        ["a single", credit("The Band", { "primary-type": "Single" })],
        ["a live album", credit("The Band", { "secondary-types": ["Live"] })],
    ])("rejects %s", async (_, reply) => {
        mockReleaseGroup.mockResolvedValue(reply);
        await expect(checkAlbum("rg", "The Band")).resolves.toEqual({
            isUsable: false,
        });
    });

    it.each([null, { "artist-credit": [] }])(
        "judges nothing without a credit: %j",
        async (reply) => {
            mockReleaseGroup.mockResolvedValue(reply);
            await expect(checkAlbum("rg", "Air")).resolves.toEqual({
                isUsable: true,
            });
        },
    );

    it("judges nothing during an outage", async () => {
        mockReleaseGroup.mockRejectedValue(new Error("busy"));
        await expect(checkAlbum("rg", "Air")).resolves.toEqual({
            isUsable: true,
        });
    });
});
