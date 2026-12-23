jest.mock("../../utils/db", () => ({
    prisma: {
        $executeRaw: jest.fn(),
        $queryRaw: jest.fn(),
        $transaction: jest.fn(),
        track: { findMany: jest.fn(), updateMany: jest.fn() },
        embeddingSpace: {
            findUnique: jest.fn(),
            updateMany: jest.fn(),
        },
    },
}));

jest.mock("../../utils/annQuery", () => ({
    runAnnQuery: jest.fn(),
}));

const mockGetActiveSpace = jest.fn();
const mockGetTargetSpaceId = jest.fn();

jest.mock("../embeddingSpaces", () => ({
    getActiveSpace: (...args: unknown[]) => mockGetActiveSpace(...args),
    getVibeEmbeddingTargetSpaceId: (...args: unknown[]) =>
        mockGetTargetSpaceId(...args),
}));

import { prisma } from "../../utils/db";
import { runAnnQuery } from "../../utils/annQuery";
import * as embeddingUtils from "../../utils/embedding";
import {
    countEmbeddedBrowsableTracks,
    countEmbeddedBrowsableTracksInSpace,
    countEmbeddedLocalTracks,
    fetchEmbeddingsByTrackIds,
    fetchTrackEmbedding,
    findLocalTracksNeedingActiveEmbedding,
    findNearestAmongTracks,
    findNearestToEmbedding,
    findTracksByTextEmbedding,
    upsertTrackEmbedding,
} from "../trackEmbeddings";

const mockQueryRaw = prisma.$queryRaw as jest.Mock;
const mockRunAnnQuery = runAnnQuery as jest.Mock;
const parseEmbeddingSpy = jest.spyOn(embeddingUtils, "parseEmbedding");

beforeEach(() => {
    jest.clearAllMocks();
    (prisma.$transaction as jest.Mock).mockImplementation(
        async (operation: (transaction: unknown) => Promise<unknown>) =>
            operation({
                $executeRaw: prisma.$executeRaw,
                $queryRaw: prisma.$queryRaw,
                embeddingSpace: {
                    updateMany: prisma.embeddingSpace.updateMany,
                },
                track: { updateMany: prisma.track.updateMany },
            }),
    );
    mockGetActiveSpace.mockResolvedValue({
        id: "space-active",
        family: "clap-music-audioset",
        checkpointHash: "checkpoint-hash",
        dim: 512,
        preprocessing: {},
    });
    mockGetTargetSpaceId.mockResolvedValue("space-active");
});

