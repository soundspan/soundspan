jest.mock("../src/services/musicScanner", () => ({
    MusicScannerService: jest.fn(() => ({
        scanLibrary: async () => ({
            tracksAdded: 0,
            tracksUpdated: 0,
            tracksRemoved: 0,
            errors: [],
            duration: 1,
        }),
    })),
}));
jest.mock("../src/services/discoverWeekly", () => ({
    discoverWeeklyService: { checkStuckBatches: async () => 0 },
}));
jest.mock("../src/services/coalescedLibraryScan", () => ({
    requestCoalescedLibraryScan: jest.fn(),
}));
jest.mock("../src/services/lidarr/lidarrHttpClient", () => ({
    lidarrErrorLogFields: jest.fn(),
}));
jest.mock("../src/services/lidarr", () => ({
    cleanStuckDownloads: jest.fn(async () => ({
        removed: 1,
        items: ["Artist - Album"],
    })),
    getRecentCompletedDownloads: jest.fn(async () => []),
    lidarrService: {
        blocklistAndRemove: jest.fn(),
        getArtistAlbums: jest.fn(),
        isAlbumAvailableInSnapshot: jest.fn(),
        isDownloadActiveInSnapshot: jest.fn(() => ({ active: false })),
    },
}));
jest.mock("../src/services/download/downloadJobNotificationSubscriber", () => ({
    registerDownloadJobNotificationSubscriber: jest.fn(),
}));
jest.mock("../src/utils/playlistLogger", () => ({ sessionLog: jest.fn() }));
jest.mock("../src/services/lastfm", () => ({
    lastFmService: { getArtistCorrection: jest.fn() },
}));
jest.mock("../src/utils/systemSettings", () => ({
    getSystemSettings: async () => ({
        musicPath: "/music",
        lidarrUrl: "http://lidarr.invalid",
        lidarrApiKey: "fixture",
    }),
}));
jest.mock("../src/services/notificationService", () => ({
    buildRequestNotificationMetadata: () => ({}),
    notificationService: { notifyRequestApproved: jest.fn() },
}));
jest.mock("../src/metrics", () => ({ recordMusicRequestAction: jest.fn() }));
jest.mock("../src/workers/queues", () => ({
    scanQueue: { add: jest.fn(), getJob: jest.fn() },
    artistExpansionQueue: { add: jest.fn(), getJob: jest.fn() },
    albumDownloadQueue: { add: jest.fn(), getJob: jest.fn() },
}));
jest.mock("../src/services/albumDownloadQueueService", () => ({
    ...jest.requireActual("../src/services/albumDownloadQueueService"),
    enqueueAlbumDownloadInBackground: jest.fn(),
}));
jest.mock("../src/services/musicbrainz", () => ({
    musicBrainzService: {
        getArtist: async () => ({ name: "Artist" }),
        getReleaseGroupsWithCredits: async () => [
            {
                id: "child-target",
                title: "Album",
                "primary-type": "Album",
                "secondary-types": [],
                "artist-credit": [{ artist: { id: "artist-target" } }],
            },
        ],
    },
}));

import {
    processScan,
    type ScanJobData,
} from "../src/workers/processors/scanProcessor";
import { retryFailedDownload } from "../src/services/download/notificationRetry";
import {
    createRetryJob,
    updateSoulseekRetry,
} from "../src/services/download/retryJob";
import { queueCleaner } from "../src/jobs/queueCleaner";
import { Prisma } from "@prisma/client";
import { simpleDownloadManager } from "../src/services/simpleDownloadManager";
import {
    cleanStuckDownloads,
    lidarrService,
    type ReconciliationSnapshot,
} from "../src/services/lidarr";
import { setTimeout as delay } from "node:timers/promises";
import type { Job } from "bull";
import { processArtistDownloadExpansion } from "../src/workers/processors/artistDownloadExpansionProcessor";
import { albumDownloadQueue } from "../src/workers/queues";
import { dispatchAlbumDownload } from "../src/services/downloadDispatcher";
import * as policy from "../src/services/downloadSourcePolicy";
import * as soulseek from "../src/services/soulseekLibraryDownload";
import { dismissibleDownloadWhere } from "../src/services/download/notificationDismiss";
import {
    enqueueAlbumDownloadInBackground,
    recoverUnqueuedAlbumDownloads,
} from "../src/services/albumDownloadQueueService";

import {
    cancelDownload,
    finishManualDownload,
} from "../src/services/download/cancellation";
import { approveRequest } from "../src/services/musicRequestService";
import type { Client } from "pg";
import { prisma } from "../src/utils/db";
import {
    completeActiveDownloads,
    patchDownloadJobMetadata,
    markDownloadAttemptStarted,
} from "../src/services/downloadJobStatus";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

const integrationUrl = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres =
    integrationUrl && databaseName ? describe : describe.skip;
const userId = "download-owner";

type JobFields = Partial<
    Omit<Prisma.DownloadJobUncheckedCreateInput, "id" | "userId">
>;

function seedDownload(
    id: string,
    { status = "pending", type = "album", ...fields }: JobFields = {},
) {
    return prisma.downloadJob.create({
        data: {
            status,
            type,
            targetMbid: id + "-target",
            subject: id,
            metadata: {
                queuedVia:
                    type === "album"
                        ? "album-download-queue"
                        : "artist-download-expansion",
            },
            ...fields,
            id,
            userId,
        },
    });
}

function seedProviderJob(source: string, fields: JobFields = {}) {
    const startedAt = new Date(Date.now() - 20 * 60_000);
    return seedDownload(source, {
        targetMbid: source + "-mbid",
        subject: "Artist - Album",
        status: "processing",
        startedAt,
        createdAt: startedAt,
        metadata: {
            queuedVia: "album-download-queue",
            currentSource: source,
            artistName: "Artist",
            albumTitle: "Album",
            ...(source === "youtube" ? { youtubeAlbumJobId: "sidecar" } : {}),
            ...(source === "lidarr" ? { queueSyncMissingCount: 2 } : {}),
        },
        ...fields,
    });
}

