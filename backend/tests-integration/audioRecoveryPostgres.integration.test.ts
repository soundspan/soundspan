import type { Client } from "pg";
import { prisma } from "../src/utils/db";
import { audioAnalysisCleanupService as cleanup } from "../src/services/audioAnalysisCleanup";
import { enrichmentFailureService } from "../src/services/enrichmentFailureService";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

const url = process.env.INTEGRATION_DATABASE_URL;
const db = process.env.VIBE_INTEGRATION_DATABASE;
const suite = url && db ? describe : describe.skip;

suite("stale audio claim transitions", () => {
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
                rgMbid: "album",
                title: "Album",
                artistId: "artist",
                primaryType: "Album",
            },
        });
    });
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && db) await dropScaleDatabase(admin, db);
    });
    beforeEach(async () => {
        await prisma.track.deleteMany();
        await prisma.track.create({
            data: {
                id: "a",
                albumId: "album",
                title: "Song",
                trackNo: 1,
                duration: 10,
                fileModified: new Date(0),
                fileSize: 1,
                analysisStartedAt: new Date(0),
                analysisStatus: "processing",
                analysisRetryCount: 2,
            },
        });
    });
    afterEach(() => {
        jest.restoreAllMocks();
    });

    it.each(["completed", "processing"])(
        "respects a newer %s state after selection",
        async (analysisStatus) => {
            const stale = await prisma.track.findMany({
                include: { album: { include: { artist: true } } },
            });
            await prisma.track.update({
                where: { id: "a" },
                data: {
                    analysisStatus,
                    analysisStartedAt:
                        analysisStatus === "completed" ? null : new Date(),
                },
            });
            jest.spyOn(prisma.track, "findMany").mockResolvedValueOnce(stale);
            const result = await cleanup.cleanupStaleProcessing();
            expect(result.permanentlyFailed).toBe(0);
            expect(
                await prisma.track.findUnique({ where: { id: "a" } }),
            ).toMatchObject({ analysisStatus, analysisRetryCount: 2 });
            expect(await prisma.enrichmentFailure.count()).toBe(0);
        },
    );
    it("rolls the terminal transition back if the failure cannot be saved", async () => {
        jest.spyOn(
            enrichmentFailureService,
            "recordFailure",
        ).mockRejectedValueOnce(new Error("offline"));
        await expect(cleanup.cleanupStaleProcessing()).rejects.toThrow(
            "offline",
        );
        expect(
            await prisma.track.findUnique({ where: { id: "a" } }),
        ).toMatchObject({
            analysisStatus: "processing",
            analysisRetryCount: 2,
        });
    });
    it("allows one cleanup to win a race for a terminal claim", async () => {
        const results = await Promise.all([
            cleanup.cleanupStaleProcessing(),
            cleanup.cleanupStaleProcessing(),
        ]);
        expect(results.map((r) => r.permanentlyFailed).sort()).toEqual([0, 1]);
        expect(await prisma.enrichmentFailure.findMany()).toMatchObject([
            { entityId: "a", resolved: false, retryCount: 1 },
        ]);
    });
});
