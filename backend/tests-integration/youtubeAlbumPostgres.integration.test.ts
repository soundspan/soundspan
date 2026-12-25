jest.mock("../src/services/lastfm", () => ({
    lastFmService: { getArtistCorrection: jest.fn() },
}));
jest.mock("../src/utils/systemSettings", () => ({
    getSystemSettings: async () => ({ musicPath: "/music" }),
}));
jest.mock("../src/metrics", () => ({ recordMusicRequestAction: jest.fn() }));
jest.mock("../src/services/notificationService", () => ({
    buildRequestNotificationMetadata: () => ({}),
    notificationService: { notifyRequestApproved: jest.fn() },
}));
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
    musicBrainzService: {
        getExpectedTrackCount: jest.fn(async () => 2),
        getReleaseGroup: jest.fn(async () => ({ "primary-type": "Album" })),
    },
}));

import type { Client } from "pg";
import type { Prisma } from "@prisma/client";
import { prisma } from "../src/utils/db";
import { albumDownloadQueue } from "../src/workers/queues";
import { recoverUnqueuedAlbumDownloads } from "../src/services/albumDownloadQueueService";
import { finalizeAlbumDownloadQueueFailure } from "../src/workers/processors/albumDownloadProcessor";
import { AlbumPersistenceError } from "../src/services/download/albumAttempt";
import { dispatchResolvedAlbumDownload } from "../src/services/downloadDispatcher";
import {
    cancelDownload,
    withDownloadActions,
} from "../src/services/download/cancellation";
import { approveRequest } from "../src/services/musicRequestService";
import * as albumStops from "../src/services/download/youtubeStop";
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
        { browseId, title: "Album", artists: ["Artist"], releaseKind: "album" },
    ]);
    jest.spyOn(provider, "startAlbumDownload").mockResolvedValue({
        jobId: sidecarId,
        status: "queued",
    });
    jest.spyOn(provider, "getAlbumDownloadJobStatus").mockResolvedValue(
        completed,
    );
}

const owner = { id: userId, role: "user" };
const admin = { id: "operator", role: "admin" };
const active: YtAlbumDownloadJobStatus = {
    ...completed,
    status: "downloading",
    progressPct: 50,
    downloaded: 1,
};
const stopped: YtAlbumDownloadJobStatus = { ...active, status: "cancelled" };

function mockStop() {
    jest.mocked(provider.getAlbumDownloadJobStatus).mockResolvedValue(active);
    jest.spyOn(provider, "cancelAlbumDownload").mockResolvedValue(stopped);
}

async function action() {
    const [job] = await withDownloadActions([await stored()]);
    return "cancelAction" in job ? job.cancelAction : null;
}

function seedRequest(status = "pending") {
    return prisma.musicRequest.create({
        data: {
            userId: "listener",
            artistName: "Artist",
            albumTitle: "Album",
            rgMbid: jobId + "-target",
            status,
            downloadJobId: status === "approved" ? jobId : null,
        },
    });
}

function testStopAuthorization() {
    it("denies other users before contacting the sidecar", async () => {
        const job = await seed(receipt);
        expect(
            await cancelDownload(job.id, { id: "listener", role: "user" }),
        ).toBe("missing");
        expect(provider.getAlbumDownloadJobStatus).not.toHaveBeenCalled();
        expect(provider.cancelAlbumDownload).not.toHaveBeenCalled();
        expect(await stored()).toEqual(job);
    });
    it.each([owner, admin])(
        "accepts $role once with the verified receipt and skips redelivery",
        async (actor) => {
            await seed(receipt);
            expect(await action()).toBe("cancel");
            expect(await cancelDownload(jobId, actor)).toBe("cancelled");
            expect(await cancelDownload(jobId, actor)).toBe("cancelled");
            await runWorker();
            expect(provider.getAlbumDownloadJobStatus).toHaveBeenCalledTimes(1);
            expect(provider.getAlbumDownloadJobStatus).toHaveBeenCalledWith(
                sidecarId,
                browseId,
                expect.any(AbortSignal),
            );
            const [id, album, signal] = jest.mocked(
                provider.getAlbumDownloadJobStatus,
            ).mock.calls[0];
            expect(provider.cancelAlbumDownload).toHaveBeenCalledTimes(1);
            expect(provider.cancelAlbumDownload).toHaveBeenCalledWith(
                id,
                album,
                signal,
            );
            expect(await stored()).toMatchObject({
                status: "cancelled",
                completedAt: expect.any(Date),
                cleared: true,
                error: null,
            });
            expect(scan).not.toHaveBeenCalled();
        },
    );
}