function snapshot(): ReconciliationSnapshot {
    return {
        queue: new Map(),
        albumsByMbid: new Map(),
        albumsByTitle: new Map(),
        fetchedAt: new Date(),
    };
}

async function stored(id: string) {
    return prisma.downloadJob.findUniqueOrThrow({ where: { id } });
}

function testRetryHistory() {
    it("dismisses a failed row in the same transaction as its accepted replacement", async () => {
        const original = await seedDownload("history", { status: "failed" });
        const result = await retryFailedDownload(original.id, userId);
        if ("kind" in result)
            throw new Error("The owned job must be retryable");
        expect(result.success).toBe(true);
        expect((await stored(original.id)).cleared).toBe(true);
        expect(await stored(result.newJobId)).toMatchObject({
            status: "pending",
            userId,
            targetMbid: original.targetMbid,
        });
        expect(enqueueAlbumDownloadInBackground).toHaveBeenCalledWith(
            expect.objectContaining({ jobId: result.newJobId }),
        );
    });

    it("leaves history visible if an active album already occupies the target", async () => {
        const original = await seedDownload("duplicate-retry", {
            status: "exhausted",
        });
        await prisma.downloadJob.create({
            data: {
                userId,
                subject: original.subject,
                type: original.type,
                targetMbid: original.targetMbid,
                status: "processing",
            },
        });
        await expect(
            retryFailedDownload(original.id, userId),
        ).rejects.toMatchObject({ code: "P2002" });
        expect(await stored(original.id)).toEqual(original);
        expect(enqueueAlbumDownloadInBackground).not.toHaveBeenCalled();
    });

    it("rolls back a replacement if the history row ceased to be retryable", async () => {
        const original = await seedDownload("lost-retry", {
            status: "completed",
        });
        await expect(
            createRetryJob(
                {
                    userId,
                    subject: original.subject,
                    type: original.type,
                    targetMbid: original.targetMbid,
                    status: "processing",
                },
                original.id,
            ),
        ).rejects.toMatchObject({ code: "P2025" });
        expect(await stored(original.id)).toEqual(original);
        expect(
            await prisma.downloadJob.count({
                where: { targetMbid: original.targetMbid },
            }),
        ).toBe(1);
    });
}

function testInlineTimeout() {
    it.each(["spotify_import", "pending-track-retry"])(
        "keeps a live %s retry through a slow search and peer attempts",
        async (downloadType) => {
            const startedAt = new Date(Date.now() - 6 * 60_000);
            const live = await seedProviderJob("soulseek", {
                startedAt,
                createdAt: startedAt,
                metadata: {
                    currentSource: "soulseek",
                    downloadType,
                    retryAttempt: true,
                },
            });
            expect(
                await simpleDownloadManager.markStaleJobsAsFailed(snapshot()),
            ).toBe(0);
            expect(await stored(live.id)).toEqual(live);
            expect(
                await updateSoulseekRetry(live.id, {
                    status: "completed",
                    completedAt: new Date(),
                }),
            ).toBe(true);
        },
    );
}
function testInlineOwnership() {
    it("rejects an old inline write after a queued worker selects the same provider", async () => {
        const job = await seedProviderJob("soulseek");
        expect(
            await updateSoulseekRetry(job.id, {
                status: "failed",
                error: "Download failed",
            }),
        ).toBe(false);
        expect(await stored(job.id)).toEqual(job);
    });
    it("guards an inline success on the active provider at write time", async () => {
        const job = await seedProviderJob("soulseek", {
            metadata: {
                currentSource: "soulseek",
                downloadType: "pending-track-retry",
            },
        });
        const completedAt = new Date();
        expect(
            await updateSoulseekRetry(job.id, {
                status: "completed",
                completedAt,
            }),
        ).toBe(true);
        expect(await updateSoulseekRetry(job.id, { status: "failed" })).toBe(
            false,
        );
        expect(await stored(job.id)).toMatchObject({
            status: "completed",
            completedAt,
        });
    });
}
function testAbandonedRetry() {
    it.each(["spotify_import", "pending-track-retry"])(
        "expires an abandoned inline %s without handing it to Lidarr",
        async (downloadType) => {
            const original = await seedProviderJob("soulseek", {
                metadata: {
                    currentSource: "soulseek",
                    downloadType,
                    retryAttempt: true,
                    artistMbid: "artist",
                },
            });
            expect(
                await simpleDownloadManager.markStaleJobsAsFailed(snapshot()),
            ).toBe(1);
            expect(await stored(original.id)).toMatchObject({
                status: "failed",
                error: "Download timed out",
                completedAt: expect.any(Date),
            });
            expect(lidarrService.getArtistAlbums).not.toHaveBeenCalled();
            expect(lidarrService.blocklistAndRemove).not.toHaveBeenCalled();
        },
    );

    it("keeps a queued Spotify fallback under worker ownership on Soulseek", async () => {
        const fallback = await seedProviderJob("soulseek", {
            metadata: {
                currentSource: "soulseek",
                downloadType: "spotify_import",
                retryAttempt: true,
                queuedVia: "album-download-queue",
            },
        });
        expect(
            await simpleDownloadManager.markStaleJobsAsFailed(snapshot()),
        ).toBe(0);
        expect(await stored(fallback.id)).toEqual(fallback);
    });
}

