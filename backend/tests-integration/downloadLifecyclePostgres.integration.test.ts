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
        await prisma.user.create({ data: { id: userId, username: userId } });
    });

    afterEach(async () => {
        await prisma.downloadJob.deleteMany({ where: { userId } });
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
});
