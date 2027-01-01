const mockPrisma = {
    trackMapping: {
        findMany: jest.fn(),
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
    },
    userSettings: {
        findMany: jest.fn(),
    },
    systemSettings: {
        findUnique: jest.fn(),
    },
    trackTidal: {
        findMany: jest.fn(),
    },
    trackYtMusic: {
        findMany: jest.fn(),
    },
    track: {
        findMany: jest.fn(),
    },
    $transaction: jest.fn(),
};

const mockLogger: Record<string, jest.Mock> = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
};
mockLogger.child.mockReturnValue(mockLogger);

const mockYieldToEventLoop = jest.fn(async () => undefined);

jest.mock("../../utils/db", () => ({ prisma: mockPrisma }));
jest.mock("../../utils/logger", () => ({ logger: mockLogger }));
jest.mock("../../utils/async", () => ({
    yieldToEventLoop: mockYieldToEventLoop,
}));
jest.mock("../../config", () => ({
    config: {
        workers: {
            trackReconciliationMaxRows: 2,
            trackReconciliationTimeoutMs: 60_000,
        },
    },
}));
jest.mock("../tidalStreaming", () => ({
    tidalStreamingService: {
        restoreOAuth: jest.fn(),
        findMatchesForAlbum: jest.fn(),
    },
}));

const mockOpenSharedSession = jest.fn();
jest.mock("../tidalCredentials", () => ({
    openSharedTidalSession: mockOpenSharedSession,
}));

import { trackReconciliationService } from "../trackReconciliation";
import { clearTidalSharingCache } from "../tidalSharing";
import { trackMappingService } from "../trackMappingService";
import { tidalStreamingService } from "../tidalStreaming";