describe("upsertTrackEmbedding", () => {
    it("writes a complete finite CLAP vector", async () => {
        (prisma.$executeRaw as jest.Mock).mockResolvedValue(1);
        (prisma.$queryRaw as jest.Mock).mockResolvedValue([{ dim: 512 }]);
        (prisma.embeddingSpace.updateMany as jest.Mock).mockResolvedValue({
            count: 1,
        });

        await upsertTrackEmbedding(
            "track-1",
            Array(512).fill(0.25),
            "space-target",
        );

        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
        const [query, ...values] = (prisma.$executeRaw as jest.Mock).mock
            .calls[0];
        expect(query.join(" ")).toContain("space_id");
        expect(query.join(" ")).not.toContain("model_version");
        expect(values).toContain("space-target");
        expect(query.join(" ")).toContain("ON CONFLICT (track_id, space_id)");
        expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
        expect(prisma.embeddingSpace.updateMany).toHaveBeenCalledWith({
            where: {
                id: "space-target",
                status: { in: ["active", "migrating"] },
                cleaningAt: null,
                hadVectors: false,
            },
            data: { hadVectors: true },
        });
    });

    it("rolls back the vector write when the hadVectors marker fails", async () => {
        (prisma.$executeRaw as jest.Mock).mockResolvedValue(1);
        (prisma.$queryRaw as jest.Mock).mockResolvedValue([{ dim: 2 }]);
        (prisma.embeddingSpace.updateMany as jest.Mock).mockRejectedValue(
            new Error("marker write failed"),
        );

        await expect(
            upsertTrackEmbedding("track-rollback", [0.6, 0.8], "space-target"),
        ).rejects.toThrow("marker write failed");

        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
        expect(prisma.embeddingSpace.updateMany).toHaveBeenCalledTimes(1);
    });

    it("rejects malformed vectors before writing", async () => {
        (prisma.$queryRaw as jest.Mock).mockResolvedValue([{ dim: 2 }]);
        await expect(
            upsertTrackEmbedding("track-1", [0.25], "space-two-dimensional"),
        ).rejects.toThrow("2 finite values");
        expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });

    it("rejects a retired target before writing", async () => {
        (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);

        await expect(
            upsertTrackEmbedding("track-1", [0.6, 0.8], "space-retired"),
        ).rejects.toMatchObject({
            name: "EmbeddingTargetInvalidatedError",
            spaceId: "space-retired",
        });

        expect(prisma.$executeRaw).not.toHaveBeenCalled();
        expect(prisma.embeddingSpace.updateMany).not.toHaveBeenCalled();
    });

    it("completes only the claimed generation in the vector transaction", async () => {
        const completedAt = new Date("2026-08-17T12:00:00.000Z");
        (prisma.$queryRaw as jest.Mock).mockResolvedValue([{ dim: 2 }]);
        (prisma.track.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
        (prisma.$executeRaw as jest.Mock).mockResolvedValue(1);
        (prisma.embeddingSpace.updateMany as jest.Mock).mockResolvedValue({
            count: 0,
        });

        await upsertTrackEmbedding(
            "track-claimed",
            [0.6, 0.8],
            "space-target",
            { generation: 7, completedAt },
        );

        expect(prisma.track.updateMany).toHaveBeenCalledWith({
            where: {
                id: "track-claimed",
                origin: "LOCAL",
                removedAt: null,
                vibeAnalysisStatus: "processing",
                vibeAnalysisGeneration: 7,
            },
            data: {
                vibeAnalysisStatus: "completed",
                vibeAnalysisError: null,
                vibeAnalysisStartedAt: null,
                vibeAnalysisStatusUpdatedAt: completedAt,
            },
        });
    });

    it("aborts a stale generation before the vector upsert", async () => {
        (prisma.$queryRaw as jest.Mock).mockResolvedValue([{ dim: 2 }]);
        (prisma.track.updateMany as jest.Mock).mockResolvedValue({ count: 0 });

        await expect(
            upsertTrackEmbedding("track-stale", [0.6, 0.8], "space-target", {
                generation: 4,
                completedAt: new Date("2026-08-17T12:00:00.000Z"),
            }),
        ).rejects.toMatchObject({
            name: "VibeEmbeddingGenerationMismatchError",
            trackId: "track-stale",
            generation: 4,
        });

        expect(prisma.$executeRaw).not.toHaveBeenCalled();
        expect(prisma.embeddingSpace.updateMany).not.toHaveBeenCalled();
    });
});

describe("active-space maintenance", () => {
    it("selects local tracks missing an active-space embedding", async () => {
        (prisma.track.findMany as jest.Mock).mockResolvedValue([]);

        await findLocalTracksNeedingActiveEmbedding(25, "space-target");

        expect(prisma.track.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    origin: "LOCAL",
                    removedAt: null,
                    filePath: { not: null },
                    OR: expect.arrayContaining([
                        {
                            vibeAnalysisStatus: "completed",
                            embeddings: {
                                none: { spaceId: "space-target" },
                            },
                        },
                    ]),
                }),
                take: 25,
            }),
        );
    });

    it.each(["space-active", "space-migrating"])(
        "uses the target-space absence and shared status gate for %s",
        async (targetSpaceId) => {
            (prisma.track.findMany as jest.Mock).mockResolvedValue([]);

            await findLocalTracksNeedingActiveEmbedding(25, targetSpaceId);

            expect(prisma.track.findMany).toHaveBeenCalledWith(
                expect.objectContaining({
                    where: expect.objectContaining({
                        OR: [
                            { vibeAnalysisStatus: "pending" },
                            {
                                vibeAnalysisStatus: null,
                                embeddings: {
                                    none: { spaceId: targetSpaceId },
                                },
                            },
                            {
                                vibeAnalysisStatus: "completed",
                                embeddings: {
                                    none: { spaceId: targetSpaceId },
                                },
                            },
                        ],
                    }),
                }),
            );
        },
    );

    it("uses the worker-resolved target when the producer omits an override", async () => {
        (prisma.track.findMany as jest.Mock).mockResolvedValue([]);
        mockGetTargetSpaceId.mockResolvedValue("space-worker-target");

        await findLocalTracksNeedingActiveEmbedding(25);

        expect(prisma.track.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    OR: expect.arrayContaining([
                        {
                            vibeAnalysisStatus: "completed",
                            embeddings: {
                                none: { spaceId: "space-worker-target" },
                            },
                        },
                    ]),
                }),
            }),
        );
    });

    it("selects pending rebuild tracks even when a target vector already exists", async () => {
        (prisma.track.findMany as jest.Mock).mockResolvedValue([]);

        await findLocalTracksNeedingActiveEmbedding(25, "space-target");

        expect(prisma.track.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    OR: expect.arrayContaining([
                        { vibeAnalysisStatus: "pending" },
                    ]),
                }),
            }),
        );
    });
});