function testProviderReconciliation() {
    it.each(["youtube", "tidal", "soulseek"])(
        "keeps %s outside Lidarr import and timeout decisions",
        async (source) => {
            const sidecar = await seedProviderJob(source);
            const state = snapshot();
            jest.mocked(
                lidarrService.isAlbumAvailableInSnapshot,
            ).mockReturnValue(true);
            expect(
                await simpleDownloadManager.markStaleJobsAsFailed(state),
            ).toBe(0);
            expect(
                await simpleDownloadManager.reconcileWithLidarr(state),
            ).toMatchObject({ reconciled: 0 });
            expect(await completeActiveDownloads([sidecar.id])).toEqual([]);
            expect(await stored(sidecar.id)).toEqual(sidecar);
            expect(lidarrService.blocklistAndRemove).not.toHaveBeenCalled();
        },
    );

    it("does not claim a provider job by MBID on an unrelated grab or failure", async () => {
        const original = await seedProviderJob("youtube");
        const grab = await simpleDownloadManager.onDownloadGrabbed(
            "lidarr-1",
            original.targetMbid,
            "Album",
            "Artist",
            11,
        );
        expect(grab.matched).toBe(false);
        expect(await stored(original.id)).toEqual(original);
        expect(
            await simpleDownloadManager.onImportFailed(
                "lidarr-1",
                "failed",
                original.targetMbid,
            ),
        ).toMatchObject({ retried: false });
        expect(await stored(original.id)).toEqual(original);
        expect(lidarrService.blocklistAndRemove).not.toHaveBeenCalled();
    });

    it("leaves a namesake transfer active when Lidarr completes", async () => {
        const sidecar = await seedProviderJob("youtube");
        const tracked = await seedProviderJob("lidarr", {
            lidarrRef: "lidarr-1",
        });
        const result = await simpleDownloadManager.onDownloadComplete(
            "lidarr-1",
            tracked.targetMbid,
            "Artist",
            "Album",
        );
        expect(result.jobId).toBe(tracked.id);
        expect((await stored(tracked.id)).status).toBe("completed");
        expect(await stored(sidecar.id)).toEqual(sidecar);
    });
}

function testFollowUpScan() {
    it.each(["youtube", "tidal", "soulseek"])(
        "keeps a namesake %s job active after a Lidarr scan",
        async (source) => {
            const running = await seedProviderJob(source);
            jest.spyOn(prisma.album, "findFirst").mockResolvedValueOnce({
                id: "local",
                title: "Album",
                artist: { name: "Artist", enrichmentStatus: "completed" },
            } as never);

            await processScan({
                id: "scan",
                progress: async () => undefined,
                data: {
                    userId,
                    source: "lidarr-webhook",
                    albumMbid: "other",
                    downloadId: "lidarr",
                },
            } as unknown as Job<ScanJobData>);
            expect(await stored(running.id)).toEqual(running);
        },
    );
}

function testCleanerRace() {
    it.each(["youtube", "cancelled"])(
        "protects %s against a stale retry metadata write",
        async (kind) => {
            const cached = await seedProviderJob("lidarr", {
                lidarrRef: "old",
            });
            const latest = await prisma.downloadJob.update({
                where: { id: cached.id },
                data:
                    kind === "youtube"
                        ? {
                              metadata: {
                                  currentSource: "youtube",
                                  youtubeAlbumJobId: "live",
                              },
                          }
                        : {
                              status: "cancelled",
                              metadata: { cancelled: true },
                          },
            });
            const read = jest
                .spyOn(prisma.downloadJob, "findMany")
                .mockResolvedValueOnce([])
                .mockResolvedValueOnce([cached]);
            jest.spyOn(
                simpleDownloadManager,
                "markStaleJobsAsFailed",
            ).mockResolvedValueOnce(0);
            jest.spyOn(
                simpleDownloadManager,
                "syncWithLidarrQueue",
            ).mockResolvedValueOnce({ cancelled: 0, errors: [] });
            jest.spyOn(
                simpleDownloadManager,
                "reconcileWithLidarr",
            ).mockResolvedValueOnce({ reconciled: 0, errors: [] });
            try {
                await queueCleaner.start();
                expect(cleanStuckDownloads).toHaveBeenCalledTimes(1);
                expect(read).toHaveBeenCalledTimes(2);
                expect(await stored(latest.id)).toEqual(latest);
            } finally {
                queueCleaner.stop();
            }
        },
    );
}

function testProtectedMatching() {
    it.each(["grab", "completion"])(
        "stops a %s on an exact provider match before a weaker album match",
        async (kind) => {
            const provider = await seedProviderJob("youtube");
            const other = await seedDownload("Artist - Album (Live)");
            if (kind === "grab") {
                const result = await simpleDownloadManager.onDownloadGrabbed(
                    "external",
                    provider.targetMbid,
                    "Album",
                    "Artist",
                    99,
                );
                expect(result.matched).toBe(false);
            } else {
                const result = await simpleDownloadManager.onDownloadComplete(
                    "external",
                    provider.targetMbid,
                    "Artist",
                    "Album",
                );
                expect(result.jobId).toBeUndefined();
            }
            expect(await stored(other.id)).toEqual(other);
            expect(await stored(provider.id)).toEqual(provider);
        },
    );

    it.each(["failure", "timeout"])(
        "keeps a pending Soulseek transfer outside Lidarr %s",
        async (kind) => {
            const row = await seedProviderJob("soulseek", {
                status: "pending",
                startedAt: null,
                metadata: { currentSource: "soulseek" },
            });
            if (kind === "failure") {
                await simpleDownloadManager.onImportFailed(
                    "external",
                    "late",
                    row.targetMbid,
                );
                expect(lidarrService.blocklistAndRemove).not.toHaveBeenCalled();
            } else {
                expect(
                    await simpleDownloadManager.markStaleJobsAsFailed(
                        snapshot(),
                    ),
                ).toBe(0);
            }
            expect(await stored(row.id)).toEqual(row);
        },
    );
}

async function replayedTransfer(
    transfer: "imported" | "replacement" = "imported",
) {
    const job = await seedProviderJob("lidarr", {
        lidarrRef: transfer === "replacement" ? "old" : null,
    });
    if (transfer === "replacement") {
        const state = snapshot();
        state.queue.set("replacement", {
            id: 2,
            downloadId: "replacement",
            title: "Artist - Album",
            status: "downloading",
        });
        await simpleDownloadManager.syncWithLidarrQueue(state);
        expect((await stored(job.id)).lidarrRef).toBe("replacement");
    }
    const complete = () =>
        simpleDownloadManager.onDownloadComplete(
            transfer,
            job.targetMbid,
            "Artist",
            "Album",
        );
    expect((await complete()).jobId).toBe(job.id);
    const next = await seedDownload("new-job", { targetMbid: job.targetMbid });
    expect((await complete()).jobId).toBe(job.id);
    return { job, transfer, next };
}