function testInvalidStops() {
    it.each([
        { youtubeAlbumJobId: sidecarId },
        { ...receipt, youtubeAlbumJobId: "invalid" },
        { ...receipt, youtubeAlbumBrowseId: " " },
        { ...receipt, downloadType: "discovery" },
        { ...receipt, spotifyImportJobId: "import" },
        { ...receipt, downloadType: "spotify_import" },
        { ...receipt, queuedVia: "other" },
        { ...receipt, currentSource: "soulseek" },
        { ...receipt, tidalAlbumId: 12 },
        { ...receipt, youtubeAlbumStop: { state: "garbage" } },
    ])("protects incomplete or unrelated metadata %#", async (extra) => {
        const job = await seed(extra);
        expect(await action()).toBe("unavailable");
        expect(await cancelDownload(job.id, admin)).toBe("unavailable");
        expect(provider.getAlbumDownloadJobStatus).not.toHaveBeenCalled();
        expect(provider.cancelAlbumDownload).not.toHaveBeenCalled();
        expect(await stored()).toEqual(job);
    });
}

function testSharedTransfers() {
    it.each([false, true])(
        "rechecks sharing between status and stop (previous timeout %s)",
        async (retry) => {
            await seed(receipt);
            if (retry) {
                jest.mocked(provider.cancelAlbumDownload).mockRejectedValueOnce(
                    new Error("timeout"),
                );
                expect(await cancelDownload(jobId, owner)).toBe("retry");
            }
            jest.mocked(
                provider.getAlbumDownloadJobStatus,
            ).mockImplementationOnce(async () => {
                await seed(receipt, "other");
                return active;
            });
            expect(await cancelDownload(jobId, owner)).toBe("shared");
            expect(await action()).toBe("shared");
            expect(await cancelDownload(jobId, owner)).toBe("shared");
            expect(provider.cancelAlbumDownload).toHaveBeenCalledTimes(
                retry ? 1 : 0,
            );
            const job = await stored();
            expect(job.status).toBe("processing");
            if (retry)
                expect(job.metadata).toHaveProperty(
                    "youtubeAlbumStop.phase",
                    "retry",
                );
            else expect(job.metadata).not.toHaveProperty("youtubeAlbumStop");
        },
    );

    it.each(["approval", "another job"])(
        "keeps a transfer required by %s for both owner and admin",
        async (kind) => {
            const job = await seed(receipt);
            if (kind === "approval") await seedRequest("approved");
            else await seed({ youtubeAlbumJobId: sidecarId }, "other");
            expect(await action()).toBe("shared");
            for (const actor of [owner, admin])
                expect(await cancelDownload(job.id, actor)).toBe("shared");
            expect(provider.getAlbumDownloadJobStatus).not.toHaveBeenCalled();
            expect(provider.cancelAlbumDownload).not.toHaveBeenCalled();
            expect(await stored()).toEqual(job);
        },
    );
}

function testApprovalOverlap() {
    it("prevents approval from attaching after the stop claim commits", async () => {
        await seed(receipt);
        const request = await seedRequest();
        const results: unknown[] = [];
        jest.mocked(provider.getAlbumDownloadJobStatus).mockImplementationOnce(
            async () => {
                results.push(
                    await approveRequest(admin.id, request.id, {
                        verifiedArtistName: "Artist",
                    }),
                );
                return active;
            },
        );
        expect(await cancelDownload(jobId, owner)).toBe("cancelled");
        expect(results).toEqual([
            { kind: "conflict", reason: "cancellation_pending" },
        ]);
        const saved = await prisma.musicRequest.findUniqueOrThrow({
            where: { id: request.id },
        });
        expect(saved).toMatchObject({
            status: "pending",
            downloadJobId: null,
            reviewedById: null,
        });
        expect(
            await approveRequest(admin.id, request.id, {
                verifiedArtistName: "Artist",
            }),
        ).toMatchObject({ kind: "updated", duplicate: false });
    });
}