describe("fetchEmbeddingsByTrackIds", () => {
    it("joins visible tracks before returning embeddings", async () => {
        (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);

        await fetchEmbeddingsByTrackIds(["track-1"]);

        const query = (prisma.$queryRaw as jest.Mock).mock.calls[0][0];
        expect(query.join(" ")).toContain('JOIN "Track"');
        expect(query.join(" ")).toContain('t."removedAt" IS NULL');
        expect(query.join(" ")).toContain("te.space_id =");
    });

    it("does not query for an empty track list", async () => {
        await expect(fetchEmbeddingsByTrackIds([])).resolves.toEqual([]);
        expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });
});

describe("fetchTrackEmbedding", () => {
    it("parses the returned pgvector text", async () => {
        mockQueryRaw.mockResolvedValue([{ embedding: "[0.25,-0.5,1]" }]);

        await expect(fetchTrackEmbedding("track-1")).resolves.toEqual([
            0.25, -0.5, 1,
        ]);
        expect(parseEmbeddingSpy).toHaveBeenCalledWith("[0.25,-0.5,1]");
        const [query, ...values] = mockQueryRaw.mock.calls[0];
        expect(query.join(" ")).toContain("te.space_id =");
        expect(values).toContain("space-active");
    });

    it("returns null when the track has no embedding row", async () => {
        mockQueryRaw.mockResolvedValue([]);

        await expect(fetchTrackEmbedding("track-1")).resolves.toBeNull();
    });
});

describe("findNearestToEmbedding", () => {
    it("routes the unfiltered ANN query through runAnnQuery", async () => {
        const rows = [{ id: "track-1", distance: 0.1 }];
        mockRunAnnQuery.mockResolvedValue(rows);

        await expect(findNearestToEmbedding([0.1, 0.2], 5)).resolves.toBe(rows);

        expect(mockRunAnnQuery).toHaveBeenCalledTimes(1);
        const query = mockRunAnnQuery.mock.calls[0][0];
        expect(query.strings.join(" ")).toContain("FROM track_embeddings te");
        expect(query.strings.join(" ")).toContain("te.space_id =");
        expect(query.values).toContain("space-active");
        expect(query.values).toEqual([
            "[0.1,0.2]",
            "LOCAL",
            "FEDERATED",
            "space-active",
            "[0.1,0.2]",
            5,
        ]);
        expect(query.strings.join(" ")).not.toContain("!= ALL");
    });

    it("preserves the exclusion branch", async () => {
        mockRunAnnQuery.mockResolvedValue([]);

        await findNearestToEmbedding([0.1, 0.2], 5, ["track-2"]);

        const query = mockRunAnnQuery.mock.calls[0][0];
        expect(query.strings.join(" ")).toContain("!= ALL");
        expect(query.values).toContainEqual(["track-2"]);
        expect(query.values).toContain("space-active");
        expect(query.values).toEqual([
            "[0.1,0.2]",
            "LOCAL",
            "FEDERATED",
            "space-active",
            ["track-2"],
            "[0.1,0.2]",
            5,
        ]);
    });

    it("searches a supplied space without resolving the active one", async () => {
        mockRunAnnQuery.mockResolvedValue([]);

        await findNearestToEmbedding([0.1, 0.2], 5, [], "space-seeds");

        const query = mockRunAnnQuery.mock.calls[0][0];
        expect(query.values).toContain("space-seeds");
        expect(query.values).not.toContain("space-active");
        expect(mockGetActiveSpace).not.toHaveBeenCalled();
    });
});