function testLateDelivery() {
    it("leaves a second job alone when replaying a replacement completion", async () => {
        const { next } = await replayedTransfer("replacement");
        expect(await stored(next.id)).toEqual(next);
    });

    it("keeps a new job pending through the original import scan", async () => {
        const { job, next } = await replayedTransfer();
        expect(await stored(next.id)).toEqual(next);
        await processScan({
            id: "scan",
            progress: async () => undefined,
            data: {
                userId,
                source: "lidarr-webhook",
                albumMbid: job.targetMbid,
                downloadId: job.id,
            },
        } as unknown as Job<ScanJobData>);
        expect(await stored(next.id)).toEqual(next);
    });

    it("does not attach an old grab to a new job after inferred completion", async () => {
        const { job, next, transfer } = await replayedTransfer();
        const result = await simpleDownloadManager.onDownloadGrabbed(
            transfer,
            job.targetMbid,
            "Album",
            "Artist",
            42,
        );
        expect(result.jobId).toBe(job.id);
        expect(await stored(next.id)).toEqual(next);
    });

    it("does not blocklist an already imported transfer after a late failure", async () => {
        const { job, transfer } = await replayedTransfer();
        await simpleDownloadManager.onImportFailed(transfer, "late");
        expect(lidarrService.blocklistAndRemove).not.toHaveBeenCalled();
        expect((await stored(job.id)).status).toBe("completed");
    });
}

function testFallbackAdmission() {
    it.each([true, false])(
        "commits the stale status only with its replacement (already pending %s)",
        async (occupied) => {
            const job = await seedProviderJob("lidarr", {
                lidarrRef: "old",
                artistMbid: "artist",
            });
            if (occupied) await seedDownload("replacement");
            jest.mocked(lidarrService.getArtistAlbums).mockResolvedValueOnce([
                {
                    id: 7,
                    title: "Another",
                    foreignAlbumId: "replacement-target",
                } as never,
            ]);
            const start = jest
                .spyOn(simpleDownloadManager, "startDownload")
                .mockResolvedValueOnce({ success: true });

            const changed =
                await simpleDownloadManager.markStaleJobsAsFailed(snapshot());
            expect(await stored(job.id)).toMatchObject(
                occupied
                    ? {
                          status: "failed",
                          error: expect.stringContaining(
                              "All releases and albums exhausted",
                          ),
                      }
                    : {
                          status: "exhausted",
                          error: expect.stringContaining("trying: Another"),
                      },
            );
            expect(changed).toBe(1);
            expect(start).toHaveBeenCalledTimes(occupied ? 0 : 1);
            expect(await prisma.downloadJob.count()).toBe(2);
            if (occupied)
                expect((await stored("replacement")).status).toBe("pending");
        },
    );
}

function testInFlightRace() {
    it.each([true, false])(
        "keeps a successful import during the search for a fallback (candidate found %s)",
        async (hasCandidate) => {
            const row = await seedProviderJob("lidarr", {
                lidarrRef: "old",
                artistMbid: "artist",
            });
            jest.mocked(lidarrService.getArtistAlbums).mockImplementationOnce(
                async () => {
                    await simpleDownloadManager.onDownloadComplete(
                        "old",
                        row.targetMbid,
                    );
                    return hasCandidate
                        ? [
                              {
                                  id: 7,
                                  title: "Another",
                                  foreignAlbumId: "another-mbid",
                              } as never,
                          ]
                        : [];
                },
            );
            const started = jest
                .spyOn(simpleDownloadManager, "startDownload")
                .mockResolvedValueOnce({ success: true });

            const result =
                await simpleDownloadManager.markStaleJobsAsFailed(snapshot());
            expect(lidarrService.getArtistAlbums).toHaveBeenCalledWith(
                "artist",
            );
            expect((await stored(row.id)).status).toBe("completed");
            expect(started).not.toHaveBeenCalled();
            expect(await prisma.downloadJob.count()).toBe(1);
            expect(result).toBe(0);
        },
    );
}

function testStaleTransitions() {
    it.each(["processing", "pending"])(
        "rechecks %s ownership after loading a stale row",
        async (status) => {
            const old = await seedDownload("stale", {
                status,
                createdAt: new Date(0),
                metadata: {},
            });
            const saved = await prisma.downloadJob.update({
                where: { id: old.id },
                data: { metadata: { currentSource: "soulseek" } },
            });
            jest.spyOn(prisma.downloadJob, "findMany").mockResolvedValueOnce([
                old,
            ]);

            const changed =
                await simpleDownloadManager.markStaleJobsAsFailed(snapshot());
            expect(await stored(old.id)).toEqual(saved);
            expect(changed).toBe(0);
        },
    );

    it("ignores a timeout after a tracked transfer is replaced", async () => {
        const old = await seedProviderJob("lidarr", {
            lidarrRef: "old",
            lidarrAlbumId: 13,
        });
        const saved = await prisma.downloadJob.update({
            where: { id: old.id },
            data: { lidarrRef: "new" },
        });
        jest.spyOn(prisma.downloadJob, "findMany").mockResolvedValueOnce([old]);

        await simpleDownloadManager.markStaleJobsAsFailed(snapshot());
        expect(lidarrService.blocklistAndRemove).not.toHaveBeenCalled();
        expect(await stored(old.id)).toEqual(saved);
    });
}