describe("TrackReconciliationService", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockPrisma.trackMapping.findMany.mockReset();
        mockPrisma.trackMapping.findFirst.mockReset();
        mockPrisma.trackMapping.create.mockReset();
        mockPrisma.trackMapping.update.mockReset();
        mockPrisma.trackMapping.updateMany.mockReset();
        mockPrisma.trackTidal.findMany.mockReset();
        mockPrisma.trackYtMusic.findMany.mockReset();
        mockPrisma.track.findMany.mockReset();
        mockPrisma.userSettings.findMany.mockReset();
        mockPrisma.systemSettings.findUnique.mockReset();
        clearTidalSharingCache();
        mockPrisma.$transaction.mockReset();
        // Default: empty local library
        mockPrisma.track.findMany.mockResolvedValue([]);
        // Default: no orphans
        mockPrisma.trackTidal.findMany.mockResolvedValue([]);
        mockPrisma.trackYtMusic.findMany.mockResolvedValue([]);
        // Default: transaction passes through
        mockPrisma.$transaction.mockImplementation(
            async (callback: (tx: typeof mockPrisma) => unknown) =>
                callback(mockPrisma),
        );
        mockPrisma.trackMapping.findFirst.mockResolvedValue(null);
        mockPrisma.trackMapping.findMany.mockResolvedValue([]);
        mockPrisma.userSettings.findMany.mockResolvedValue([]);
        mockPrisma.trackMapping.create.mockImplementation(
            async (args: any) => ({
                id: `orphan-mapping-${Math.random().toString(36).slice(2, 8)}`,
                ...args.data,
                stale: false,
                createdAt: new Date(),
            }),
        );
        (tidalStreamingService.restoreOAuth as jest.Mock).mockResolvedValue(
            false,
        );
        (
            tidalStreamingService.findMatchesForAlbum as jest.Mock
        ).mockResolvedValue([]);
    });

    describe("reconcile", () => {
        it("returns early when no unlinked mappings exist", async () => {
            mockPrisma.trackMapping.findMany.mockResolvedValue([]);

            const result = await trackReconciliationService.reconcile();

            expect(result).toEqual({ processed: 0, linked: 0, skipped: 0 });
            expect(mockPrisma.trackMapping.update).not.toHaveBeenCalled();
        });

        it("returns early when no local library tracks exist", async () => {
            mockPrisma.trackMapping.findMany
                .mockResolvedValueOnce([
                    {
                        id: "m1",
                        createdAt: new Date("2026-03-01T00:00:00.000Z"),
                        trackId: null,
                        trackTidal: {
                            title: "Song",
                            artist: "Artist",
                            album: "Album",
                            duration: 200,
                            isrc: null,
                        },
                        trackYtMusic: null,
                    },
                ])
                .mockResolvedValueOnce([
                    {
                        id: "m2",
                        createdAt: new Date("2026-03-01T00:00:01.000Z"),
                        trackId: null,
                        trackTidal: {
                            title: "Song 2",
                            artist: "Artist",
                            album: "Album",
                            duration: 210,
                            isrc: null,
                        },
                        trackYtMusic: null,
                    },
                ])
                .mockResolvedValueOnce([]);
            mockPrisma.track.findMany.mockResolvedValue([]);

            const result = await trackReconciliationService.reconcile(1);

            expect(result).toEqual({ processed: 2, linked: 0, skipped: 2 });
            expect(mockPrisma.trackMapping.update).not.toHaveBeenCalled();
        });

        it("links mapping via Tidal metadata match", async () => {
            mockPrisma.trackMapping.findMany.mockResolvedValue([
                {
                    id: "m1",
                    trackId: null,
                    trackTidal: {
                        title: "Song",
                        artist: "Artist",
                        album: "Album",
                        duration: 200,
                        isrc: null,
                    },
                    trackYtMusic: null,
                },
            ]);
            mockPrisma.track.findMany.mockResolvedValue([
                {
                    id: "t1",
                    title: "Song",
                    duration: 200,
                    filePath: "/music/song.flac",
                    album: { title: "Album", artist: { name: "Artist" } },
                },
            ]);

            const result = await trackReconciliationService.reconcile();

            expect(result.linked).toBe(1);
            expect(mockPrisma.trackMapping.update).toHaveBeenCalledWith({
                where: { id: "m1" },
                data: expect.objectContaining({
                    trackId: "t1",
                }),
            });
        });

        it("links a non-Latin song only to the same song", async () => {
            const unlinked = (id: string, artist: string, title: string) => ({
                id,
                trackId: null,
                trackTidal: {
                    title,
                    artist,
                    album: "",
                    duration: 200,
                    isrc: null,
                },
                trackYtMusic: null,
            });
            mockPrisma.trackMapping.findMany.mockResolvedValue([
                unlinked("other", "東京事変", "群青日和"),
                unlinked("same", "Кино", "Группа крови"),
            ]);
            mockPrisma.track.findMany.mockResolvedValue([
                {
                    id: "t1",
                    title: "Группа крови",
                    duration: 200,
                    filePath: "/music/song.flac",
                    album: { title: "Альбом", artist: { name: "Кино" } },
                },
            ]);

            const result = await trackReconciliationService.reconcile();

            expect(result).toEqual({ processed: 2, linked: 1, skipped: 1 });
            expect(mockPrisma.trackMapping.update.mock.calls).toEqual([
                [
                    {
                        where: { id: "same" },
                        data: { trackId: "t1", confidence: 0.85 },
                    },
                ],
            ]);
        });

        it("links mapping via metadata match when no ISRC", async () => {
            mockPrisma.trackMapping.findMany.mockResolvedValue([
                {
                    id: "m2",
                    trackId: null,
                    trackTidal: null,
                    trackYtMusic: {
                        title: "My Song",
                        artist: "Some Artist",
                        album: "The Album",
                        duration: 180,
                    },
                },
            ]);
            mockPrisma.track.findMany.mockResolvedValue([
                {
                    id: "t2",
                    title: "My Song",
                    duration: 180,
                    filePath: "/music/my-song.flac",
                    album: {
                        title: "The Album",
                        artist: { name: "Some Artist" },
                    },
                },
            ]);

            const result = await trackReconciliationService.reconcile();

            expect(result.linked).toBe(1);
            expect(mockPrisma.trackMapping.update).toHaveBeenCalledWith({
                where: { id: "m2" },
                data: expect.objectContaining({
                    trackId: "t2",
                }),
            });
        });

        it("skips mappings with no matching local track", async () => {
            mockPrisma.trackMapping.findMany.mockResolvedValue([
                {
                    id: "m3",
                    trackId: null,
                    trackTidal: null,
                    trackYtMusic: {
                        title: "Obscure Track",
                        artist: "Unknown Artist",
                        album: "Rare Album",
                        duration: 300,
                    },
                },
            ]);
            mockPrisma.track.findMany.mockResolvedValue([
                {
                    id: "t3",
                    title: "Completely Different Song",
                    duration: 120,
                    filePath: "/music/diff.flac",
                    album: {
                        title: "Other Album",
                        artist: { name: "Other Artist" },
                    },
                },
            ]);

            const result = await trackReconciliationService.reconcile();

            expect(result.linked).toBe(0);
            expect(result.skipped).toBe(1);
            expect(mockPrisma.trackMapping.update).not.toHaveBeenCalled();
        });

        it("skips mappings with no provider data", async () => {
            mockPrisma.trackMapping.findMany.mockResolvedValue([
                {
                    id: "m4",
                    trackId: null,
                    trackTidal: null,
                    trackYtMusic: null,
                },
            ]);
            mockPrisma.track.findMany.mockResolvedValue([
                {
                    id: "t4",
                    title: "Song",
                    duration: 200,
                    filePath: "/music/song.flac",
                    album: { title: "Album", artist: { name: "Artist" } },
                },
            ]);

            const result = await trackReconciliationService.reconcile();

            expect(result.skipped).toBe(1);
            expect(result.linked).toBe(0);
        });

        it("respects batch size parameter", async () => {
            mockPrisma.trackMapping.findMany.mockResolvedValue([]);

            await trackReconciliationService.reconcile(1, 2);

            expect(mockPrisma.trackMapping.findMany).toHaveBeenCalledWith(
                expect.objectContaining({ take: 1 }),
            );
        });

        it("uses the configured row cap when the caller omits maxRows", async () => {
            mockPrisma.trackMapping.findMany
                .mockResolvedValueOnce([
                    {
                        id: "m-limit-1",
                        createdAt: new Date("2026-03-01T00:00:00.000Z"),
                        trackTidal: null,
                        trackYtMusic: null,
                    },
                    {
                        id: "m-limit-2",
                        createdAt: new Date("2026-03-01T00:00:01.000Z"),
                        trackTidal: null,
                        trackYtMusic: null,
                    },
                ])
                .mockResolvedValueOnce([
                    {
                        id: "m-limit-3",
                        createdAt: new Date("2026-03-01T00:00:02.000Z"),
                        trackTidal: null,
                        trackYtMusic: null,
                    },
                ]);

            const result = await trackReconciliationService.reconcile();

            expect(result).toEqual({ processed: 2, linked: 0, skipped: 2 });
            expect(mockPrisma.trackMapping.findMany).toHaveBeenCalledTimes(1);
            expect(mockPrisma.trackMapping.findMany).toHaveBeenCalledWith(
                expect.objectContaining({ take: 2 }),
            );
        });

        it("returns a continuation cursor for a bounded reconciliation window", async () => {
            const startAfter = {
                id: "m-before-window",
                createdAt: new Date("2026-02-28T23:59:59.000Z"),
            };
            const lastRow = {
                id: "m-window-1",
                createdAt: new Date("2026-03-01T00:00:00.000Z"),
                trackTidal: null,
                trackYtMusic: null,
            };
            mockPrisma.trackMapping.findMany.mockResolvedValueOnce([lastRow]);

            const window = await trackReconciliationService.reconcileWindow({
                batchSize: 1,
                maxRows: 1,
                startAfter,
            });

            expect(window).toEqual({
                result: { processed: 1, linked: 0, skipped: 1 },
                nextCursor: {
                    id: lastRow.id,
                    createdAt: lastRow.createdAt,
                },
            });
            expect(mockPrisma.trackMapping.findMany).toHaveBeenCalledWith(
                expect.objectContaining({
                    where: expect.objectContaining({
                        OR: [
                            { createdAt: { gt: startAfter.createdAt } },
                            {
                                createdAt: startAfter.createdAt,
                                id: { gt: startAfter.id },
                            },
                        ],
                    }),
                }),
            );
        });

        it("rejects a pre-aborted reconciliation before querying", async () => {
            const controller = new AbortController();
            controller.abort(new Error("worker stopping"));

            await expect(
                trackReconciliationService.reconcile(1, 1, {
                    signal: controller.signal,
                }),
            ).rejects.toThrow("worker stopping");
            expect(mockPrisma.trackMapping.findMany).not.toHaveBeenCalled();
        });

        it("applies the configured reconciliation deadline", async () => {
            const timeoutError = new DOMException(
                "The operation was aborted due to timeout",
                "TimeoutError",
            );
            const timeoutSpy = jest
                .spyOn(AbortSignal, "timeout")
                .mockReturnValueOnce(AbortSignal.abort(timeoutError));

            try {
                await expect(
                    trackReconciliationService.reconcile(),
                ).rejects.toMatchObject({ name: "TimeoutError" });
                expect(AbortSignal.timeout).toHaveBeenCalledWith(60_000);
                expect(mockPrisma.trackMapping.findMany).not.toHaveBeenCalled();
            } finally {
                timeoutSpy.mockRestore();
            }
        });

        it("stops between mapping attempts when cancellation arrives", async () => {
            const controller = new AbortController();
            mockPrisma.trackMapping.findMany.mockResolvedValueOnce([
                {
                    id: "m-abort-1",
                    createdAt: new Date("2026-03-01T00:00:00.000Z"),
                    trackTidal: null,
                    trackYtMusic: null,
                },
                {
                    id: "m-abort-2",
                    createdAt: new Date("2026-03-01T00:00:01.000Z"),
                    trackTidal: null,
                    trackYtMusic: null,
                },
            ]);
            mockPrisma.track.findMany.mockResolvedValueOnce([
                {
                    id: "local-track",
                    title: "Different Song",
                    duration: 120,
                    filePath: "/music/different.flac",
                    album: {
                        title: "Different Album",
                        artist: { name: "Different Artist" },
                    },
                },
            ]);
            mockYieldToEventLoop.mockImplementationOnce(async () => {
                controller.abort(new Error("worker stopping"));
            });

            await expect(
                trackReconciliationService.reconcile(2, 2, {
                    signal: controller.signal,
                }),
            ).rejects.toThrow("worker stopping");
            expect(mockYieldToEventLoop).toHaveBeenCalledTimes(1);
        });

        it("does not update a mapping cancelled during its conflict lookup", async () => {
            const controller = new AbortController();
            mockPrisma.trackMapping.findMany.mockResolvedValueOnce([
                {
                    id: "m-db-abort",
                    createdAt: new Date("2026-03-01T00:00:00.000Z"),
                    trackTidalId: "tidal-db-abort",
                    trackYtMusicId: null,
                    trackTidal: {
                        title: "Song",
                        artist: "Artist",
                        album: "Album",
                        duration: 200,
                        isrc: null,
                    },
                    trackYtMusic: null,
                },
            ]);
            mockPrisma.track.findMany.mockResolvedValueOnce([
                {
                    id: "local-db-abort",
                    title: "Song",
                    duration: 200,
                    filePath: "/music/song.flac",
                    album: { title: "Album", artist: { name: "Artist" } },
                },
            ]);
            mockPrisma.trackMapping.findFirst.mockImplementationOnce(
                async () => {
                    controller.abort(new Error("worker stopping"));
                    return null;
                },
            );

            await expect(
                trackReconciliationService.reconcile(1, 1, {
                    signal: controller.signal,
                }),
            ).rejects.toThrow("worker stopping");
            expect(mockPrisma.trackMapping.update).not.toHaveBeenCalled();
        });

        it("prefers Tidal metadata over YT Music when both exist", async () => {
            mockPrisma.trackMapping.findMany.mockResolvedValue([
                {
                    id: "m5",
                    trackId: null,
                    trackTidal: {
                        title: "Tidal Title",
                        artist: "Tidal Artist",
                        album: "Album",
                        duration: 200,
                        isrc: null,
                    },
                    trackYtMusic: {
                        title: "YT Title",
                        artist: "Tidal Artist",
                        album: "Album",
                        duration: 200,
                    },
                },
            ]);
            mockPrisma.track.findMany.mockResolvedValue([
                {
                    id: "t5",
                    title: "Tidal Title",
                    duration: 200,
                    filePath: "/music/t.flac",
                    album: { title: "Album", artist: { name: "Tidal Artist" } },
                },
            ]);

            const result = await trackReconciliationService.reconcile();

            expect(result.linked).toBe(1);
            // Should match using Tidal metadata (preferred)
            expect(mockPrisma.trackMapping.update).toHaveBeenCalledWith({
                where: { id: "m5" },
                data: expect.objectContaining({
                    trackId: "t5",
                }),
            });
        });

        it("processes multiple mappings in one batch", async () => {
            mockPrisma.trackMapping.findMany.mockResolvedValue([
                {
                    id: "m6a",
                    createdAt: new Date("2026-03-01T00:00:00.000Z"),
                    trackId: null,
                    trackTidal: {
                        title: "Song A",
                        artist: "Artist A",
                        album: "Album A",
                        duration: 200,
                        isrc: null,
                    },
                    trackYtMusic: null,
                },
                {
                    id: "m6b",
                    createdAt: new Date("2026-03-01T00:00:01.000Z"),
                    trackId: null,
                    trackTidal: null,
                    trackYtMusic: {
                        title: "Song B",
                        artist: "Artist B",
                        album: "Album B",
                        duration: 180,
                    },
                },
            ]);
            mockPrisma.track.findMany.mockResolvedValue([
                {
                    id: "t6a",
                    title: "Song A",
                    duration: 200,
                    filePath: "/music/a.flac",
                    album: { title: "Album A", artist: { name: "Artist A" } },
                },
                {
                    id: "t6b",
                    title: "Song B",
                    duration: 180,
                    filePath: "/music/b.flac",
                    album: { title: "Album B", artist: { name: "Artist B" } },
                },
            ]);

            const result = await trackReconciliationService.reconcile();

            expect(result.processed).toBe(2);
            expect(result.linked).toBe(2);
            expect(mockPrisma.trackMapping.update).toHaveBeenCalledTimes(2);
        });

        it("yields between mapping attempts so health checks can run", async () => {
            mockPrisma.trackMapping.findMany.mockResolvedValue([
                {
                    id: "m-yield-1",
                    trackId: null,
                    trackTidal: null,
                    trackYtMusic: {
                        title: "Missing One",
                        artist: "Unknown Artist",
                        album: "Unknown Album",
                        duration: 180,
                    },
                },
                {
                    id: "m-yield-2",
                    trackId: null,
                    trackTidal: null,
                    trackYtMusic: {
                        title: "Missing Two",
                        artist: "Unknown Artist",
                        album: "Unknown Album",
                        duration: 181,
                    },
                },
            ]);
            mockPrisma.track.findMany.mockResolvedValue([
                {
                    id: "local-track",
                    title: "Different Song",
                    duration: 120,
                    filePath: "/music/different.flac",
                    album: {
                        title: "Different Album",
                        artist: { name: "Different Artist" },
                    },
                },
            ]);

            const result = await trackReconciliationService.reconcile();

            expect(result).toEqual({ processed: 2, linked: 0, skipped: 2 });
            expect(mockYieldToEventLoop).toHaveBeenCalledTimes(2);
        });

        it("keeps sweeping forward until the backlog is exhausted so newer rows are not starved", async () => {
            mockPrisma.trackMapping.findMany
                .mockResolvedValueOnce([
                    {
                        id: "m-old",
                        createdAt: new Date("2026-03-01T00:00:00.000Z"),
                        trackId: null,
                        trackTidalId: null,
                        trackYtMusicId: "yt-old",
                        trackTidal: null,
                        trackYtMusic: {
                            title: "Unmatchable Song",
                            artist: "Unknown Artist",
                            album: "Unknown Album",
                            duration: 123,
                        },
                    },
                ])
                .mockResolvedValueOnce([
                    {
                        id: "m-new",
                        createdAt: new Date("2026-03-02T00:00:00.000Z"),
                        trackId: null,
                        trackTidalId: null,
                        trackYtMusicId: "yt-new",
                        trackTidal: null,
                        trackYtMusic: {
                            title: "Hook-Napped",
                            artist: "John Williams",
                            album: "Hook (Original Motion Picture Soundtrack)",
                            duration: 236,
                        },
                    },
                ])
                .mockResolvedValueOnce([]);
            mockPrisma.track.findMany.mockResolvedValue([
                {
                    id: "t-hook",
                    title: "Hook-Napped",
                    duration: 235,
                    filePath: "/music/hook-napped.flac",
                    album: {
                        title: "Hook (Original Motion Picture Soundtrack)",
                        artist: { name: "John Williams" },
                    },
                },
            ]);

            const result = await trackReconciliationService.reconcile(1);

            expect(result).toEqual({ processed: 2, linked: 1, skipped: 1 });
            expect(mockPrisma.trackMapping.update).toHaveBeenCalledWith({
                where: { id: "m-new" },
                data: expect.objectContaining({
                    trackId: "t-hook",
                }),
            });
        });

        it("marks orphan mapping stale when linked mapping already exists for same tuple", async () => {
            mockPrisma.trackMapping.findMany
                .mockResolvedValueOnce([
                    {
                        id: "m-orphan",
                        createdAt: new Date("2026-03-01T00:00:00.000Z"),
                        trackId: null,
                        trackTidalId: "ct_1",
                        trackYtMusicId: null,
                        trackTidal: {
                            title: "Song",
                            artist: "Artist",
                            album: "Album",
                            duration: 200,
                            isrc: null,
                        },
                        trackYtMusic: null,
                    },
                ])
                .mockResolvedValueOnce([]);
            mockPrisma.track.findMany.mockResolvedValueOnce([
                {
                    id: "t1",
                    title: "Song",
                    duration: 200,
                    filePath: "/music/song.flac",
                    album: { title: "Album", artist: { name: "Artist" } },
                },
            ]);
            // A linked mapping already exists for (t1, ct_1)
            mockPrisma.trackMapping.findFirst.mockResolvedValueOnce({
                id: "m-linked",
                trackId: "t1",
                trackTidalId: "ct_1",
                trackYtMusicId: null,
                stale: false,
            });

            const result = await trackReconciliationService.reconcile();

            expect(result.linked).toBe(0);
            expect(result.skipped).toBe(1);
            // Should mark the orphan as stale, not try to update trackId
            expect(mockPrisma.trackMapping.update).toHaveBeenCalledWith({
                where: { id: "m-orphan" },
                data: { stale: true },
            });
        });

        it("is idempotent \u2014 re-running produces same results", async () => {
            // First run: finds unlinked mapping
            mockPrisma.trackMapping.findMany
                .mockResolvedValueOnce([
                    {
                        id: "m7",
                        createdAt: new Date("2026-03-01T00:00:00.000Z"),
                        trackId: null,
                        trackTidal: null,
                        trackYtMusic: {
                            title: "Stable",
                            artist: "Stable Artist",
                            album: "Stable Album",
                            duration: 200,
                        },
                    },
                ])
                .mockResolvedValueOnce([])
                .mockResolvedValueOnce([]);
            mockPrisma.track.findMany.mockResolvedValueOnce([
                {
                    id: "t7",
                    title: "Stable",
                    duration: 200,
                    filePath: "/music/stable.flac",
                    album: {
                        title: "Stable Album",
                        artist: { name: "Stable Artist" },
                    },
                },
            ]);

            await trackReconciliationService.reconcile();

            const result2 = await trackReconciliationService.reconcile();

            expect(result2).toEqual({ processed: 0, linked: 0, skipped: 0 });
        });
    });

    describe("reconcileOrphans", () => {
        it("creates mappings for orphaned TrackTidal rows", async () => {
            mockPrisma.trackTidal.findMany.mockResolvedValueOnce([
                { id: "tt-orphan-1" },
                { id: "tt-orphan-2" },
            ]);
            mockPrisma.trackYtMusic.findMany.mockResolvedValueOnce([]);

            const result = await trackReconciliationService.reconcileOrphans();

            expect(result.created).toBe(2);
            expect(mockPrisma.trackTidal.findMany).toHaveBeenCalledWith({
                where: { mappings: { none: { stale: false } } },
                select: { id: true },
                take: 50,
            });
        });

        it("creates mappings for orphaned TrackYtMusic rows", async () => {
            mockPrisma.trackTidal.findMany.mockResolvedValueOnce([]);
            mockPrisma.trackYtMusic.findMany.mockResolvedValueOnce([
                { id: "yt-orphan-1" },
            ]);

            const result = await trackReconciliationService.reconcileOrphans();

            expect(result.created).toBe(1);
            expect(mockPrisma.trackYtMusic.findMany).toHaveBeenCalledWith({
                where: { mappings: { none: { stale: false } } },
                select: { id: true },
                take: 50,
            });
        });

        it("creates mappings for both providers in a single pass", async () => {
            mockPrisma.trackTidal.findMany.mockResolvedValueOnce([
                { id: "tt-orphan-1" },
            ]);
            mockPrisma.trackYtMusic.findMany.mockResolvedValueOnce([
                { id: "yt-orphan-1" },
                { id: "yt-orphan-2" },
            ]);

            const result = await trackReconciliationService.reconcileOrphans();

            expect(result.created).toBe(3);
        });

        it("continues processing when individual createMapping fails", async () => {
            mockPrisma.trackTidal.findMany.mockResolvedValueOnce([
                { id: "tt-fail" },
                { id: "tt-ok" },
            ]);
            mockPrisma.trackYtMusic.findMany.mockResolvedValueOnce([
                { id: "yt-fail" },
            ]);
            // First tidal fails, second succeeds; yt fails
            mockPrisma.trackMapping.findMany
                .mockRejectedValueOnce(new Error("DB error")) // tt-fail: createMapping transaction
                .mockResolvedValueOnce([]) // tt-ok: createMapping transaction
                .mockRejectedValueOnce(new Error("DB error")); // yt-fail: createMapping transaction

            const result = await trackReconciliationService.reconcileOrphans();

            // Only tt-ok succeeded
            expect(result.created).toBe(1);
        });

        it("returns zero when no orphans exist", async () => {
            mockPrisma.trackTidal.findMany.mockResolvedValueOnce([]);
            mockPrisma.trackYtMusic.findMany.mockResolvedValueOnce([]);

            const result = await trackReconciliationService.reconcileOrphans();

            expect(result.created).toBe(0);
        });
    });

    describe("reconcileYoutubeToTidal", () => {
        it("stops the credential scan if a cursor repeats", async () => {
            const page = [{ userId: "a", tidalOAuthJson: "stored" }];
            mockPrisma.trackMapping.findMany.mockResolvedValueOnce([
                { id: "mapping" },
            ]);
            mockPrisma.userSettings.findMany
                .mockResolvedValueOnce(page)
                .mockResolvedValueOnce(page);

            const result =
                await trackReconciliationService.reconcileYoutubeToTidal();

            expect(result.skipped).toBe(1);
            expect(mockPrisma.userSettings.findMany).toHaveBeenCalledTimes(2);
            expect(tidalStreamingService.restoreOAuth).toHaveBeenCalledTimes(1);
            expect(tidalStreamingService.restoreOAuth).toHaveBeenCalledWith(
                "a",
                "stored",
            );
        });

        it("stops looking for TIDAL credentials after the reconciliation deadline", async () => {
            const controller = new AbortController();
            const timeout = jest
                .spyOn(AbortSignal, "timeout")
                .mockReturnValueOnce(controller.signal);
            mockPrisma.trackMapping.findMany.mockResolvedValueOnce([
                { id: "mapping" },
            ]);
            mockPrisma.userSettings.findMany.mockImplementationOnce(() => {
                controller.abort(new Error("deadline"));
                return [{ userId: "a", tidalOAuthJson: "stored" }];
            });
            try {
                await expect(
                    trackReconciliationService.reconcileYoutubeToTidal(),
                ).rejects.toThrow("deadline");
                expect(
                    tidalStreamingService.restoreOAuth,
                ).not.toHaveBeenCalled();
            } finally {
                timeout.mockRestore();
            }
        });

        it("finishes a bounded scan even if each page has a different unusable account", async () => {
            let calls = 0;
            mockPrisma.trackMapping.findMany.mockResolvedValueOnce([
                { id: "mapping" },
            ]);
            mockPrisma.userSettings.findMany.mockImplementation(async () => {
                calls++;
                if (calls > 1_000) throw new Error("exceeded the scan limit");
                return [{ userId: String(calls), tidalOAuthJson: "stored" }];
            });
            const result =
                await trackReconciliationService.reconcileYoutubeToTidal();
            expect(result.skipped).toBe(1);
            expect(calls).toBe(1_000);
            expect(mockLogger.warn).toHaveBeenCalledWith(
                "Reached the TIDAL credential scan limit",
            );
        });

        it("returns early when no YT-only mappings exist", async () => {
            mockPrisma.trackMapping.findMany.mockResolvedValueOnce([]);

            const result =
                await trackReconciliationService.reconcileYoutubeToTidal();

            expect(result).toEqual({ processed: 0, upgraded: 0, skipped: 0 });
            expect(tidalStreamingService.restoreOAuth).not.toHaveBeenCalled();
            expect(
                tidalStreamingService.findMatchesForAlbum,
            ).not.toHaveBeenCalled();
        });

        it("skips when no TIDAL-authenticated user is available", async () => {
            mockPrisma.trackMapping.findMany.mockResolvedValueOnce([
                {
                    id: "yt-only-1",
                    trackId: "local-track-1",
                    trackTidalId: null,
                    trackYtMusicId: "yt-row-1",
                    confidence: 0.8,
                    source: "gap-fill",
                    trackYtMusic: {
                        title: "Song",
                        artist: "Artist",
                        album: "Album",
                        duration: 200,
                    },
                },
            ]);
            mockPrisma.userSettings.findMany.mockResolvedValueOnce([]);

            const result =
                await trackReconciliationService.reconcileYoutubeToTidal();

            expect(result).toEqual({ processed: 1, upgraded: 0, skipped: 1 });
            expect(tidalStreamingService.restoreOAuth).not.toHaveBeenCalled();
            expect(
                tidalStreamingService.findMatchesForAlbum,
            ).not.toHaveBeenCalled();
        });

        it.each([
            ["shared-tidal-account", 1],
            [null, 0],
        ])(
            "matches only through the shared account when its session is %s",
            async (session, searches) => {
                mockPrisma.systemSettings.findUnique.mockResolvedValue({
                    tidalEnabled: true,
                    tidalStreamingUseInstanceAccount: true,
                });
                mockOpenSharedSession.mockResolvedValueOnce(session);
                mockPrisma.trackMapping.findMany.mockResolvedValueOnce([
                    {
                        id: "yt-only",
                        trackYtMusicId: "yt-row",
                        trackYtMusic: { title: "Song", artist: "Artist" },
                    },
                ]);
                const findMatches =
                    tidalStreamingService.findMatchesForAlbum as jest.Mock;
                if (session) findMatches.mockResolvedValueOnce([null]);
                await trackReconciliationService.reconcileYoutubeToTidal();
                expect(findMatches).toHaveBeenCalledTimes(searches);
                if (session)
                    expect(findMatches).toHaveBeenCalledWith(
                        session,
                        expect.any(Array),
                    );
                expect(mockPrisma.userSettings.findMany).not.toHaveBeenCalled();
            },
        );

        it.each([
            ["the new name fits only the YouTube song", "Dex Orlo", "Dex Orlo"],
            ["the stored name is another artist", "Unknown", "The Harbors"],
        ])("does not join a TIDAL song when %s", async (_, found, stored) => {
            mockPrisma.trackMapping.findMany.mockResolvedValueOnce([
                {
                    id: "yt-only-guest",
                    trackId: "local-guest",
                    trackYtMusicId: "yt-guest",
                    confidence: 0.85,
                    track: {
                        title: "Glass Tide",
                        duration: 200,
                        isrc: null,
                        album: { artist: { name: "Mira Holt" } },
                    },
                    trackYtMusic: {
                        title: "Glass Tide",
                        artist: "Mira Holt & Dex Orlo",
                        album: "Shorelines",
                        duration: 200,
                    },
                },
            ]);
            mockPrisma.userSettings.findMany.mockResolvedValueOnce([
                { userId: "tidal-user-1", tidalOAuthJson: "{}" },
            ]);
            (
                tidalStreamingService.restoreOAuth as jest.Mock
            ).mockResolvedValueOnce(true);
            (
                tidalStreamingService.findMatchesForAlbum as jest.Mock
            ).mockResolvedValueOnce([
                {
                    id: 77,
                    title: "Glass Tide",
                    artist: found,
                    duration: 200,
                },
            ]);
            const upsert = jest
                .spyOn(trackMappingService, "upsertTrackTidal")
                .mockResolvedValue({ id: "tidal-77", artist: stored } as never);

            await expect(
                trackReconciliationService.reconcileYoutubeToTidal(),
            ).resolves.toEqual({ processed: 1, upgraded: 0, skipped: 1 });
            expect(mockPrisma.trackMapping.update).not.toHaveBeenCalled();
            upsert.mockRestore();
        });

        it("upgrades YT-only mapping when TIDAL match is found", async () => {
            mockPrisma.trackMapping.findMany.mockResolvedValueOnce([
                {
                    id: "yt-only-2",
                    trackId: "local-track-2",
                    trackTidalId: null,
                    trackYtMusicId: "yt-row-2",
                    confidence: 0.82,
                    source: "import-match",
                    trackYtMusic: {
                        title: "Cast of Frozen",
                        artist: "Some Artist",
                        album: "Frozen",
                        duration: 193,
                    },
                },
            ]);
            mockPrisma.userSettings.findMany.mockResolvedValueOnce([
                {
                    userId: "tidal-user-1",
                    tidalOAuthJson:
                        '{"access_token":"access","refresh_token":"refresh","user_id":"1","country_code":"US"}',
                },
            ]);
            (
                tidalStreamingService.restoreOAuth as jest.Mock
            ).mockResolvedValueOnce(true);
            (
                tidalStreamingService.findMatchesForAlbum as jest.Mock
            ).mockResolvedValueOnce([
                {
                    id: 123456,
                    title: "Cast of Frozen",
                    artist: "Some Artist",
                    duration: 193,
                    isrc: "USAA10000001",
                },
            ]);
            mockPrisma.trackMapping.findFirst.mockResolvedValueOnce(null);
            mockPrisma.trackMapping.update.mockResolvedValueOnce({
                id: "yt-only-2",
            });
            const upsertSpy = jest
                .spyOn(trackMappingService, "upsertTrackTidal")
                .mockResolvedValueOnce({ id: "tidal-row-2" } as any);

            const result =
                await trackReconciliationService.reconcileYoutubeToTidal();

            expect(tidalStreamingService.restoreOAuth).toHaveBeenCalledWith(
                "tidal-user-1",
                expect.any(String),
            );
            expect(
                tidalStreamingService.findMatchesForAlbum,
            ).toHaveBeenCalledWith("tidal-user-1", [
                {
                    artist: "Some Artist",
                    title: "Cast of Frozen",
                    albumTitle: "Frozen",
                    duration: 193,
                    isrc: undefined,
                },
            ]);
            expect(upsertSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    tidalId: 123456,
                    title: "Cast of Frozen",
                    artist: "Some Artist",
                    album: "Frozen",
                    duration: 193,
                    isrc: "USAA10000001",
                }),
            );
            expect(mockPrisma.trackMapping.update).toHaveBeenCalledWith({
                where: { id: "yt-only-2" },
                data: expect.objectContaining({
                    trackTidalId: "tidal-row-2",
                }),
            });
            expect(result).toEqual({ processed: 1, upgraded: 1, skipped: 0 });

            upsertSpy.mockRestore();
        });

        it("falls back to next TIDAL user when first restore fails", async () => {
            mockPrisma.trackMapping.findMany.mockResolvedValueOnce([
                {
                    id: "yt-only-fallback-1",
                    trackId: "local-track-fallback-1",
                    trackTidalId: null,
                    trackYtMusicId: "yt-row-fallback-1",
                    confidence: 0.8,
                    source: "gap-fill",
                    trackYtMusic: {
                        title: "Fallback Song",
                        artist: "Fallback Artist",
                        album: "Fallback Album",
                        duration: 210,
                    },
                },
            ]);
            mockPrisma.userSettings.findMany.mockResolvedValueOnce([
                {
                    userId: "tidal-user-bad",
                    tidalOAuthJson:
                        '{"access_token":"bad","refresh_token":"bad","user_id":"9","country_code":"US"}',
                },
                {
                    userId: "tidal-user-good",
                    tidalOAuthJson:
                        '{"access_token":"good","refresh_token":"good","user_id":"10","country_code":"US"}',
                },
            ]);
            (tidalStreamingService.restoreOAuth as jest.Mock)
                .mockResolvedValueOnce(false)
                .mockResolvedValueOnce(true);
            (
                tidalStreamingService.findMatchesForAlbum as jest.Mock
            ).mockResolvedValueOnce([
                {
                    id: 654321,
                    title: "Fallback Song",
                    artist: "Fallback Artist",
                    duration: 210,
                    isrc: "USAA10000002",
                },
            ]);
            mockPrisma.trackMapping.findFirst.mockResolvedValueOnce(null);
            mockPrisma.trackMapping.update.mockResolvedValueOnce({
                id: "yt-only-fallback-1",
            });
            const upsertSpy = jest
                .spyOn(trackMappingService, "upsertTrackTidal")
                .mockResolvedValueOnce({ id: "tidal-row-fallback-1" } as any);

            const result =
                await trackReconciliationService.reconcileYoutubeToTidal();

            expect(tidalStreamingService.restoreOAuth).toHaveBeenNthCalledWith(
                1,
                "tidal-user-bad",
                expect.any(String),
            );
            expect(tidalStreamingService.restoreOAuth).toHaveBeenNthCalledWith(
                2,
                "tidal-user-good",
                expect.any(String),
            );
            expect(
                tidalStreamingService.findMatchesForAlbum,
            ).toHaveBeenCalledWith("tidal-user-good", [
                {
                    artist: "Fallback Artist",
                    title: "Fallback Song",
                    albumTitle: "Fallback Album",
                    duration: 210,
                    isrc: undefined,
                },
            ]);
            expect(result).toEqual({ processed: 1, upgraded: 1, skipped: 0 });

            upsertSpy.mockRestore();
        });

        it("skips upgrade when a conflicting mapping already exists", async () => {
            mockPrisma.trackMapping.findMany.mockResolvedValueOnce([
                {
                    id: "yt-only-conflict-1",
                    trackId: "local-track-conflict-1",
                    trackTidalId: null,
                    trackYtMusicId: "yt-row-conflict-1",
                    confidence: 0.8,
                    source: "gap-fill",
                    trackYtMusic: {
                        title: "Conflict Song",
                        artist: "Conflict Artist",
                        album: "Conflict Album",
                        duration: 205,
                    },
                },
            ]);
            mockPrisma.userSettings.findMany.mockResolvedValueOnce([
                {
                    userId: "tidal-user-1",
                    tidalOAuthJson:
                        '{"access_token":"access","refresh_token":"refresh","user_id":"1","country_code":"US"}',
                },
            ]);
            (
                tidalStreamingService.restoreOAuth as jest.Mock
            ).mockResolvedValueOnce(true);
            (
                tidalStreamingService.findMatchesForAlbum as jest.Mock
            ).mockResolvedValueOnce([
                {
                    id: 222333,
                    title: "Conflict Song",
                    artist: "Conflict Artist",
                    duration: 205,
                    isrc: "USAA10000003",
                },
            ]);
            const upsertSpy = jest
                .spyOn(trackMappingService, "upsertTrackTidal")
                .mockResolvedValueOnce({ id: "tidal-row-conflict-1" } as any);
            mockPrisma.trackMapping.findFirst.mockResolvedValueOnce({
                id: "existing-conflict",
            });

            const result =
                await trackReconciliationService.reconcileYoutubeToTidal();

            expect(mockPrisma.trackMapping.update).not.toHaveBeenCalled();
            expect(result).toEqual({ processed: 1, upgraded: 0, skipped: 1 });

            upsertSpy.mockRestore();
        });

        it("scans beyond the first user-settings page when restoring TIDAL auth", async () => {
            mockPrisma.trackMapping.findMany.mockResolvedValueOnce([
                {
                    id: "yt-only-paged-1",
                    trackId: "local-track-paged-1",
                    trackTidalId: null,
                    trackYtMusicId: "yt-row-paged-1",
                    confidence: 0.8,
                    source: "gap-fill",
                    trackYtMusic: {
                        title: "Paged Song",
                        artist: "Paged Artist",
                        album: "Paged Album",
                        duration: 205,
                    },
                },
            ]);
            mockPrisma.userSettings.findMany
                .mockResolvedValueOnce([
                    {
                        userId: "tidal-user-1",
                        tidalOAuthJson:
                            '{"access_token":"bad","refresh_token":"bad","user_id":"1","country_code":"US"}',
                    },
                ])
                .mockResolvedValueOnce([
                    {
                        userId: "tidal-user-2",
                        tidalOAuthJson:
                            '{"access_token":"good","refresh_token":"good","user_id":"2","country_code":"US"}',
                    },
                ]);
            (tidalStreamingService.restoreOAuth as jest.Mock)
                .mockResolvedValueOnce(false)
                .mockResolvedValueOnce(true);
            (
                tidalStreamingService.findMatchesForAlbum as jest.Mock
            ).mockResolvedValueOnce([
                {
                    id: 333444,
                    title: "Paged Song",
                    artist: "Paged Artist",
                    duration: 205,
                    isrc: "USAA10000004",
                },
            ]);
            mockPrisma.trackMapping.findFirst.mockResolvedValueOnce(null);
            mockPrisma.trackMapping.update.mockResolvedValueOnce({
                id: "yt-only-paged-1",
            });
            const upsertSpy = jest
                .spyOn(trackMappingService, "upsertTrackTidal")
                .mockResolvedValueOnce({ id: "tidal-row-paged-1" } as any);

            const result =
                await trackReconciliationService.reconcileYoutubeToTidal();

            expect(mockPrisma.userSettings.findMany).toHaveBeenNthCalledWith(
                1,
                expect.objectContaining({
                    take: 100,
                    orderBy: { userId: "asc" },
                }),
            );
            expect(mockPrisma.userSettings.findMany).toHaveBeenNthCalledWith(
                2,
                expect.objectContaining({
                    take: 100,
                    cursor: { userId: "tidal-user-1" },
                    skip: 1,
                }),
            );
            expect(result).toEqual({ processed: 1, upgraded: 1, skipped: 0 });

            upsertSpy.mockRestore();
        });
    });
});