function testInterruptedStops() {
    it("offers a bounded manual retry after a crash during a stop", async () => {
        const youtubeAlbumStop = {
            jobId: sidecarId,
            browseId,
            attempt: "729aa82d-f65d-45e9-b163-bcbae7b81a31",
            phase: "sending",
            requestedAt: Date.now() - 20_000,
        };
        await seed({ ...receipt, youtubeAlbumStop });
        expect(await action()).toBe("retry");
        expect(await cancelDownload(jobId, owner)).toBe("cancelled");
        expect(provider.cancelAlbumDownload).toHaveBeenCalledTimes(1);
    });

    it.each(["completed", "failed"] as const)(
        "preserves %s when DELETE loses a race",
        async (status) => {
            await seed(receipt);
            jest.mocked(provider.cancelAlbumDownload).mockResolvedValueOnce({
                ...completed,
                status,
            });
            expect(await cancelDownload(jobId, owner)).toBe("finished");
            expect(await action()).toBe("finished");
            expect(await cancelDownload(jobId, owner)).toBe("finished");
            expect(provider.cancelAlbumDownload).toHaveBeenCalledTimes(1);
            expect(provider.getAlbumDownloadJobStatus).toHaveBeenCalledTimes(1);
            expect((await stored()).status).toBe("processing");
        },
    );
}

function testReservationRaces() {
    it.each(["progress", "receipt", "attempt", "contention"])(
        "rechecks the original transfer during a reservation race with %s",
        async (kind) => {
            const job = await seed(receipt);
            const reserve = albumStops.reserveAlbumStop;
            let pass = 0;
            jest.spyOn(albumStops, "reserveAlbumStop").mockImplementation(
                async (tx, snapshot, target) => {
                    pass++;
                    if (kind === "contention" || pass === 1) {
                        const replacement =
                            kind === "receipt"
                                ? { youtubeAlbumJobId: "9".repeat(32) }
                                : {};
                        await prisma.downloadJob.update({
                            where: { id: job.id },
                            data: {
                                startedAt:
                                    kind === "attempt"
                                        ? new Date(
                                              job.startedAt!.getTime() + 1000,
                                          )
                                        : job.startedAt,
                                metadata: {
                                    ...metadata,
                                    ...receipt,
                                    ...replacement,
                                    progress: pass,
                                },
                            },
                        });
                    }
                    return reserve(tx, snapshot, target);
                },
            );
            const outcome = await cancelDownload(jobId, owner);
            if (kind === "progress") {
                expect(outcome).toBe("cancelled");
                expect(provider.cancelAlbumDownload).toHaveBeenCalledTimes(1);
                expect((await stored()).metadata).toHaveProperty("progress", 1);
                return;
            }
            expect(outcome).toBe(
                kind === "contention" ? "retry" : "unavailable",
            );
            expect(pass).toBe(kind === "contention" ? 3 : 1);
            expect(provider.getAlbumDownloadJobStatus).not.toHaveBeenCalled();
            expect(provider.cancelAlbumDownload).not.toHaveBeenCalled();
            expect((await stored()).metadata).not.toHaveProperty(
                "youtubeAlbumStop",
            );
        },
    );
}

