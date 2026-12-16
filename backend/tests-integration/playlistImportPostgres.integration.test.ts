import type { Client } from "pg";
import { prisma } from "../src/utils/db";
import { genericImportJobRunner as runner } from "../src/services/genericImportJobRunner";
import { importJobStore } from "../src/services/importJobStore";
import { playlistImportService as service } from "../src/services/playlistImportService";
import { buildPlaylistPreview } from "../src/services/playlistImportPreview";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

jest.mock("../src/workers/queues", () => ({ genericImportQueue: {} }));
jest.mock("../src/services/spotify", () => ({}));
jest.mock("../src/services/deezer", () => ({}));
jest.mock("../src/services/youtubeMusic", () => ({}));
jest.mock("../src/services/youtubeMusicCredentials", () => ({}));
jest.mock("../src/services/tidalStreaming", () => ({}));
jest.mock("../src/services/remoteProviders/adapters", () => ({}));
jest.mock("../src/services/trackMappingService", () => ({
    trackMappingService: { createMapping: jest.fn() },
}));
jest.mock("../src/utils/logger", () => ({
    logger: {
        child: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
    },
}));

const url = process.env.INTEGRATION_DATABASE_URL;
const db = process.env.VIBE_INTEGRATION_DATABASE;
const suite = url && db ? describe : describe.skip;
const track = {
    id: "track",
    videoId: "track",
    title: "Title",
    artist: "Artist",
    album: "Album",
    duration: 120,
};

const otherTrack = {
    ...track,
    id: "new-track",
    videoId: "new-video",
    title: "Replacement",
};
function previewFor(item: typeof track) {
    return buildPlaylistPreview("Mixtape", [
        {
            index: 0,
            artist: item.artist,
            title: item.title,
            source: "youtube",
            trackYtMusicId: item.id,
            confidence: 100,
        },
    ]);
}

async function queueImport(userId: string, requestedPlaylistName?: string) {
    await prisma.user.create({ data: { id: userId, username: userId } });
    const preview = previewFor(track);
    jest.spyOn(service, "previewImport").mockResolvedValue(preview);
    return importJobStore.createJob({
        userId,
        sourceType: "youtube",
        sourceId: "source",
        sourceUrl: "https://example.invalid/",
        playlistName: preview.playlistName,
        requestedPlaylistName,
        summary: buildPlaylistPreview("Mixtape", []).summary,
    });
}

async function expectSinglePlaylist(
    job: { id: string; userId: string; requestedPlaylistName: string | null },
    item = track,
) {
    const saved = await importJobStore.getJob(job.id);
    expect(saved).toMatchObject({
        status: "completed",
        progress: 100,
        summary: { total: 1, youtube: 1 },
        resolvedTracks: [{ trackYtMusicId: item.id }],
    });
    expect(
        await prisma.playlist.findMany({
            where: { userId: job.userId },
            select: {
                id: true,
                name: true,
                items: { select: { trackYtMusicId: true } },
            },
        }),
    ).toEqual([
        {
            id: saved?.createdPlaylistId,
            name: job.requestedPlaylistName ?? "Mixtape",
            items: [{ trackYtMusicId: item.id }],
        },
    ]);
}

function testCancellation() {
    it("acknowledges a queued cancellation without resolving a playlist", async () => {
        const job = await queueImport("cancel-first");
        await importJobStore.requestCancellation(job.id, job.userId);
        await runner.runJob(job.id);
        expect(service.previewImport).not.toHaveBeenCalled();
        expect((await importJobStore.getJob(job.id))?.status).toBe("cancelled");
    });
    it("keeps cancellation and failures from overwriting the completed result", async () => {
        const job = await queueImport("completed");
        expect(
            await importJobStore.requestCancellation(job.id, "other"),
        ).toBeNull();
        await runner.runJob(job.id);
        expect(
            await importJobStore.requestCancellation(job.id, job.userId),
        ).toBeNull();
        await runner.finalizeQueueFailure(job.id, new Error("stale event"));
        await expectSinglePlaylist(job);
    });

    it.each(["resolves", "rejects"])(
        "stops a cancelled import when resolution %s",
        async (result) => {
            const job = await queueImport("early-cancellation-" + result);
            jest.spyOn(service, "previewImport").mockImplementationOnce(
                async () => {
                    await importJobStore.requestCancellation(
                        job.id,
                        job.userId,
                    );
                    if (result === "rejects")
                        throw new Error("provider failed");
                    return buildPlaylistPreview("Mixtape", []);
                },
            );
            await runner.runJob(job.id);
            expect(await importJobStore.getJob(job.id)).toMatchObject({
                status: "cancelled",
                error: "Cancelled by user",
            });
            expect(
                await prisma.playlist.count({ where: { userId: job.userId } }),
            ).toBe(0);
        },
    );

    it("reports a cancellation that arrived after creation started", async () => {
        const job = await queueImport("late-cancellation");
        const write = service.importPlaylist.bind(service);
        jest.spyOn(service, "importPlaylist").mockImplementationOnce(
            async (...args) => {
                const saved = await importJobStore.requestCancellation(
                    job.id,
                    job.userId,
                );
                expect(saved).toMatchObject({
                    status: "cancelling",
                    progress: 70,
                    summary: { total: 1 },
                    resolvedTracks: [{ trackYtMusicId: track.id }],
                });
                return write(...args);
            },
        );
        await runner.runJob(job.id, { retryFailures: true });
        await expectSinglePlaylist(job);
        expect((await importJobStore.getJob(job.id))?.error).toBe(
            "Cancellation requested after playlist creation completed",
        );
    });
}

