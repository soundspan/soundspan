import { upsertFederationArtistPage } from "../federationSyncPersistence";
import type { ArtistEnvelope } from "../federationSyncPage";

jest.mock("../../../services/federationClient", () => ({
    MAX_PAGE_ITEMS: 500,
}));

function input(id: string) {
    const item: ArtistEnvelope = {
        id,
        mediaType: "artist",
        updatedAt: "2026-08-20T12:00:00.000Z",
        attributes: { name: id, normalizedName: id, mbid: "incoming-" + id },
    };
    return { item, mbid: item.attributes.mbid };
}

const first = {
    id: "local-a",
    peerId: "peer",
    remoteId: "a",
    mbid: "stored-a",
};
const second = {
    id: "local-b",
    peerId: "peer",
    remoteId: "b",
    mbid: "stored-b",
};

function writer(result: unknown) {
    return { $queryRaw: jest.fn().mockResolvedValue(result) };
}

describe("federation page results", () => {
    it("restores input order using the identities returned by the database", async () => {
        const tx = writer([second, first]);
        const rows = await upsertFederationArtistPage(tx, "peer", [
            input("a"),
            input("b"),
        ]);
        expect(rows).toEqual([
            { id: "local-a", remoteId: "a", mbid: "stored-a" },
            { id: "local-b", remoteId: "b", mbid: "stored-b" },
        ]);
        expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it.each([
        ["invalid response", null],
        ["missing row", [first]],
        ["duplicate remote id", [first, { ...second, remoteId: "a" }]],
        ["duplicate local id", [first, { ...second, id: first.id }]],
        ["wrong peer", [first, { ...second, peerId: "other" }]],
        ["unexpected remote id", [first, { ...second, remoteId: "c" }]],
        ["empty local id", [first, { ...second, id: "" }]],
        ["invalid artist identity", [first, { ...second, mbid: null }]],
    ])("rejects a result with %s", async (_name, result) => {
        await expect(
            upsertFederationArtistPage(writer(result), "peer", [
                input("a"),
                input("b"),
            ]),
        ).rejects.toThrow("Invalid federation page result");
    });

    it("rejects duplicate remote ids before sending the page", async () => {
        const tx = writer([]);
        await expect(
            upsertFederationArtistPage(tx, "peer", [input("a"), input("a")]),
        ).rejects.toThrow("Duplicate federation page identity");
        expect(tx.$queryRaw).not.toHaveBeenCalled();
    });

    it("skips empty pages", async () => {
        const tx = writer([]);
        await expect(
            upsertFederationArtistPage(tx, "peer", []),
        ).resolves.toEqual([]);
        expect(tx.$queryRaw).not.toHaveBeenCalled();
    });
});