function testStopRaces() {
    it("keeps an accepted stop pending across a reload and concurrent requests", async () => {
        await seed(receipt);
        jest.mocked(provider.cancelAlbumDownload).mockResolvedValue(active);
        const results = await Promise.all([
            cancelDownload(jobId, owner),
            cancelDownload(jobId, admin),
        ]);
        expect(results).toEqual(["pending", "pending"]);
        expect(await action()).toBe("pending");
        expect(await cancelDownload(jobId, owner)).toBe("pending");
        expect(provider.cancelAlbumDownload).toHaveBeenCalledTimes(1);
        expect(await stored()).toMatchObject({
            status: "processing",
            cleared: false,
        });
        jest.mocked(provider.getAlbumDownloadJobStatus).mockResolvedValue(
            stopped,
        );
        await runWorker();
        expect((await stored()).status).toBe("cancelled");
        expect(provider.startAlbumDownload).not.toHaveBeenCalled();
    });
    it("lets completion after the stop request finish and scan once", async () => {
        await seed(receipt);
        jest.mocked(provider.cancelAlbumDownload).mockResolvedValueOnce(active);
        expect(await cancelDownload(jobId, owner)).toBe("pending");
        jest.mocked(provider.getAlbumDownloadJobStatus).mockResolvedValue(
            completed,
        );
        await runWorker();
        expect(await cancelDownload(jobId, owner)).toBe("finished");
        expect((await stored()).status).toBe("completed");
        expect(scan).toHaveBeenCalledTimes(1);
    });
    it.each(["completed", "failed", "cancelled"] as const)(
        "skips DELETE for a provider that is %s",
        async (status) => {
            await seed(receipt);
            jest.mocked(provider.getAlbumDownloadJobStatus).mockResolvedValue({
                ...completed,
                status,
            });
            expect(await cancelDownload(jobId, owner)).toBe(
                status === "cancelled" ? "cancelled" : "finished",
            );
            if (status !== "cancelled") {
                expect(await action()).toBe("finished");
                expect(await cancelDownload(jobId, admin)).toBe("finished");
                expect(
                    provider.getAlbumDownloadJobStatus,
                ).toHaveBeenCalledTimes(1);
            }
            expect(provider.cancelAlbumDownload).not.toHaveBeenCalled();
            await runWorker();
            expect((await stored()).status).toBe(status);
        },
    );
}

function testStopFailures() {
    it.each(["status", "delete"])(
        "shows an explicit retry after a failed %s without persisting peer errors",
        async (step) => {
            await seed(receipt);
            const method =
                step === "status"
                    ? provider.getAlbumDownloadJobStatus
                    : provider.cancelAlbumDownload;
            jest.mocked(method).mockRejectedValueOnce(
                new Error("private peer response"),
            );
            expect(await cancelDownload(jobId, owner)).toBe("retry");
            expect(await action()).toBe("retry");
            expect(await stored()).toMatchObject({
                status: "processing",
                cleared: false,
            });
            expect(JSON.stringify(await stored())).not.toContain(
                "private peer response",
            );
            expect(provider.cancelAlbumDownload).toHaveBeenCalledTimes(
                step === "status" ? 0 : 1,
            );
            expect(await cancelDownload(jobId, owner)).toBe("cancelled");
        },
    );
}

function testLateStops() {
    it("blocks a stale DELETE if the original job finished during the status check", async () => {
        await seed(receipt);
        jest.mocked(provider.getAlbumDownloadJobStatus).mockImplementationOnce(
            async () => {
                await prisma.downloadJob.update({
                    where: { id: jobId },
                    data: { status: "completed" },
                });
                return active;
            },
        );
        expect(await cancelDownload(jobId, owner)).toBe("finished");
        expect(provider.cancelAlbumDownload).not.toHaveBeenCalled();
        expect((await stored()).status).toBe("completed");
    });
    it("preserves a replacement receipt when a late cancellation reply arrives", async () => {
        await seed(receipt);
        const replacement = { ...receipt, youtubeAlbumJobId: "9".repeat(32) };
        jest.mocked(provider.cancelAlbumDownload).mockImplementationOnce(
            async () => {
                await prisma.downloadJob.update({
                    where: { id: jobId },
                    data: { metadata: { ...metadata, ...replacement } },
                });
                return stopped;
            },
        );
        expect(await cancelDownload(jobId, owner)).toBe("unavailable");
        expect(await stored()).toMatchObject({
            status: "processing",
            metadata: replacement,
            cleared: false,
        });
    });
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
            return [
                {
                    browseId,
                    title: "Album",
                    artists: ["Artist"],
                    releaseKind: "album",
                },
            ];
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
    const completion = { status: "completed" };
    const partial = { status: "failed", metadata: { partial: true } };
    it.each([
        { phase: "search", write: 1, saved: { status: "processing" } },
        {
            phase: "reservation",
            write: 2,
            saved: { metadata: { youtubeAlbumBrowseId: browseId } },
        },
        { phase: "receipt", write: 3, saved: { metadata: receipt } },
        { phase: "completion", write: 4, saved: completion },
        {
            phase: "partial result",
            write: 4,
            saved: partial,
            expectedTracks: 3,
        },
        {
            phase: "last completion attempt",
            write: 4,
            saved: completion,
            retry: true,
        },
        {
            phase: "last partial attempt",
            write: 4,
            saved: partial,
            expectedTracks: 3,
            retry: true,
        },
    ])(
        "confirms the $phase write when the connection drops after commit",
        async ({ write, saved, expectedTracks = 2, retry = false }) => {
            await seed({ currentSource: null, expectedTracks });
            const original = prisma.downloadJob.updateMany.bind(
                prisma.downloadJob,
            );
            const delegate: {
                updateMany: (
                    args: Prisma.DownloadJobUpdateManyArgs,
                ) => Promise<Prisma.BatchPayload>;
            } = prisma.downloadJob;
            let attempts = 0;
            let interrupted:
                Prisma.DownloadJobUpdateManyArgs["data"] | undefined;
            const commit = async (args: Prisma.DownloadJobUpdateManyArgs) => {
                attempts++;
                if (retry && attempts === write)
                    throw new Error("Connection reset");
                const result = await original(args);
                if (result.count === 1 && attempts === write + Number(retry)) {
                    interrupted = args.data;
                    throw new Error("Connection reset");
                }
                return result;
            };
            jest.spyOn(delegate, "updateMany").mockImplementation(commit);
            await runWorker();
            expect(interrupted).toMatchObject(saved);
            expect(provider.startAlbumDownload).toHaveBeenCalledTimes(1);
            const status = expectedTracks === 2 ? "completed" : "failed";
            expect(await stored()).toMatchObject({ status, metadata: receipt });
            expect(scan).toHaveBeenCalledTimes(1);
        },
    );
}