function testSupersededAttempts() {
    it.each([
        {
            name: "late cancellation",
            item: otherTrack,
            cancel: true,
            fail: false,
        },
        { name: "stale failure", item: otherTrack, cancel: false, fail: true },
        {
            name: "failure after cancellation",
            item: otherTrack,
            cancel: true,
            fail: true,
        },
        {
            name: "same tracks after cancellation",
            item: track,
            cancel: true,
            fail: false,
        },
    ])(
        "keeps the winning preview on $name",
        async ({ name, item, cancel, fail }) => {
            const job = await queueImport(name);
            const write = service.importPlaylist.bind(service);
            const next = previewFor(item);
            let completeRetry: (() => Promise<unknown>) | undefined;
            jest.spyOn(service, "importPlaylist").mockImplementationOnce(
                async (...args) => {
                    const second = await importJobStore.startResolution(job.id);
                    if (!second) throw new Error("Missing recovery");
                    const revision = await importJobStore.stagePlaylist(
                        second,
                        next,
                    );
                    if (!revision) throw new Error("Missing recovery preview");
                    completeRetry = () =>
                        write(job.userId, next, undefined, revision);
                    if (cancel)
                        await importJobStore.requestCancellation(
                            job.id,
                            job.userId,
                        );
                    if (fail) throw new Error("failure on the old attempt");
                    return write(...args);
                },
            );
            await runner.runJob(job.id);
            if (!completeRetry) throw new Error("Retry was never staged");
            expect((await importJobStore.getJob(job.id))?.status).toBe(
                cancel ? "cancelling" : "creating_playlist",
            );
            await completeRetry();
            await expectSinglePlaylist(job, item);
        },
    );
}

suite("durable playlist imports", () => {
    let admin: Client | undefined;
    beforeAll(async () => {
        if (!url || !db) throw new Error("Missing disposable database");
        admin = await createScaleDatabase(url, db);
        await applyScaleMigrations(process.env.DATABASE_URL!);
        await prisma.trackYtMusic.createMany({ data: [track, otherTrack] });
    });
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && db) await dropScaleDatabase(admin, db);
    });
    afterEach(() => {
        jest.restoreAllMocks();
    });

    testCancellation();
    testSupersededAttempts();

    it("does not resume a linked playlist even if a previous worker left stale progress", async () => {
        const job = await queueImport("stale-progress");
        await runner.runJob(job.id);
        await prisma.importJob.update({
            where: { id: job.id },
            data: { status: "resolving" },
        });
        expect(
            await importJobStore.findActiveJobForSource(
                job.userId,
                job.sourceType,
                job.sourceId,
            ),
        ).toBeNull();
        await runner.runJob(job.id);
        expect(service.previewImport).toHaveBeenCalledTimes(1);
        expect(
            await prisma.playlist.count({ where: { userId: job.userId } }),
        ).toBe(1);
    });

    it("keeps one playlist after the worker loses a successful commit reply", async () => {
        const job = await queueImport("lost-reply", "Roadtrip");
        const write = service.importPlaylist.bind(service);
        jest.spyOn(service, "importPlaylist").mockImplementationOnce(
            async (...args) => {
                await write(...args);
                throw new Error("commit reply lost");
            },
        );
        await expect(
            runner.runJob(job.id, { retryFailures: true, finalAttempt: false }),
        ).rejects.toThrow("commit reply lost");
        await runner.runJob(job.id, {
            retryFailures: true,
            finalAttempt: true,
        });
        await expectSinglePlaylist(job);
        expect(service.previewImport).toHaveBeenCalledTimes(1);
    });

    it("rolls back a late worker after another attempt completes the same import", async () => {
        const job = await queueImport("overlap");
        const write = service.importPlaylist.bind(service);
        jest.spyOn(service, "importPlaylist").mockImplementationOnce(
            async (...args) => {
                await runner.runJob(job.id);
                return write(...args);
            },
        );
        await runner.runJob(job.id);
        await expectSinglePlaylist(job);
    });
});
