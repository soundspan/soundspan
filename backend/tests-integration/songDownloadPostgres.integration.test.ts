const mockBullJobs = new Map<string, { state: string }>();
const mockQueue = {
    add: jest.fn(
        async (_name: string, _data: unknown, options: { jobId: string }) => {
            mockBullJobs.set(options.jobId, { state: "waiting" });
        },
    ),
    getJob: jest.fn(async (id: string) => {
        const job = mockBullJobs.get(id);
        return (
            job && {
                getState: async () => job.state,
                remove: async () => void mockBullJobs.delete(id),
            }
        );
    }),
};
jest.mock("../src/workers/queues", () => ({ songDownloadQueue: mockQueue }));
jest.mock("../src/services/coalescedLibraryScan", () => ({
    requestCoalescedLibraryScan: jest.fn(),
}));
jest.mock("../src/utils/playlistLogger", () => ({ sessionLog: jest.fn() }));

import type { Client } from "pg";
import { retrySongDownload } from "../src/services/songDownload/adminSongDownload";
import {
    createSongDownloadJob,
    type CreateSongDownloadJobParams,
} from "../src/services/songDownload/songDownloadJobs";
import { recoverSongDownloads } from "../src/services/songDownload/songDownloadQueueService";
import { prisma } from "../src/utils/db";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

const integrationUrl = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres =
    integrationUrl && databaseName ? describe : describe.skip;
const userId = "song-owner";
const song: CreateSongDownloadJobParams = {
    userId,
    target: { provider: "tidal", trackId: 42 },
    songTitle: "Song",
    artistName: "Artist",
    albumTitle: "Album",
    automatic: true,
};