function testStaleDuplicate() {
    it("finds the completed namesake even when a different album was completed first", async () => {
        await seedDownload("wrong", { status: "completed" });
        const duplicate = await seedDownload("duplicate", {
            status: "completed",
            metadata: { artistName: " Artist ", albumTitle: "ALBUM" },
        });
        const job = await seedProviderJob("lidarr");
        expect(
            await simpleDownloadManager.markStaleJobsAsFailed(snapshot()),
        ).toBe(1);
        expect(await stored(job.id)).toMatchObject({
            status: "completed",
            metadata: { mergedWithJob: duplicate.id },
        });
    });
}

function testSongJobs() {
    const album = { artistName: "Artist", albumTitle: "Album" };
    const song = (status: string, targetMbid: string) =>
        seedDownload(targetMbid, {
            type: "track",
            status,
            targetMbid,
            createdAt: new Date(0),
            metadata: {
                ...album,
                queuedVia: "song-download-queue",
                currentSource: "tidal",
                songTitle: "Song",
            },
        });

    it("matches a Lidarr grab and completion to the album, not to its songs", async () => {
        const running = await song("processing", "tidal:1");
        const tracked = await seedDownload("album", { metadata: album });

        await expect(
            simpleDownloadManager.onDownloadGrabbed(
                "lidarr-song",
                "other-edition",
                "Album",
                "Artist",
                7,
            ),
        ).resolves.toMatchObject({ matched: true, jobId: tracked.id });
        await expect(
            simpleDownloadManager.onDownloadComplete(
                "lidarr-song",
                "other-edition",
                "Artist",
                "Album",
            ),
        ).resolves.toMatchObject({ jobId: tracked.id });

        expect((await stored(tracked.id)).status).toBe("completed");
        expect(await stored(running.id)).toEqual(running);
    });

    it("does not take a downloaded song for its whole album", async () => {
        await song("completed", "tidal:1");
        const stale = await seedProviderJob("lidarr");

        await simpleDownloadManager.markStaleJobsAsFailed(snapshot());

        const settled = await stored(stale.id);
        expect(settled.metadata).not.toHaveProperty("mergedWithJob");
        expect(settled.status).toBe("failed");
    });

    it.each(["pending", "processing"])(
        "leaves a %s song active through stale and local reconciliation",
        async (status) => {
            const running = await song(status, "tidal:1");
            await simpleDownloadManager.markStaleJobsAsFailed(snapshot());
            await expect(
                completeActiveDownloads([running.id]),
            ).resolves.toEqual([]);
            expect(await stored(running.id)).toEqual(running);
        },
    );
}

function testDuplicateLookup() {
    it.each([
        "Artist",
        "BjÖrk",
        "Band\\Name",
        "Rock_100%",
        "İstanbul",
        "ΟΣ",
        "δοκιμή",
        "東京",
        "I\u0307stanbul",
    ])("does not duplicate a completed album by %s", async (artist) => {
        await seedDownload("prior", {
            status: "completed",
            metadata: {
                artistName: " " + artist + " ",
                albumTitle: "  AlBuM  ",
            },
        });
        await seedDownload("artist-owner", {
            status: "completed",
            type: "artist",
        });
        const result = await simpleDownloadManager.onDownloadGrabbed(
            "other",
            "different",
            "album",
            artist.toLowerCase(),
            1,
        );
        expect(result.matched).toBe(false);
        expect(await prisma.downloadJob.count()).toBe(2);
    });
}

function testLidarrMatching() {
    it("ignores a failure for a replaced transfer even with an exact album match", async () => {
        const job = await seedProviderJob("lidarr", {
            lidarrRef: "replacement",
        });
        const result = await simpleDownloadManager.onImportFailed(
            "old",
            "failed",
            job.targetMbid,
        );
        expect(result).toEqual({ retried: false, failed: false });
        expect(await stored(job.id)).toEqual(job);
        expect(lidarrService.blocklistAndRemove).not.toHaveBeenCalled();
    });

    it("does not select a job with a missing MBID on an unidentified grab", async () => {
        const job = await seedDownload("empty-id", { targetMbid: "" });
        const result = await simpleDownloadManager.onDownloadGrabbed(
            "other",
            "",
            "",
            "",
            0,
        );
        expect(result.matched).toBe(false);
        expect(await stored(job.id)).toEqual(job);
    });

    it("tolerates malformed metadata without matching a partial previous download ID", async () => {
        const job = await seedProviderJob("lidarr", {
            lidarrRef: "replacement",
            metadata: { artistName: 5, previousDownloadIds: "old-transfer" },
        });
        const result = await simpleDownloadManager.onDownloadComplete(
            "old",
            undefined,
            "Other",
            "Name",
        );
        expect(result.jobId).toBeUndefined();
        expect(await stored(job.id)).toEqual(job);
    });
}

function testLateFailure() {
    it("keeps a late failure from touching a cancelled job or provider", async () => {
        const job = await seedDownload("callback");
        await cancelDownload(job.id, { id: userId, role: "user" });
        const saved = await stored(job.id);
        await simpleDownloadManager.onImportFailed(
            "old",
            "late",
            job.targetMbid,
        );
        expect(await stored(job.id)).toEqual(saved);
        expect(lidarrService.blocklistAndRemove).not.toHaveBeenCalled();
    });
}