async function failQueueJob(error: unknown) {
    const job = { data: { jobId } } as Parameters<
        typeof finalizeAlbumDownloadQueueFailure
    >[0];
    await finalizeAlbumDownloadQueueFailure(job, error, "failed");
}

function testQueueRecovery() {
    it("keeps the receipt when the last Bull attempt cannot persist progress", async () => {
        await seed(receipt);
        const outage = jest
            .spyOn(prisma.downloadJob, "updateMany")
            .mockRejectedValue(new Error("simulated storage outage"));
        const failure: unknown = await runWorker().catch(
            (error: unknown) => error,
        );
        outage.mockRestore();
        expect(failure).toBeInstanceOf(AlbumPersistenceError);
        await failQueueJob(failure);
        expect(await stored()).toMatchObject({
            status: "processing",
            metadata: receipt,
        });
        expect(provider.startAlbumDownload).not.toHaveBeenCalled();
    });

    it.each([
        { youtubeAlbumBrowseId: browseId },
        { currentSource: "tidal", tidalAlbumId: 42 },
    ])(
        "preserves the submission grace period for %j after a queue failure",
        async (identity) => {
            await seed({
                ...identity,
                albumSubmittedAt: new Date().toISOString(),
            });
            await failQueueJob(new Error("lost reply"));
            await recoverUnqueuedAlbumDownloads(
                new Date(Date.now() + 10 * 60_000),
            );
            expect((await stored()).status).toBe("processing");
            expect(albumDownloadQueue.add).not.toHaveBeenCalled();
        },
    );

    it.each(["missing", "completed", "failed"])(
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
            expect(remove).toHaveBeenCalledTimes(state === "missing" ? 0 : 1);
            await runWorker();
            expect(provider.getAlbumDownloadJobStatus).toHaveBeenCalledTimes(1);
            expect((await stored()).status).toBe("completed");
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
        await prisma.user.createMany({
            data: [userId, "operator", "listener"].map((id) => ({
                id,
                username: id,
            })),
        });
    });
    beforeEach(() => {
        (albumDownloadQueue.getJob as jest.Mock)
            .mockReset()
            .mockResolvedValue(null);
        mockProvider();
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
    describe("active transfers", () => {
        beforeEach(mockStop);
        describe("stop authorization", testStopAuthorization);
        describe("interrupted stops", testInterruptedStops);
        describe("reservation races", testReservationRaces);
        describe("shared transfers", testSharedTransfers);
        describe("stop races", testStopRaces);
        describe("stop failures", testStopFailures);
        describe("invalid transfers", testInvalidStops);
        describe("stop approvals", testApprovalOverlap);
        describe("late stops", testLateStops);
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