describe("findNearestAmongTracks", () => {
    it("runs an exact, fenced query with bound candidate IDs", async () => {
        const rows = [{ id: "track-2", distance: 0.125 }];
        mockQueryRaw.mockResolvedValue(rows);

        await expect(
            findNearestAmongTracks([0.25, 0.75], ["track-1", "track-2"], 2),
        ).resolves.toBe(rows);

        expect(mockRunAnnQuery).not.toHaveBeenCalled();
        const query = mockQueryRaw.mock.calls[0][0];
        expect(query.strings.join(" ")).toContain("FROM (");
        expect(query.strings.join(" ")).toContain("OFFSET 0");
        expect(query.strings.join(" ")).toContain(
            "ORDER BY sub.distance ASC, sub.id ASC",
        );
        expect(query.values).toEqual([
            "[0.25,0.75]",
            "space-active",
            ["track-1", "track-2"],
            2,
        ]);
    });

    it.each([
        { embedding: [], candidateIds: ["track-1"], limit: 1 },
        { embedding: [Number.NaN], candidateIds: ["track-1"], limit: 1 },
        { embedding: [0.5], candidateIds: [], limit: 1 },
        {
            embedding: [0.5],
            candidateIds: Array.from(
                { length: 15_001 },
                (_, index) => `track-${index}`,
            ),
            limit: 1,
        },
        { embedding: [0.5], candidateIds: ["track-1"], limit: 0 },
        { embedding: [0.5], candidateIds: ["track-1"], limit: 33 },
        { embedding: [0.5], candidateIds: ["track-1"], limit: 1.5 },
    ])("rejects out-of-range exact-query input %#", async (input) => {
        await expect(
            findNearestAmongTracks(
                input.embedding,
                input.candidateIds,
                input.limit,
            ),
        ).rejects.toBeInstanceOf(RangeError);
        expect(mockGetActiveSpace).not.toHaveBeenCalled();
        expect(mockQueryRaw).not.toHaveBeenCalled();
    });
});

describe("findTracksByTextEmbedding", () => {
    it("queries the requested provider space for text search", async () => {
        const rows = [{ id: "track-1", distance: 0.2 }];
        mockRunAnnQuery.mockResolvedValue(rows);

        await expect(
            findTracksByTextEmbedding([0.25, 0.75], 0.8, 60, "space-migrating"),
        ).resolves.toBe(rows);

        expect(mockRunAnnQuery).toHaveBeenCalledTimes(1);
        const query = mockRunAnnQuery.mock.calls[0][0];
        expect(query.strings.join(" ")).toContain("FROM track_embeddings te");
        expect(query.strings.join(" ")).toContain("te.space_id =");
        expect(query.values).toContain("space-migrating");
        const values = query.values as unknown[];
        // Pin binding positions so a maxDistance/candidateLimit swap cannot
        // pass: LIMIT binds last, preceded by the ORDER BY vector, preceded
        // by the distance bound.
        expect(values[values.length - 1]).toBe(60);
        expect(values[values.length - 2]).toBe("[0.25,0.75]");
        expect(values[values.length - 3]).toBe(0.8);
        expect(values.filter((value) => value === "[0.25,0.75]")).toHaveLength(
            3,
        );
        expect(mockRunAnnQuery).toHaveBeenCalledWith(query, undefined, {
            statementTimeoutMs: 5_000,
            timeoutMessage: "Vibe text search query timed out",
        });
    });

    it("caps exact-scan candidates at the route maximum", async () => {
        mockRunAnnQuery.mockResolvedValue([]);

        await findTracksByTextEmbedding(
            [0.25, 0.75],
            0.8,
            50_000,
            "space-migrating",
        );

        const query = mockRunAnnQuery.mock.calls[0][0];
        expect(query.values[query.values.length - 1]).toBe(300);
    });
});

describe("embedding counts", () => {
    it("binds the requested space when counting browsable embeddings", async () => {
        mockQueryRaw.mockResolvedValue([{ count: BigInt(4) }]);

        await expect(
            countEmbeddedBrowsableTracksInSpace("space-requested"),
        ).resolves.toBe(4);

        const [query, ...values] = mockQueryRaw.mock.calls[0];
        expect(query.join(" ")).toContain("FROM track_embeddings te");
        expect(query.join(" ")).toContain("te.space_id =");
        expect(values).toContain("space-requested");
        expect(mockGetActiveSpace).not.toHaveBeenCalled();
    });

    it("counts browsable embeddings in the active space", async () => {
        mockQueryRaw.mockResolvedValue([{ count: BigInt(4) }]);

        await expect(countEmbeddedBrowsableTracks()).resolves.toBe(4);

        expect(mockGetActiveSpace).toHaveBeenCalledTimes(1);
        const [, ...values] = mockQueryRaw.mock.calls[0];
        expect(values).toContain("space-active");
    });

    it("counts only local embeddings for analysis status", async () => {
        mockQueryRaw.mockResolvedValue([{ count: BigInt(3) }]);

        await expect(countEmbeddedLocalTracks()).resolves.toBe(3);

        const query = mockQueryRaw.mock.calls[0][0];
        expect(query.join(" ")).toContain("t.origin =");
        expect(query.join(" ")).toContain("te.space_id =");
    });

    it("returns zero when a count query has no rows", async () => {
        mockQueryRaw.mockResolvedValue([]);

        await expect(countEmbeddedBrowsableTracks()).resolves.toBe(0);
        await expect(countEmbeddedLocalTracks()).resolves.toBe(0);
    });
});
