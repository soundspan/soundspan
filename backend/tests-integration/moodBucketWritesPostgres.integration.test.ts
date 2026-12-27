import type { Client } from "pg";
import type { Prisma } from "@prisma/client";
import { prisma } from "../src/utils/db";
import { moodBucketService as service } from "../src/services/moodBucketService";
import {
    startMoodBucketWorker,
    stopMoodBucketWorker,
} from "../src/workers/moodBucketWorker";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

// The claim needs Redis. This suite covers the rows that one cycle selects.
jest.mock("../src/utils/schedulerClaim", () => ({
    runWithSchedulerClaim: async (
        _key: string,
        _ttl: number,
        _name: string,
        run: () => Promise<number>,
    ) => ({ acquired: true, value: await run() }),
}));

const url = process.env.INTEGRATION_DATABASE_URL;
const db = process.env.VIBE_INTEGRATION_DATABASE;
const suite = url && db ? describe : describe.skip;
const firstAnalysis = new Date("2026-03-02T18:00:00Z");

function seedTrack(id: string, moodTags: string[]) {
    return prisma.track.create({
        data: {
            id,
            albumId: "album",
            title: "Track",
            trackNo: 1,
            duration: 12,
            fileModified: new Date(0),
            fileSize: 1,
            analysisStatus: "completed",
            analyzedAt: firstAnalysis,
            moodTags,
        },
    });
}

async function moods(trackId: string) {
    return prisma.moodBucket.findMany({
        where: { trackId },
        orderBy: { mood: "asc" },
        select: { mood: true, score: true },
    });
}

async function replaceAnalysis(id: string) {
    await prisma.track.update({
        where: { id },
        data: {
            moodTags: ["acoustic"],
            analyzedAt: new Date(firstAnalysis.getTime() + 60_000),
        },
    });
    expect(await service.assignTrackToMoods(id)).toEqual(["acoustic"]);
}

function beforeFirstCommit(probe: () => Promise<void>) {
    const run = prisma.$transaction.bind(prisma);
    const client: {
        $transaction(
            callback: (tx: Prisma.TransactionClient) => Promise<unknown>,
        ): Promise<unknown>;
    } = prisma;
    jest.spyOn(client, "$transaction").mockImplementationOnce((callback) =>
        run(async (tx) => {
            const result = await callback(tx);
            await probe();
            return result;
        }),
    );
}

