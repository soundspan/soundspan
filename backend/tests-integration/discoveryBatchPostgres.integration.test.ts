jest.mock("../src/workers/queues", () => ({ scanQueue: { add: jest.fn() } }));
jest.mock("../src/services/lidarr", () => ({
    lidarrService: { getDiscoveryArtists: jest.fn(async () => []) },
}));

import type { Client } from "pg";
import { discoverWeeklyService } from "../src/services/discoverWeekly";
import { prisma } from "../src/utils/db";
import { scanQueue } from "../src/workers/queues";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

const url = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres = url && databaseName ? describe : describe.skip;
const MINUTE_MS = 60_000;
const userId = "listener";

async function seedBatch(
    id: string,
    ageMinutes: number,
    jobStatuses: string[],
): Promise<void> {
    await prisma.discoveryBatch.create({
        data: {
            id,
            userId,
            weekStart: new Date("2026-02-16T00:00:00.000Z"),
            targetSongCount: 1,
            status: "downloading",
            createdAt: new Date(Date.now() - ageMinutes * MINUTE_MS),
            jobs: {
                create: jobStatuses.map((status, index) => ({
                    userId,
                    subject: `Artist - ${id} ${index}`,
                    type: "album",
                    targetMbid: `${id}-${index}`,
                    status,
                })),
            },
        },
    });
}

/** Run `beforeResume` in place of the minute that Lidarr gets for its import. */
function replaceImportWait(beforeResume: () => Promise<unknown>): void {
    const realSetTimeout = global.setTimeout;
    jest.spyOn(global, "setTimeout").mockImplementation(((
        callback: () => void,
        delayMs?: number,
    ) => {
        if (delayMs !== MINUTE_MS) return realSetTimeout(callback, delayMs);
        void beforeResume().then(callback);
        return undefined;
    }) as typeof setTimeout);
}

function batchStatus(id: string) {
    return prisma.discoveryBatch.findUniqueOrThrow({
        where: { id },
        select: { status: true, completedAlbums: true, failedAlbums: true },
    });
}

describeWithPostgres("discovery batch transitions", () => {
    let admin: Client | undefined;

    beforeAll(async () => {
        admin = await createScaleDatabase(url!, databaseName!);
        await applyScaleMigrations(process.env.DATABASE_URL!);
        await prisma.user.create({
            data: { id: userId, username: userId, passwordHash: "x" },
        });
    });
    afterEach(async () => {
        jest.restoreAllMocks();
        await prisma.downloadJob.deleteMany();
        await prisma.discoveryBatch.deleteMany();
        await prisma.unavailableAlbum.deleteMany();
    });
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin) await dropScaleDatabase(admin, databaseName!);
    });

    it("lets one of two waiting callers finish a batch", async () => {
        await seedBatch("shared", 10, ["completed", "failed"]);
        let waiting = 0;
        let release = () => {};
        const bothWait = new Promise<void>((resolve) => (release = resolve));
        replaceImportWait(() => {
            if (++waiting === 2) release();
            return bothWait;
        });

        await Promise.all([
            discoverWeeklyService.checkBatchCompletion("shared"),
            discoverWeeklyService.checkBatchCompletion("shared"),
        ]);

        expect(scanQueue.add).toHaveBeenCalledTimes(1);
        await expect(batchStatus("shared")).resolves.toEqual({
            status: "scanning",
            completedAlbums: 1,
            failedAlbums: 1,
        });
        await expect(
            prisma.unavailableAlbum.findMany({
                select: { attemptNumber: true },
            }),
        ).resolves.toEqual([{ attemptNumber: 1 }]);
    });

    it.each([
        ["without its slow album", ["completed", "processing"]],
        ["after a restart during the import wait", ["completed", "failed"]],
    ])("builds an overdue batch %s", async (_case, jobStatuses) => {
        await seedBatch("slow", 35, jobStatuses);
        replaceImportWait(async () => undefined);

        await expect(discoverWeeklyService.checkStuckBatches()).resolves.toBe(
            1,
        );

        expect(scanQueue.add).toHaveBeenCalledWith(
            "scan",
            expect.objectContaining({ discoveryBatchId: "slow" }),
        );
        await expect(batchStatus("slow")).resolves.toMatchObject({
            status: "scanning",
        });
    });

    it("keeps an expired batch that finished during the pass", async () => {
        await seedBatch("overdue", 35, ["completed", "processing"]);
        await seedBatch("expired", 180, ["completed"]);
        const order = await prisma.discoveryBatch.findMany({
            include: { jobs: true },
            orderBy: { createdAt: "desc" },
        });
        jest.spyOn(prisma.discoveryBatch, "findMany").mockResolvedValueOnce(
            order,
        );
        replaceImportWait(() =>
            prisma.discoveryBatch.update({
                where: { id: "expired" },
                data: { status: "completed" },
            }),
        );

        await expect(discoverWeeklyService.checkStuckBatches()).resolves.toBe(
            1,
        );

        await expect(batchStatus("expired")).resolves.toMatchObject({
            status: "completed",
        });
    });
});
