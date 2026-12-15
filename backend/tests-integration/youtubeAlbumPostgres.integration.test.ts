jest.mock("../src/workers/queues", () => ({
    albumDownloadQueue: { add: jest.fn(), getJob: jest.fn() },
    artistExpansionQueue: { add: jest.fn(), getJob: jest.fn() },
}));
jest.mock("../src/services/soulseekLibraryDownload", () => ({
    processSoulseekDownload: jest.fn(),
}));
jest.mock("../src/services/tidalLibraryDownload", () => ({
    processTidalDownload: jest.fn(),
}));
jest.mock("../src/services/downloadSourcePolicy", () => ({
    probeDownloadSourceAvailability: jest.fn(),
}));
jest.mock("../src/services/coalescedLibraryScan", () => ({
    requestCoalescedLibraryScan: jest.fn(),
}));
jest.mock("../src/services/simpleDownloadManager", () => ({
    simpleDownloadManager: { startDownload: jest.fn() },
}));
jest.mock("../src/services/musicbrainz", () => ({
    musicBrainzService: { getExpectedTrackCount: jest.fn(async () => 2) },
}));

import type { Client } from "pg";
import type { Prisma } from "@prisma/client";
import { prisma } from "../src/utils/db";
import { albumDownloadQueue } from "../src/workers/queues";
import { recoverUnqueuedAlbumDownloads } from "../src/services/albumDownloadQueueService";
import { dispatchResolvedAlbumDownload } from "../src/services/downloadDispatcher";
import { markDownloadAttemptStarted } from "../src/services/downloadJobStatus";
import { requestCoalescedLibraryScan as scan } from "../src/services/coalescedLibraryScan";
import { processYoutubeDownload } from "../src/services/youtubeLibraryDownload";
import {
    youtubeDownloadService as provider,
    type YtAlbumDownloadJobStatus,
} from "../src/services/youtubeDownload";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

const integrationUrl = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres =
    integrationUrl && databaseName ? describe : describe.skip;
const userId = "owner";
const jobId = "album";
const sidecarId = "729aa82df65d45e9b163bcbae7b81a31";
const browseId = "MPRE123";
const receipt = {
    youtubeAlbumJobId: sidecarId,
    youtubeAlbumBrowseId: browseId,
};
const metadata = {
    queuedVia: "album-download-queue",
    currentSource: "youtube",
    expectedTracks: 2,
};
const completed: YtAlbumDownloadJobStatus = {
    jobId: sidecarId,
    browseId,
    albumArtist: "Artist",
    albumTitle: "Album",
    status: "completed",
    progressPct: 100,
    totalTracks: 2,
    downloaded: 2,
    failed: 0,
    errors: [],
    error: null,
    createdAt: 42,
};

async function seed(extra: Prisma.InputJsonObject = {}, id = jobId) {
    return prisma.downloadJob.create({
        data: {
            id,
            userId,
            subject: "Artist - Album",
            targetMbid: id + "-target",
            type: "album",
            status: "processing",
            startedAt: new Date(),
            metadata: { ...metadata, ...extra },
        },
    });
}

function stored() {
    return prisma.downloadJob.findUniqueOrThrow({ where: { id: jobId } });
}

function runWorker() {
    return processYoutubeDownload(jobId, "Artist", "Album", userId);
}

function mockProvider() {
    jest.spyOn(provider, "searchAlbums").mockResolvedValue([
        { browseId, title: "Album", artists: ["Artist"] },
    ]);
    jest.spyOn(provider, "startAlbumDownload").mockResolvedValue({
        jobId: sidecarId,
        status: "queued",
    });
    jest.spyOn(provider, "getAlbumDownloadJobStatus").mockResolvedValue(
        completed,
    );
}