suite("mood assignment transactions", () => {
    let admin: Client | undefined;
    beforeAll(async () => {
        if (!url || !db) throw new Error("Missing disposable database");
        admin = await createScaleDatabase(url, db);
        await applyScaleMigrations(process.env.DATABASE_URL!);
        await prisma.artist.create({
            data: { id: "artist", mbid: "artist", name: "Artist" },
        });
        await prisma.album.create({
            data: {
                id: "album",
                artistId: "artist",
                rgMbid: "album",
                title: "Album",
                primaryType: "Album",
            },
        });
    });
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && db) await dropScaleDatabase(admin, db);
    });
    afterEach(async () => {
        jest.restoreAllMocks();
        await prisma.track.deleteMany();
    });

    it("backfills the same known moods as a single assignment after reanalysis", async () => {
        const track = await seedTrack("a", ["happy", "party"]);
        expect(await service.assignTrackToMoods(track.id)).toEqual([
            "happy",
            "party",
        ]);
        await prisma.moodBucket.create({
            data: { trackId: track.id, mood: "other", score: 1 },
        });
        const newer = await prisma.track.update({
            where: { id: track.id },
            data: {
                moodTags: ["happy", "upbeat"],
                analyzedAt: new Date("2026-03-03T18:00:00Z"),
            },
        });
        expect(await service.backfillAllTracks(1)).toEqual({
            processed: 1,
            assigned: 1,
        });
        const backfilled = await moods(track.id);
        await service.assignTrackToMoods(track.id);
        expect(backfilled).toEqual(await moods(track.id));
        expect(backfilled).toEqual([
            { mood: "happy", score: 0.5 },
            { mood: "other", score: 1 },
        ]);
        const saved = await prisma.track.findUniqueOrThrow({
            where: { id: track.id },
        });
        expect(saved.updatedAt).toEqual(newer.updatedAt);
    });

    it.each(["assign", "backfill"])(
        "rolls back %s based on an older analysis",
        async (mode) => {
            const stale = await seedTrack("a", ["happy", "party"]);
            await prisma.track.update({
                where: { id: stale.id },
                data: {
                    moodTags: ["acoustic"],
                    analyzedAt: new Date(firstAnalysis.getTime() + 60_000),
                },
            });
            await service.assignTrackToMoods(stale.id);
            const before = await moods(stale.id);
            expect(before).toEqual([{ mood: "acoustic", score: 0.3 }]);
            if (mode === "assign") {
                jest.spyOn(prisma.track, "findUnique").mockResolvedValueOnce(
                    stale,
                );
                await expect(
                    service.assignTrackToMoods(stale.id),
                ).resolves.toEqual([]);
            } else {
                jest.spyOn(prisma.track, "findMany").mockResolvedValueOnce([
                    stale,
                ]);
                await expect(
                    service.backfillAllTracks(1),
                ).resolves.toMatchObject({ assigned: 0 });
            }
            expect(await moods(stale.id)).toEqual(before);
        },
    );

    it("leaves removed and unfinished tracks alone and handles a zero-score result", async () => {
        const zero = await seedTrack("a", []);
        await prisma.moodBucket.create({
            data: { trackId: zero.id, mood: "party", score: 1 },
        });
        await seedTrack("b", ["happy"]);
        await seedTrack("c", ["happy"]);
        await prisma.track.update({
            where: { id: "b" },
            data: { removedAt: new Date() },
        });
        await prisma.track.update({
            where: { id: "c" },
            data: { analysisStatus: "processing" },
        });
        await expect(service.assignTrackToMoods("b")).resolves.toEqual([]);
        await expect(service.backfillAllTracks(1)).resolves.toEqual({
            processed: 1,
            assigned: 0,
        });
        expect(await prisma.moodBucket.count()).toBe(0);
    });

    it("detects changed inputs even when the analysis clocks match", async () => {
        const stale = await seedTrack("a", ["party"]);
        const current = await prisma.track.update({
            where: { id: stale.id },
            data: { updatedAt: stale.updatedAt, moodTags: ["happy"] },
        });
        expect(current.updatedAt).toEqual(stale.updatedAt);
        expect(await service.assignTrackToMoods(stale.id)).toEqual(["happy"]);
        jest.spyOn(prisma.track, "findUnique").mockResolvedValueOnce(stale);
        expect(await service.assignTrackToMoods(stale.id)).toEqual([]);
        expect(await moods(stale.id)).toEqual([{ mood: "happy", score: 0.3 }]);
    });

    it("serializes disjoint assignments on a second connection until commit", async () => {
        const { id } = await seedTrack("a", ["happy"]);
        let blocked = false;
        beforeFirstCommit(async () => {
            const unlocked = await prisma.$queryRaw<{ id: string }[]>`
                SELECT id FROM "Track" WHERE id=${id}
                FOR NO KEY UPDATE SKIP LOCKED
            `;
            blocked = unlocked.length === 0;
            if (!blocked) await replaceAnalysis(id);
        });
        expect(await service.assignTrackToMoods(id)).toEqual(["happy"]);
        if (blocked) await replaceAnalysis(id);
        expect(await moods(id)).toEqual([{ mood: "acoustic", score: 0.3 }]);
        expect(blocked).toBe(true);
    });

    it("refreshes unchanged analysis after a title edit during backfill", async () => {
        const track = await seedTrack("a", ["happy"]);
        await prisma.moodBucket.create({
            data: { trackId: track.id, mood: "party", score: 1 },
        });
        await prisma.track.update({
            where: { id: track.id },
            data: {
                displayTitle: "Title",
                updatedAt: new Date(track.updatedAt.getTime() + 1_000),
            },
        });
        jest.spyOn(prisma.track, "findMany").mockResolvedValueOnce([track]);
        expect(await service.backfillAllTracks()).toEqual({
            processed: 1,
            assigned: 1,
        });
        expect(await moods(track.id)).toEqual([{ mood: "happy", score: 0.3 }]);
    });

    it("selects only finished tracks whose moods are missing or older than the analysis", async () => {
        const mood = (trackId: string, minutes: number) =>
            prisma.moodBucket.create({
                data: {
                    trackId,
                    mood: "party",
                    score: 1,
                    updatedAt: new Date(
                        firstAnalysis.getTime() + minutes * 60_000,
                    ),
                },
            });
        for (const id of ["new", "old", "current", "removed", "pending"]) {
            await seedTrack(id, ["happy"]);
        }
        await mood("old", -1);
        await mood("current", 1);
        await prisma.track.update({
            where: { id: "removed" },
            data: { removedAt: new Date() },
        });
        await prisma.track.update({
            where: { id: "pending" },
            data: { analysisStatus: "pending" },
        });
        const assign = jest.spyOn(service, "assignTrackToMoods");
        try {
            await startMoodBucketWorker();
        } finally {
            stopMoodBucketWorker();
        }
        expect(assign.mock.calls.map(([id]) => id).sort()).toEqual([
            "new",
            "old",
        ]);
        expect(await moods("current")).toEqual([{ mood: "party", score: 1 }]);
        expect(await moods("old")).toEqual([{ mood: "happy", score: 0.3 }]);
    });

    it("keeps later pages when a previously scanned track disappears", async () => {
        await seedTrack("a", ["happy"]);
        await seedTrack("b", ["happy"]);
        await seedTrack("c", ["happy"]);
        const first = prisma.track.findMany.bind(prisma.track);
        const reads: {
            findMany(...args: Parameters<typeof first>): Promise<unknown[]>;
        } = prisma.track;
        const find = jest.spyOn(reads, "findMany");
        find.mockImplementationOnce((args) =>
            first(args),
        ).mockImplementationOnce(async (args) => {
            await prisma.track.delete({ where: { id: "a" } });
            return first(args);
        });
        await service.backfillAllTracks(1);
        expect(await moods("b")).toHaveLength(1);
        expect(await moods("c")).toHaveLength(1);
    });
});