describeWithPostgres("song downloads on PostgreSQL", () => {
    let admin: Client | undefined;

    beforeAll(async () => {
        const url = process.env.DATABASE_URL;
        if (!integrationUrl || !databaseName || !url)
            throw new Error("PostgreSQL integration environment is missing");
        admin = await createScaleDatabase(integrationUrl, databaseName);
        await applyScaleMigrations(url);
        await prisma.user.createMany({
            data: [userId, "other"].map((id) => ({ id, username: id })),
        });
    });

    afterEach(async () => {
        mockBullJobs.clear();
        await prisma.musicRequest.deleteMany({});
        await prisma.downloadJob.deleteMany({});
    });

    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && databaseName) await dropScaleDatabase(admin, databaseName);
    });

    it("gives concurrent requests for one song the same job", async () => {
        const results = await Promise.all(
            [userId, "other", userId, "other", userId].map((owner) =>
                createSongDownloadJob({ ...song, userId: owner }),
            ),
        );

        expect(new Set(results.map(({ job }) => job.id)).size).toBe(1);
        expect(results.filter(({ duplicate }) => !duplicate)).toHaveLength(1);
        await expect(prisma.downloadJob.count()).resolves.toBe(1);
    });

    it("allows a new job once the earlier one has ended", async () => {
        const first = await createSongDownloadJob(song);
        await prisma.downloadJob.update({
            where: { id: first.job.id },
            data: { status: "completed" },
        });
        const second = await createSongDownloadJob(song);
        expect(second.duplicate).toBe(false);
        expect(second.job.id).not.toBe(first.job.id);
    });

    it("joins or rolls back with the caller's transaction", async () => {
        const failed = prisma.$transaction(async (tx) => {
            await createSongDownloadJob(song, tx);
            throw new Error("request rejected");
        });
        await expect(failed).rejects.toThrow("request rejected");
        await expect(prisma.downloadJob.count()).resolves.toBe(0);

        const { job } = await createSongDownloadJob(song);
        const linked = await prisma.$transaction(async (tx) => {
            const reused = await createSongDownloadJob(song, tx);
            await tx.musicRequest.create({
                data: {
                    userId,
                    type: "track",
                    origin: "play",
                    trackTitle: "Song",
                    artistName: "Artist",
                    albumTitle: "Album",
                    rgMbid: job.targetMbid,
                    downloadJobId: reused.job.id,
                },
            });
            return reused;
        });
        expect(linked).toMatchObject({ job: { id: job.id }, duplicate: true });
    });

    it("tells a racing transaction to run again, and then reuses the job", async () => {
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        let created!: () => void;
        const inserted = new Promise<void>((resolve) => (created = resolve));
        const winner = prisma.$transaction(async (tx) => {
            const result = await createSongDownloadJob(song, tx);
            created();
            await held;
            return result;
        });
        await inserted;
        const loser = prisma.$transaction((tx) =>
            createSongDownloadJob(song, tx),
        );
        const outcome = expect(loser).rejects.toMatchObject({ code: "P2002" });
        // Give the losing insert time to wait on the unique index.
        await new Promise((resolve) => setTimeout(resolve, 200));
        release();
        const { job } = await winner;
        await outcome;

        await expect(
            prisma.$transaction((tx) => createSongDownloadJob(song, tx)),
        ).resolves.toMatchObject({ duplicate: true, job: { id: job.id } });
    });

    it("keeps one open request per user and song", async () => {
        const request = (owner: string, status = "pending") =>
            prisma.musicRequest.create({
                data: {
                    userId: owner,
                    type: "track",
                    artistName: "Artist",
                    albumTitle: "Album",
                    rgMbid: "tidal:42",
                    status,
                },
            });
        await expect(request(userId)).resolves.toMatchObject({
            origin: "user",
            trackTitle: null,
        });
        await expect(request(userId)).rejects.toMatchObject({ code: "P2002" });
        await request("other");
        await request(userId, "denied");
    });

    it("saves nothing automatically until an admin turns it on", async () => {
        await expect(
            prisma.systemSettings.upsert({
                where: { id: "default" },
                create: { id: "default" },
                update: {},
            }),
        ).resolves.toMatchObject({
            saveTidalPlays: false,
            saveYoutubePlays: false,
            upgradeYoutubeSongs: true,
            savePlaysAdminId: null,
        });
    });

    it("recovers only idle song rows that Bull does not hold", async () => {
        const seed = async (trackId: number, state?: string) => {
            const { job } = await createSongDownloadJob({
                ...song,
                target: { provider: "tidal", trackId },
            });
            if (state) mockBullJobs.set(`songdl:${job.id}`, { state });
            return job.id;
        };
        const lost = await seed(1);
        const active = await seed(2, "active");
        const exhausted = await seed(3, "failed");
        await prisma.downloadJob.update({
            where: { id: active },
            data: { status: "processing" },
        });
        const pendingTrack = await prisma.downloadJob.create({
            data: {
                userId,
                subject: "Playlist track",
                type: "track",
                status: "processing",
                targetMbid: "pendingTrack:1",
                metadata: { currentSource: "soulseek" },
            },
        });
        const now = Date.now();

        await expect(recoverSongDownloads(new Date(now))).resolves.toBe(0);
        await expect(
            recoverSongDownloads(new Date(now + 6 * 60_000)),
        ).resolves.toBe(1);

        expect(mockQueue.add.mock.calls.map(([, data]) => data)).toEqual([
            { jobId: lost },
        ]);
        const rows = await prisma.downloadJob.findMany();
        const statusOf = (id: string) =>
            rows.find((row) => row.id === id)?.status;
        expect(statusOf(exhausted)).toBe("failed");
        expect(statusOf(active)).toBe("processing");
        expect(statusOf(pendingTrack.id)).toBe("processing");
    });

    it("retries a failed song as a new job and dismisses the old row", async () => {
        const { job } = await createSongDownloadJob(song);
        const failed = await prisma.downloadJob.update({
            where: { id: job.id },
            data: { status: "failed" },
        });

        const retry = await retrySongDownload(failed, userId);

        expect(retry?.jobId).not.toBe(failed.id);
        await expect(
            prisma.downloadJob.findUnique({ where: { id: failed.id } }),
        ).resolves.toMatchObject({ status: "failed", cleared: true });
        await expect(
            prisma.downloadJob.findUnique({ where: { id: retry?.jobId } }),
        ).resolves.toMatchObject({
            status: "pending",
            targetMbid: "tidal:42",
            metadata: { automatic: true, songTitle: "Song" },
        });
    });
});