function testRecovery() {
    it("resumes one persisted transfer exactly once across two workers", async () => {
        await seed(receipt);
        await Promise.all([runWorker(), runWorker()]);
        expect(provider.searchAlbums).not.toHaveBeenCalled();
        expect(provider.startAlbumDownload).not.toHaveBeenCalled();
        expect(provider.getAlbumDownloadJobStatus).toHaveBeenCalledWith(
            sidecarId,
            browseId,
        );
        expect(await stored()).toMatchObject({
            status: "completed",
            metadata: receipt,
        });
        expect(scan).toHaveBeenCalledTimes(1);
    });

    it("reserves a submission even if two searches finish together", async () => {
        await seed();
        let signal: () => void;
        const waiting = new Promise<void>((resolve) => {
            signal = resolve;
        });
        let searches = 0;
        jest.mocked(provider.searchAlbums).mockImplementation(async () => {
            if (++searches === 2) signal();
            await waiting;
            return [{ browseId, title: "Album", artists: ["Artist"] }];
        });
        await Promise.all([runWorker(), runWorker()]);
        expect(provider.startAlbumDownload).toHaveBeenCalledTimes(1);
        expect(await stored()).toMatchObject({
            status: "completed",
            metadata: receipt,
        });
        expect(scan).toHaveBeenCalledTimes(1);
    });

    it("never resubmits after an interrupted handoff without a receipt", async () => {
        await seed({ youtubeAlbumBrowseId: browseId });
        await runWorker();
        expect(provider.startAlbumDownload).not.toHaveBeenCalled();
        expect(provider.getAlbumDownloadJobStatus).not.toHaveBeenCalled();
        expect(await stored()).toMatchObject({ status: "failed" });
        expect(scan).not.toHaveBeenCalled();
    });
}

function testSubmissionOverlap() {
    it("rejects a route resolved before a new receipt arrives", async () => {
        const job = await seed();
        await prisma.downloadJob.update({
            where: { id: job.id },
            data: { metadata: { ...metadata, ...receipt } },
        });
        expect(await markDownloadAttemptStarted(job, job.metadata)).toBe(false);
        const fresh = await stored();
        expect(await markDownloadAttemptStarted(fresh, fresh.metadata)).toBe(
            true,
        );
    });
    it("keeps a live reservation open when another delivery sees a pending POST", async () => {
        await seed();
        const readback: string[] = [];
        jest.mocked(provider.startAlbumDownload).mockImplementationOnce(
            async () => {
                await runWorker();
                readback.push((await stored()).status);
                return { jobId: sidecarId, status: "queued" };
            },
        );
        await runWorker();
        expect(readback).toEqual(["processing"]);
        expect(provider.startAlbumDownload).toHaveBeenCalledTimes(1);
        expect(await stored()).toMatchObject({
            status: "completed",
            metadata: receipt,
        });
        expect(scan).toHaveBeenCalledTimes(1);
    });

    it("fails an expired reservation without resubmitting", async () => {
        await seed({
            youtubeAlbumBrowseId: browseId,
            albumSubmittedAt: new Date(Date.now() - 16 * 60_000).toISOString(),
        });
        await runWorker();
        expect((await stored()).status).toBe("failed");
        expect(provider.startAlbumDownload).not.toHaveBeenCalled();
        expect(scan).not.toHaveBeenCalled();
    });
}

function testAcknowledgements() {
    it.each([
        ["search", 1, 2],
        ["reservation", 2, 2],
        ["receipt", 3, 2],
        ["completion", 4, 2],
        ["partial result", 4, 3],
        ["last completion attempt", 4, 2],
        ["last partial attempt", 4, 3],
    ] as const)(
        "confirms the %s write when the connection drops after commit",
        async (_phase, dropped, expectedTracks) => {
            await seed({ currentSource: null, expectedTracks });
            const original = prisma.downloadJob.updateMany.bind(
                prisma.downloadJob,
            );
            let writes = 0;
            const delegate: {
                updateMany: (
                    args: Prisma.DownloadJobUpdateManyArgs,
                ) => Promise<Prisma.BatchPayload>;
            } = prisma.downloadJob;
            const write = jest.spyOn(delegate, "updateMany");
            const commit = async (args: Prisma.DownloadJobUpdateManyArgs) => {
                if (_phase.startsWith("last") && writes === dropped - 1) {
                    writes++;
                    throw new Error("Connection reset");
                }
                const result = await original(args);
                if (++writes === dropped + (_phase.startsWith("last") ? 1 : 0))
                    throw new Error("Connection reset");
                return result;
            };
            write.mockImplementation(commit);
            await runWorker();
            expect(provider.startAlbumDownload).toHaveBeenCalledTimes(1);
            const status = expectedTracks === 2 ? "completed" : "failed";
            expect(await stored()).toMatchObject({ status, metadata: receipt });
            expect(scan).toHaveBeenCalledTimes(1);
        },
    );
}