function testLidarrSnapshots() {
    it("fails a download absent for three checks with no matching album", async () => {
        const job = await seedProviderJob("lidarr", { lidarrRef: "missing" });
        await expect(
            simpleDownloadManager.syncWithLidarrQueue(snapshot()),
        ).resolves.toEqual({ cancelled: 1, errors: [] });
        expect(await stored(job.id)).toMatchObject({
            status: "failed",
            lidarrRef: null,
            metadata: { queueSyncCancelled: true, queueSyncMissingCount: 3 },
        });
    });

    it("does not fail a newer transfer when the snapshot loses its reference", async () => {
        const row = await seedProviderJob("lidarr", { lidarrRef: "old" });
        const newer = await prisma.downloadJob.update({
            where: { id: row.id },
            data: { lidarrRef: "replacement" },
        });
        jest.spyOn(prisma.downloadJob, "findMany").mockResolvedValueOnce([row]);

        await expect(
            simpleDownloadManager.syncWithLidarrQueue(snapshot()),
        ).resolves.toEqual({ cancelled: 0, errors: [] });
        expect(await stored(row.id)).toEqual(newer);
    });

    it("does not complete a terminal job from an old Lidarr snapshot", async () => {
        const job = await seedProviderJob("lidarr", { lidarrRef: "old" });
        const saved = await prisma.downloadJob.update({
            where: { id: job.id },
            data: { status: "failed", error: "late" },
        });
        jest.spyOn(prisma.downloadJob, "findMany").mockResolvedValueOnce([job]);

        jest.mocked(lidarrService.isAlbumAvailableInSnapshot).mockReturnValue(
            true,
        );
        await expect(
            simpleDownloadManager.reconcileWithLidarr(snapshot()),
        ).resolves.toMatchObject({ reconciled: 0 });
        expect(await stored(job.id)).toEqual(saved);
    });
}

function testCrossProviderFailure() {
    it("leaves another provider alone on a Lidarr failure for the same album", async () => {
        const job = await seedProviderJob("youtube");
        await expect(
            simpleDownloadManager.onImportFailed(
                "foreign",
                "failed",
                job.targetMbid,
            ),
        ).resolves.toMatchObject({ retried: false, failed: false });
        expect(await stored(job.id)).toEqual(job);
        expect(lidarrService.blocklistAndRemove).not.toHaveBeenCalled();
    });

    it("does not merge two nameless queue jobs on an unrelated album completion", async () => {
        const first = await seedDownload("complete-first", {
            status: "processing",
        });
        const other = await seedDownload("still-queued");
        const result = await simpleDownloadManager.onDownloadComplete(
            "finished",
            first.targetMbid,
        );
        expect(result.jobId).toBe(first.id);
        expect(await stored(other.id)).toEqual(other);
    });
}

function testTransferRaces() {
    it("re-enqueues a lost Soulseek job after an expired TIDAL submission", async () => {
        const job = await seedProviderJob("tidal", {
            metadata: {
                queuedVia: "album-download-queue",
                currentSource: "tidal",
                tidalAlbumId: 123,
                albumSubmittedAt: new Date(0).toISOString(),
            },
        });
        jest.spyOn(policy, "probeDownloadSourceAvailability").mockResolvedValue(
            {
                tidal: false,
                youtube: false,
                soulseek: true,
                lidarr: false,
            },
        );
        const start = jest
            .spyOn(soulseek, "processSoulseekDownload")
            .mockImplementation(async (id) => {
                await patchDownloadJobMetadata(id, {
                    currentSource: "soulseek",
                });
                return { success: true };
            });
        await dispatchAlbumDownload({
            jobId: job.id,
            mbid: job.targetMbid,
            type: job.type,
            subject: job.subject,
        });
        expect(start).toHaveBeenCalledTimes(1);
        expect(await stored(job.id)).toMatchObject({
            status: "pending",
            startedAt: job.startedAt,
            metadata: { currentSource: "soulseek" },
        });
        jest.mocked(albumDownloadQueue.getJob).mockResolvedValueOnce(null);
        await expect(recoverUnqueuedAlbumDownloads()).resolves.toBe(1);
        expect(albumDownloadQueue.add).toHaveBeenCalledWith(
            "album-download",
            expect.objectContaining({ jobId: job.id }),
            { jobId: "albumdl:tidal" },
        );
    });

    it("dismisses only started pending jobs and recovers a dismissed album", async () => {
        const createdAt = new Date(Date.now() - 10 * 60_000);
        const started = await seedDownload("started", {
            createdAt,
            startedAt: new Date(),
        });
        const waiting = await seedDownload("waiting");
        const dismiss = (id: string) =>
            prisma.downloadJob.updateMany({
                where: dismissibleDownloadWhere(id, userId),
                data: { cleared: true },
            });
        await expect(dismiss(started.id)).resolves.toEqual({ count: 1 });
        await expect(dismiss(waiting.id)).resolves.toEqual({ count: 0 });
        expect(await stored(started.id)).toMatchObject({
            status: "pending",
            cleared: true,
        });
        expect((await stored(waiting.id)).cleared).toBe(false);
        await expect(recoverUnqueuedAlbumDownloads()).resolves.toBe(1);
        expect(albumDownloadQueue.add).toHaveBeenCalledWith(
            "album-download",
            expect.objectContaining({ jobId: started.id }),
            { jobId: "albumdl:started" },
        );
    });

    it("keeps a dismissed inferred job in sync without removing the transfer", async () => {
        const original = await seedProviderJob("lidarr", {
            lidarrRef: "exact",
        });
        const state = snapshot();
        state.queue.set("exact", {
            id: 1,
            downloadId: "exact",
            title: "Artist - Album",
            status: "downloading",
        });
        await expect(
            cancelDownload(original.id, { id: "operator", role: "admin" }),
        ).resolves.toBe("lidarr");
        await prisma.downloadJob.update({
            where: { id: original.id },
            data: { cleared: true },
        });
        await expect(
            simpleDownloadManager.syncWithLidarrQueue(state),
        ).resolves.toEqual({ cancelled: 0, errors: [] });
        expect(await stored(original.id)).toMatchObject({
            status: "processing",
            cleared: true,
            lidarrRef: "exact",
            metadata: { queueSyncMissingCount: 0 },
        });
        expect(lidarrService.blocklistAndRemove).not.toHaveBeenCalled();
    });

    it("keeps a late completion off cancelled rows", async () => {
        const queued = await seedDownload("late-completion");
        await cancelDownload(queued.id, { id: userId, role: "user" });
        const tombstone = await stored(queued.id);
        const result = await simpleDownloadManager.onDownloadComplete(
            "old",
            queued.targetMbid,
            "Artist",
            "Album",
        );
        expect(result.jobId).toBeUndefined();
        expect(await stored(queued.id)).toEqual(tombstone);
        expect(lidarrService.blocklistAndRemove).not.toHaveBeenCalled();
    });
}

