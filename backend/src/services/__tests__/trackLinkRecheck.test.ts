const tx = {
    trackMapping: {
        findFirst: jest.fn(),
        updateMany: jest.fn(),
        createMany: jest.fn(),
    },
};
const mockPrisma = {
    trackMapping: { findMany: jest.fn() },
    $transaction: jest.fn((run: (client: typeof tx) => unknown) => run(tx)),
};

jest.mock("../../utils/db", () => ({ prisma: mockPrisma }));
jest.mock("../../utils/logger", () => {
    const logger: Record<string, jest.Mock> = {
        info: jest.fn(),
        warn: jest.fn(),
        child: jest.fn(() => logger),
    };
    return { logger };
});
jest.mock("../../config", () => ({
    config: {
        workers: {
            trackReconciliationMaxRows: 100,
            trackReconciliationTimeoutMs: 60_000,
        },
    },
}));

import { recheckTrackLinks } from "../trackLinkRecheck";

const LANTERNS = "The Lanterns";
const HARBORS = "The Harbors";

function providerSong(artist: string) {
    return { title: "Glass Tide", artist, duration: 200 };
}

/** A stored link of a library song by The Lanterns. */
function link(id: string, tidalArtist: string, youtubeArtist?: string) {
    return {
        id,
        trackId: `${id}-library`,
        trackTidalId: `${id}-tidal`,
        trackYtMusicId: youtubeArtist ? `${id}-youtube` : null,
        track: {
            title: "Glass Tide",
            duration: 200,
            isrc: null,
            album: { artist: { name: LANTERNS } },
        },
        trackTidal: { ...providerSong(tidalArtist), isrc: null },
        trackYtMusic: youtubeArtist ? providerSong(youtubeArtist) : null,
    };
}

/** What the job stored, by the id of the link. */
function stored() {
    return tx.trackMapping.updateMany.mock.calls.map(([{ where, data }]) => [
        where.id,
        data,
    ]);
}

// The PostgreSQL suite proves the queries. These tests cover the decisions and
// the failures that a real database does not give on demand.
describe("recheckTrackLinks", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        tx.trackMapping.findFirst.mockResolvedValue(null);
        tx.trackMapping.updateMany.mockResolvedValue({ count: 1 });
        tx.trackMapping.createMany.mockResolvedValue({ count: 1 });
    });

    it("writes nothing for a link of one artist", async () => {
        mockPrisma.trackMapping.findMany.mockResolvedValue([
            link("a", LANTERNS),
        ]);

        await expect(recheckTrackLinks()).resolves.toEqual({
            checked: 1,
            released: 0,
            retired: 0,
            failed: 0,
            nextCursor: null,
        });
        expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it("gives the song that leaves a row of its own", async () => {
        mockPrisma.trackMapping.findMany.mockResolvedValue([
            link("a", HARBORS, LANTERNS),
        ]);

        await expect(recheckTrackLinks()).resolves.toMatchObject({
            released: 1,
        });
        expect(stored()).toEqual([
            [
                "a",
                {
                    trackId: "a-library",
                    trackTidalId: null,
                    trackYtMusicId: "a-youtube",
                },
            ],
        ]);
        expect(tx.trackMapping.createMany).toHaveBeenCalledWith({
            data: [
                { trackTidalId: "a-tidal", confidence: 1, source: "gap-fill" },
            ],
            skipDuplicates: true,
        });
    });

    it("counts a link that somebody changed in the meantime as kept", async () => {
        mockPrisma.trackMapping.findMany.mockResolvedValue([
            link("a", HARBORS),
        ]);
        tx.trackMapping.updateMany.mockResolvedValue({ count: 0 });

        await expect(recheckTrackLinks()).resolves.toMatchObject({
            checked: 1,
            released: 0,
            retired: 0,
        });
        expect(tx.trackMapping.createMany).not.toHaveBeenCalled();
    });

    it("retires a link when another one already has the remaining songs", async () => {
        mockPrisma.trackMapping.findMany.mockResolvedValue([
            link("a", HARBORS, LANTERNS),
        ]);
        tx.trackMapping.updateMany.mockRejectedValueOnce(
            Object.assign(new Error("duplicate"), { code: "P2002" }),
        );

        await expect(recheckTrackLinks()).resolves.toMatchObject({
            released: 0,
            retired: 1,
        });
        expect(stored().at(-1)).toEqual([
            "a",
            { stale: true, staleAt: expect.any(Date) },
        ]);
    });

    it("checks the later links after one that cannot be stored", async () => {
        mockPrisma.trackMapping.findMany.mockResolvedValue([
            link("a", HARBORS),
            link("b", HARBORS),
        ]);
        tx.trackMapping.updateMany.mockRejectedValueOnce(
            new Error("connection lost"),
        );

        await expect(recheckTrackLinks()).resolves.toMatchObject({
            checked: 2,
            released: 1,
            failed: 1,
        });
        expect(stored().at(-1)?.[0]).toBe("b");
    });

    it("continues after the last checked link in the next run", async () => {
        mockPrisma.trackMapping.findMany.mockResolvedValue([
            link("c", LANTERNS),
        ]);

        await expect(
            recheckTrackLinks({ startAfter: "b", maxRows: 1 }),
        ).resolves.toMatchObject({ checked: 1, nextCursor: "c" });
        expect(mockPrisma.trackMapping.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({ id: { gt: "b" } }),
                take: 1,
            }),
        );
    });

    it("stops before the first query when it is cancelled", async () => {
        await expect(
            recheckTrackLinks({ signal: AbortSignal.abort(new Error("stop")) }),
        ).rejects.toThrow("stop");
        expect(mockPrisma.trackMapping.findMany).not.toHaveBeenCalled();
    });
});