function testQueueRecovery() {
    it.each(["missing", "completed"])(
        "recovers a %s Bull entry for a submitted transfer even after Activity dismissal",
        async (state) => {
            const saved = await seed(receipt);
            await prisma.downloadJob.update({
                where: { id: saved.id },
                data: { cleared: true },
            });
            const remove = jest.fn();
            (albumDownloadQueue.getJob as jest.Mock).mockResolvedValueOnce(
                state === "missing"
                    ? null
                    : { getState: async () => state, remove },
            );
            await recoverUnqueuedAlbumDownloads(
                new Date(Date.now() + 20 * 60_000),
            );
            expect(albumDownloadQueue.add).toHaveBeenCalledWith(
                "album-download",
                expect.objectContaining({ jobId }),
                { jobId: "albumdl:" + jobId },
            );
            expect(remove).toHaveBeenCalledTimes(state === "completed" ? 1 : 0);
            await runWorker();
            expect(provider.startAlbumDownload).not.toHaveBeenCalled();
            expect(scan).toHaveBeenCalledTimes(1);
        },
    );

    it.each([
        { youtubeAlbumBrowseId: browseId },
        { currentSource: "tidal", tidalAlbumId: 42 },
    ])(
        "recovers an interrupted submission for processing %j",
        async (identity) => {
            await seed(identity);
            await recoverUnqueuedAlbumDownloads(
                new Date(Date.now() + 20 * 60_000),
            );
            expect(albumDownloadQueue.add).toHaveBeenCalledWith(
                "album-download",
                expect.objectContaining({ jobId }),
                { jobId: "albumdl:" + jobId },
            );
        },
    );
}

function testLiveQueueJobs() {
    it("keeps a new receipt when a failed pending Bull entry is seen late", async () => {
        const job = await seed();
        await prisma.downloadJob.update({
            where: { id: job.id },
            data: {
                status: "pending",
                startedAt: null,
                metadata: { queuedVia: metadata.queuedVia },
            },
        });
        (albumDownloadQueue.getJob as jest.Mock).mockResolvedValueOnce({
            getState: async () => {
                await prisma.downloadJob.update({
                    where: { id: job.id },
                    data: {
                        status: "processing",
                        startedAt: new Date(),
                        metadata: { ...metadata, ...receipt },
                    },
                });
                return "failed";
            },
            remove: jest.fn(),
        });
        await recoverUnqueuedAlbumDownloads(new Date(Date.now() + 20 * 60_000));
        expect(await stored()).toMatchObject({
            status: "processing",
            metadata: receipt,
        });
    });
    it.each(["active", "delayed", "paused", "waiting"])(
        "retains a live %s Bull job",
        async (state) => {
            await seed(receipt);
            const remove = jest.fn();
            (albumDownloadQueue.getJob as jest.Mock).mockResolvedValueOnce({
                getState: async () => state,
                remove,
            });
            await recoverUnqueuedAlbumDownloads(
                new Date(Date.now() + 20 * 60_000),
            );
            expect(albumDownloadQueue.getJob).toHaveBeenCalledWith(
                "albumdl:" + jobId,
            );
            expect(remove).not.toHaveBeenCalled();
            expect(albumDownloadQueue.add).not.toHaveBeenCalled();
        },
    );
}

function testRecoveryScope() {
    it("ignores unrelated processors, non-queue jobs, fresh receipts and unsubmitted rows", async () => {
        await seed({ ...receipt, currentSource: "lidarr" }, "lidarr");
        await seed({ ...receipt, queuedVia: "import" }, "other");
        await seed({ currentSource: "soulseek" }, "peer");
        await seed({}, "unsubmitted");
        await recoverUnqueuedAlbumDownloads(new Date(Date.now() + 20 * 60_000));
        await seed(receipt);
        await recoverUnqueuedAlbumDownloads();
        expect(albumDownloadQueue.add).not.toHaveBeenCalled();
        expect(albumDownloadQueue.getJob).not.toHaveBeenCalled();
    });

    it("rechecks the row after reading Bull", async () => {
        await seed(receipt);
        (albumDownloadQueue.getJob as jest.Mock).mockImplementationOnce(
            async () => {
                await prisma.downloadJob.update({
                    where: { id: jobId },
                    data: { status: "cancelled" },
                });
                return null;
            },
        );
        await recoverUnqueuedAlbumDownloads(new Date(Date.now() + 20 * 60_000));
        expect(albumDownloadQueue.getJob).toHaveBeenCalledTimes(1);
        expect(albumDownloadQueue.add).not.toHaveBeenCalled();
        expect((await stored()).status).toBe("cancelled");
    });
}

