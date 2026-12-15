jest.mock("../src/services/lastfm", () => ({
    lastFmService: { getArtistCorrection: jest.fn() },
}));
jest.mock("../src/utils/systemSettings", () => ({
    getSystemSettings: async () => ({ musicPath: "/music" }),
}));
jest.mock("../src/services/notificationService", () => ({
    buildRequestNotificationMetadata: () => ({}),
    notificationService: { notifyRequestApproved: jest.fn() },
}));
jest.mock("../src/metrics", () => ({ recordMusicRequestAction: jest.fn() }));
jest.mock("../src/services/albumDownloadQueueService", () => ({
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

import { setTimeout as delay } from "node:timers/promises";
import type { Job } from "bull";
import { processArtistDownloadExpansion } from "../src/workers/processors/artistDownloadExpansionProcessor";
import { enqueueAlbumDownloadInBackground } from "../src/services/albumDownloadQueueService";

import {
    cancelDownload,
    finishManualDownload,
} from "../src/services/download/cancellation";
import { approveRequest } from "../src/services/musicRequestService";
import type { Client } from "pg";
import { prisma } from "../src/utils/db";
import {
    completeActiveDownloads,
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

async function seedDownload(id: string, status = "pending", type = "album") {
    return prisma.downloadJob.create({
        data: {
            id,
            status,
            type,
            userId,
            targetMbid: id + "-target",
            subject: id,
            metadata: {
                queuedVia:
                    type === "album"
                        ? "album-download-queue"
                        : "artist-download-expansion",
            },
        },
    });
}

describeWithPostgres("durable download lifecycle", () => {
    let admin: Client | undefined;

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
            const job = await seedDownload("job", "pending", type);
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
            const saved = await prisma.downloadJob.findUniqueOrThrow({
                where: { id: job.id },
            });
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
        const saved = await prisma.downloadJob.findUniqueOrThrow({
            where: { id: job.id },
        });
        expect(saved).toMatchObject({ status: "cancelled", startedAt: null });
    });

    it("only returns actual transitions to completion after a competing write", async () => {
        const jobs = await Promise.all(
            ["pending", "processing", "failed", "exhausted", "cancelled"].map(
                (status) => seedDownload(status, status),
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
        const persisted = await prisma.downloadJob.findUniqueOrThrow({
            where: { id: job.id },
        });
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
        const row = await prisma.downloadJob.findUniqueOrThrow({
            where: { id: job.id },
        });
        expect(row.status).toBe("pending");
        await expect(cancelDownload(job.id, operator)).resolves.toBe(
            "cancelled",
        );
    });

    it.each(["artist", "album"])(
        "only one side wins the %s start race",
        async (type) => {
            const job = await seedDownload("racing", "pending", type);
            const [cancelled, started] = await Promise.all([
                cancelDownload(job.id, owner),
                markDownloadAttemptStarted(job),
            ]);
            const row = await prisma.downloadJob.findUniqueOrThrow({
                where: { id: job.id },
            });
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
        const row = await prisma.downloadJob.findUniqueOrThrow({
            where: { id: job.id },
        });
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
        const row = await prisma.downloadJob.findUniqueOrThrow({
            where: { id: job.id },
        });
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
        const linked = await prisma.downloadJob.findUniqueOrThrow({
            where: { id: saved.downloadJobId! },
        });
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
        const child = await seedDownload("child");
        const parent = await seedDownload("artist", "pending", "artist");
        const metadata = {
            queuedVia: "album-download-queue",
            batchId: "batch-1",
        };
        await prisma.downloadJob.update({
            where: { id: child.id },
            data: { metadata },
        });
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
        const job = await seedDownload("auto", "processing");
        await prisma.downloadJob.update({
            where: { id: job.id },
            data: {
                lidarrRef: "exact",
                metadata: { source: "lidarr-auto-grab" },
            },
        });
        await expect(cancelDownload(job.id, owner)).resolves.toBe("lidarr");
        await expect(cancelDownload(job.id, operator)).resolves.toBe("lidarr");
        const saved = await prisma.downloadJob.findUniqueOrThrow({
            where: { id: job.id },
        });
        expect(saved).toMatchObject({
            status: "processing",
            lidarrRef: "exact",
            cleared: false,
        });
    });
});