function testLegacySources() {
    it("keeps processing legacy rows with missing or unrecognized source metadata", async () => {
        const a = await seedDownload("legacy", { status: "processing" });
        const b = await seedDownload("unknown", {
            status: "processing",
            metadata: { currentSource: "old" },
        });
        const c = await seedDownload("empty", {
            status: "processing",
            metadata: Prisma.DbNull,
        });
        const done = await completeActiveDownloads([a.id, b.id, c.id]);
        expect(done.map((row) => row.id).sort()).toEqual([
            "empty",
            "legacy",
            "unknown",
        ]);
    });
}

describeWithPostgres("durable download lifecycle", () => {
    let admin: Client | undefined;
    beforeEach(() => {
        jest.mocked(lidarrService.getArtistAlbums).mockReset();
        jest.mocked(lidarrService.isAlbumAvailableInSnapshot).mockReturnValue(
            false,
        );
    });
    describe("follow-up scans", testFollowUpScan);
    describe("cleanup races", testCleanerRace);
    describe("protected matching", testProtectedMatching);
    describe("stale duplicates", testStaleDuplicate);
    describe("late delivery", testLateDelivery);
    describe("replacement admission", testFallbackAdmission);
    describe("in-flight timeout", testInFlightRace);
    describe("stale transitions", testStaleTransitions);
    describe("provider ownership", testProviderReconciliation);
    describe("retry history", testRetryHistory);
    describe("live retry timeout", testInlineTimeout);
    describe("inline retry owners", testInlineOwnership);
    describe("abandoned retries", testAbandonedRetry);
    describe("late failures", testLateFailure);
    describe("legacy sources", testLegacySources);
    describe("provider failures", testCrossProviderFailure);
    describe("provider races", testTransferRaces);
    describe("Lidarr snapshots", testLidarrSnapshots);
    describe("Lidarr matching", testLidarrMatching);
    describe("Lidarr duplicates", testDuplicateLookup);
    describe("song jobs", testSongJobs);

    beforeAll(async () => {
        const url = process.env.DATABASE_URL;
        if (!integrationUrl || !databaseName || !url) {
            throw new Error("PostgreSQL integration environment is missing");
        }
        admin = await createScaleDatabase(integrationUrl, databaseName);
        await applyScaleMigrations(url);
        await prisma.user.createMany({
            data: [userId, "listener", "guest", "operator"].map((id) => ({
                id,
                username: id,
            })),
        });
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        await prisma.musicRequest.deleteMany({});
        await prisma.downloadJob.deleteMany({});
    });

    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && databaseName) await dropScaleDatabase(admin, databaseName);
    });

    it.each(["artist", "album"])(
        "checks the persisted %s identity before dispatch",
        async (type) => {
            const job = await seedDownload("job", { type });
            await expect(
                markDownloadAttemptStarted({ ...job, userId: "wrong" }),
            ).resolves.toBe(false);
            await expect(
                markDownloadAttemptStarted({ ...job, targetMbid: "wrong" }),
            ).resolves.toBe(false);
            await expect(
                markDownloadAttemptStarted({ ...job, type: "wrong" }),
            ).resolves.toBe(false);
            await expect(markDownloadAttemptStarted(job)).resolves.toBe(true);
            const saved = await stored(job.id);
            expect(saved.startedAt).toBeInstanceOf(Date);
        },
    );

    it("does not start a cancelled job from an old worker payload", async () => {
        const job = await seedDownload("late");
        await prisma.downloadJob.update({
            where: { id: job.id },
            data: { status: "cancelled" },
        });
        await expect(markDownloadAttemptStarted(job)).resolves.toBe(false);
        const saved = await stored(job.id);
        expect(saved).toMatchObject({ status: "cancelled", startedAt: null });
    });

    it("only returns actual transitions to completion after a competing write", async () => {
        const jobs = await Promise.all(
            ["pending", "processing", "failed", "exhausted", "cancelled"].map(
                (status) => seedDownload(status, { status }),
            ),
        );
        const ids = jobs.map((job) => job.id);
        const results = await Promise.all([
            completeActiveDownloads(ids),
            completeActiveDownloads(ids),
        ]);
        expect(
            results
                .flat()
                .map((job) => job.id)
                .sort(),
        ).toEqual(["pending", "processing"]);
        const preserved = await prisma.downloadJob.findMany({
            where: { status: { not: "completed" } },
        });
        expect(preserved.map((job) => job.status).sort()).toEqual([
            "cancelled",
            "exhausted",
            "failed",
        ]);
        expect(preserved.every((job) => job.completedAt === null)).toBe(true);
    });

    const owner = { id: userId, role: "user" };
    const operator = { id: "operator", role: "admin" };

    it("rejects manual completion when an approved request depends on the job", async () => {
        const job = await prisma.downloadJob.create({
            data: {
                userId,
                subject: "A - B",
                type: "album",
                status: "pending",
                targetMbid: "manual",
            },
        });
        await prisma.musicRequest.create({
            data: {
                userId: "listener",
                artistName: "A",
                albumTitle: "B",
                rgMbid: job.targetMbid,
                status: "approved",
                downloadJobId: job.id,
            },
        });
        await expect(
            finishManualDownload(job.id, userId, "completed"),
        ).resolves.toBe("managed");
        const persisted = await stored(job.id);
        expect(persisted).toMatchObject({
            status: "pending",
            completedAt: null,
        });
    });

    it("does not disclose or change a foreign job", async () => {
        const job = await seedDownload("other");
        await expect(
            cancelDownload(job.id, { id: "guest", role: "user" }),
        ).resolves.toBe("missing");
        const row = await stored(job.id);
        expect(row.status).toBe("pending");
        await expect(cancelDownload(job.id, operator)).resolves.toBe(
            "cancelled",
        );
    });

    it.each(["artist", "album"])(
        "only one side wins the %s start race",
        async (type) => {
            const job = await seedDownload("racing", { type });
            const [cancelled, started] = await Promise.all([
                cancelDownload(job.id, owner),
                markDownloadAttemptStarted(job),
            ]);
            const row = await stored(job.id);
            if (started) {
                expect(cancelled).toBe("unavailable");
                expect(row.status).toBe("pending");
                expect(row.startedAt).toBeInstanceOf(Date);
            } else {
                expect(cancelled).toBe("cancelled");
                expect(row).toMatchObject({
                    status: "cancelled",
                    startedAt: null,
                });
            }
        },
    );

    it("retains the cancellation across concurrent requests and redelivery", async () => {
        const job = await seedDownload("again");
        const results = await Promise.all([
            cancelDownload(job.id, owner),
            cancelDownload(job.id, owner),
        ]);
        expect(results).toEqual(["cancelled", "cancelled"]);
        const row = await stored(job.id);
        expect(row).toMatchObject({
            status: "cancelled",
            completedAt: expect.any(Date),
        });
        await expect(markDownloadAttemptStarted(job)).resolves.toBe(false);
        await expect(completeActiveDownloads([job.id])).resolves.toEqual([]);
        await expect(cancelDownload(job.id, owner)).resolves.toBe("cancelled");
    });

    it("keeps an admin job linked to multiple approved requests running", async () => {
        const job = await seedDownload("shared");
        await prisma.musicRequest.createMany({
            data: ["listener", "guest"].map((id) => ({
                userId: id,
                artistName: "A",
                albumTitle: "B",
                rgMbid: job.targetMbid,
                status: "approved",
                downloadJobId: job.id,
            })),
        });
        await expect(cancelDownload(job.id, owner)).resolves.toBe("shared");
        await expect(cancelDownload(job.id, operator)).resolves.toBe("shared");
        const row = await stored(job.id);
        expect(row).toMatchObject({
            status: "pending",
            cleared: false,
            completedAt: null,
        });
        await expect(markDownloadAttemptStarted(job)).resolves.toBe(true);
    });

    it("cannot attach a concurrent approval to a cancelled row", async () => {
        const job = await seedDownload("request-race");
        const request = await prisma.musicRequest.create({
            data: {
                userId: "listener",
                artistName: "A",
                albumTitle: "B",
                rgMbid: job.targetMbid,
            },
        });
        const [approval, cancelled] = await Promise.all([
            approveRequest(operator.id, request.id, {
                verifiedArtistName: "A",
            }),
            cancelDownload(job.id, owner),
        ]);
        expect(approval.kind).toBe("updated");
        const saved = await prisma.musicRequest.findUniqueOrThrow({
            where: { id: request.id },
        });
        const linked = await stored(saved.downloadJobId!);
        expect(saved.status).toBe("approved");
        expect(linked.status).toBe("pending");
        expect(cancelled).toBe(linked.id === job.id ? "shared" : "cancelled");
    });

    it("waits for the same locked album during another approval", async () => {
        const job = await seedDownload("locked");
        const request = await prisma.musicRequest.create({
            data: {
                userId: "guest",
                artistName: "A",
                albumTitle: "B",
                rgMbid: job.targetMbid,
            },
        });
        const { approval } = await prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM "DownloadJob" WHERE id=${job.id} FOR UPDATE`;
            const approval = approveRequest(operator.id, request.id, {
                verifiedArtistName: "A",
            });
            const result = await Promise.race([
                approval,
                delay(200, "waiting"),
            ]);
            expect(result).toBe("waiting");
            return { approval };
        });
        await expect(approval).resolves.toMatchObject({
            kind: "updated",
            duplicate: true,
            request: { downloadJobId: job.id },
        });
    });

    it("skips cancelled artist children on redelivery and accepts a fresh batch", async () => {
        const metadata = {
            queuedVia: "album-download-queue",
            batchId: "batch-1",
        };
        const child = await seedDownload("child", { metadata });
        const parent = await seedDownload("artist", { type: "artist" });
        await expect(cancelDownload(child.id, owner)).resolves.toBe(
            "cancelled",
        );
        const job = {
            data: {
                jobId: parent.id,
                userId,
                artistName: "Artist",
                artistMbid: parent.targetMbid,
                downloadType: "library",
                rootFolderPath: "/music",
            },
            progress: jest.fn(),
            opts: { attempts: 2 },
            attemptsMade: 1,
        } as unknown as Job<unknown>;
        const where = { targetMbid: child.targetMbid };
        await prisma.downloadJob.update({
            where: { id: parent.id },
            data: { metadata: { batchId: "batch-1" } },
        });
        await processArtistDownloadExpansion(job);
        expect(enqueueAlbumDownloadInBackground).not.toHaveBeenCalled();
        expect(await prisma.downloadJob.count({ where })).toBe(1);
        const fresh = await prisma.downloadJob.create({
            data: {
                type: "artist",
                targetMbid: parent.targetMbid,
                userId,
                status: "pending",
                subject: "Artist",
                metadata: { batchId: "batch-2" },
            },
        });
        await processArtistDownloadExpansion({
            ...job,
            data: { ...(job.data as object), jobId: fresh.id },
        } as Job<unknown>);
        expect(enqueueAlbumDownloadInBackground).toHaveBeenCalledTimes(1);
        expect(await prisma.downloadJob.count({ where })).toBe(2);
    });

    it("preserves an inferred transfer and its provider reference", async () => {
        const job = await seedDownload("auto", {
            status: "processing",
            lidarrRef: "exact",
            metadata: { source: "lidarr-auto-grab" },
        });
        await expect(cancelDownload(job.id, owner)).resolves.toBe("lidarr");
        await expect(cancelDownload(job.id, operator)).resolves.toBe("lidarr");
        const saved = await stored(job.id);
        expect(saved).toMatchObject({
            status: "processing",
            lidarrRef: "exact",
            cleared: false,
        });
    });
});