function testStaleRouting() {
    it("preserves a receipt when a stale availability failure arrives after dispatch", async () => {
        const job = await seed();
        const saved = await prisma.downloadJob.update({
            where: { id: job.id },
            data: { metadata: { ...metadata, ...receipt } },
        });
        await dispatchResolvedAlbumDownload(
            {
                kind: "fail",
                job,
                resolution: {
                    kind: "fail",
                    source: "tidal",
                    error: "Unavailable",
                    statusText: "Failed",
                },
            },
            {
                jobId: job.id,
                type: "album",
                mbid: job.targetMbid,
                subject: job.subject,
            },
        );
        expect(await stored()).toEqual(saved);
    });
}

function testOutcomes() {
    it.each(["completed", "failed"] as const)(
        "preserves a terminal row when a late %s poll returns",
        async (status) => {
            await seed(receipt);
            jest.mocked(
                provider.getAlbumDownloadJobStatus,
            ).mockImplementationOnce(async () => {
                await prisma.downloadJob.update({
                    where: { id: jobId },
                    data: { status: "cancelled", cleared: true },
                });
                return { ...completed, status };
            });
            await runWorker();
            expect(await stored()).toMatchObject({
                status: "cancelled",
                cleared: true,
                error: null,
            });
            expect(scan).not.toHaveBeenCalled();
        },
    );
}

function testMetadataUpdates() {
    it("merges concurrent metadata without losing a completed result", async () => {
        await seed(receipt);
        jest.mocked(provider.getAlbumDownloadJobStatus).mockImplementationOnce(
            async () => {
                await prisma.downloadJob.update({
                    where: { id: jobId },
                    data: {
                        metadata: { ...metadata, ...receipt, retained: true },
                    },
                });
                return completed;
            },
        );
        await runWorker();
        expect(await stored()).toMatchObject({
            status: "completed",
            metadata: { retained: true, ...receipt },
        });
        expect(scan).toHaveBeenCalledTimes(1);
    });

    it("keeps a replacement transfer out of a late worker's completion", async () => {
        await seed(receipt);
        const replacement = { ...receipt, youtubeAlbumJobId: "2".repeat(32) };
        jest.mocked(provider.getAlbumDownloadJobStatus).mockImplementationOnce(
            async () => {
                await prisma.downloadJob.update({
                    where: { id: jobId },
                    data: { metadata: { ...metadata, ...replacement } },
                });
                return completed;
            },
        );
        await runWorker();
        expect(await stored()).toMatchObject({
            status: "processing",
            metadata: replacement,
        });
        expect(scan).not.toHaveBeenCalled();
    });
}

describeWithPostgres("YouTube album lifecycle", () => {
    let admin: Client | undefined;
    beforeAll(async () => {
        const url = process.env.DATABASE_URL;
        if (!integrationUrl || !databaseName || !url)
            throw new Error("PostgreSQL integration environment is missing");
        admin = await createScaleDatabase(integrationUrl, databaseName);
        await applyScaleMigrations(url);
        await prisma.user.create({ data: { id: userId, username: userId } });
    });
    beforeEach(() => {
        jest.clearAllMocks();
        (albumDownloadQueue.getJob as jest.Mock)
            .mockReset()
            .mockResolvedValue(null);
        mockProvider();
    });
    afterEach(async () => {
        jest.restoreAllMocks();
        await prisma.downloadJob.deleteMany({});
    });
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && databaseName) await dropScaleDatabase(admin, databaseName);
    });
    describe("recovery", testRecovery);
    describe("outcomes", testOutcomes);
    describe("routing", testStaleRouting);
    describe("lost queue admission", testQueueRecovery);
    describe("live queue jobs", testLiveQueueJobs);
    describe("recovery scope", testRecoveryScope);
    describe("metadata", testMetadataUpdates);
    describe("submission overlap", testSubmissionOverlap);
    describe("acknowledgements", testAcknowledgements);
});
