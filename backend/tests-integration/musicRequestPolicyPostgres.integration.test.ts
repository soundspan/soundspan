import type { Client } from "pg";
import { config } from "../src/config";
import { MusicRequestServiceError } from "../src/services/musicRequestService";
import { submitRequest } from "../src/services/musicRequestSubmission";
import { prisma } from "../src/utils/db";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

// The artist-name lookup asks Last.fm, which this suite must not reach.
jest.mock("../src/services/musicData/artistNames", () => ({
    getArtistCorrection: async () => null,
}));

const integrationUrl = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres =
    integrationUrl && databaseName ? describe : describe.skip;

const OLDEST_ADMIN = "admin-oldest";
const LISTENER = "listener-1";
const OTHER_LISTENER = "listener-2";
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DAILY_CAP = config.requests.dailyCapPerUser;

function albumInput(index: number) {
    return {
        artistName: "The National",
        albumTitle: `Album ${index}`,
        rgMbid: `4f9d25d1-32c2-4093-83a5-${String(index).padStart(12, "0")}`,
    };
}

function submit(index: number, userId = LISTENER) {
    return submitRequest(userId, albumInput(index));
}

function setPolicy(data: {
    requestAutoApprove?: boolean;
    requestOpenLimit?: number | null;
    requestWeeklyLimit?: number | null;
}) {
    return prisma.user.update({ where: { id: LISTENER }, data });
}

function seedRequest(index: number, fields: Record<string, unknown> = {}) {
    return prisma.musicRequest.create({
        data: {
            userId: LISTENER,
            ...albumInput(index),
            status: "fulfilled",
            ...fields,
        },
    });
}

/** Submit many different albums at once and list the codes of the refusals. */
async function submitTogether(count: number): Promise<string[]> {
    const results = await Promise.allSettled(
        Array.from({ length: count }, (_, index) => submit(index + 1)),
    );
    return results.flatMap((result) => {
        if (result.status === "fulfilled") return [];
        if (result.reason instanceof MusicRequestServiceError)
            return [result.reason.code];
        throw result.reason;
    });
}

function limitTests() {
    it.each([
        ["daily_cap", {}],
        ["weekly_cap", { requestWeeklyLimit: 2 }],
        ["open_cap", { requestOpenLimit: 2 }],
    ])("never exceeds the %s with parallel requests", async (code, policy) => {
        config.requests.dailyCapPerUser = 2;
        await setPolicy(policy);

        await expect(submitTogether(5)).resolves.toEqual([code, code, code]);
        await expect(prisma.musicRequest.count()).resolves.toBe(2);
    });

    it("lets a weekly limit replace the daily cap for that user only", async () => {
        config.requests.dailyCapPerUser = 1;
        await setPolicy({ requestWeeklyLimit: 3 });

        await submit(1);
        await submit(2);
        await submit(3);
        await expect(submit(4)).rejects.toMatchObject({ code: "weekly_cap" });

        await submit(5, OTHER_LISTENER);
        await expect(submit(6, OTHER_LISTENER)).rejects.toMatchObject({
            code: "daily_cap",
        });
    });

    it("counts seven rolling days of the user's own requests", async () => {
        await setPolicy({ requestWeeklyLimit: 2 });
        await seedRequest(1, { createdAt: new Date(Date.now() - 6 * DAY_MS) });
        await seedRequest(2, { createdAt: new Date(Date.now() - 8 * DAY_MS) });
        await seedRequest(3, { origin: "play", type: "track" });
        await seedRequest(4, { userId: OTHER_LISTENER });

        await submit(5);
        await expect(submit(6)).rejects.toMatchObject({ code: "weekly_cap" });
    });

    it("counts only pending and approved requests as open", async () => {
        await setPolicy({ requestOpenLimit: 2 });
        for (const [index, status] of [
            "approved",
            "fulfilled",
            "denied",
            "failed",
            "cancelled",
        ].entries())
            await seedRequest(index + 1, { status });

        await submit(10);
        await expect(submit(11)).rejects.toMatchObject({ code: "open_cap" });
    });
}

function autoApprovalTests() {
    it("creates one approved request and one job owned by the oldest admin", async () => {
        await setPolicy({ requestAutoApprove: true });

        const { request, dispatch } = await submit(1);

        const [job] = await prisma.downloadJob.findMany();
        expect(job).toMatchObject({
            userId: OLDEST_ADMIN,
            type: "album",
            targetMbid: albumInput(1).rgMbid,
            status: "pending",
        });
        expect(request).toMatchObject({
            userId: LISTENER,
            status: "approved",
            reviewedById: null,
            downloadJobId: job.id,
        });
        expect(request.reviewedAt).toBeInstanceOf(Date);
        expect(dispatch).toMatchObject({ type: "album", jobId: job.id });
        await expect(prisma.notification.count()).resolves.toBe(0);
    });

    it("keeps the limit when automatic requests arrive together", async () => {
        await setPolicy({ requestAutoApprove: true, requestOpenLimit: 2 });

        await expect(submitTogether(5)).resolves.toEqual([
            "open_cap",
            "open_cap",
            "open_cap",
        ]);
        await expect(prisma.downloadJob.count()).resolves.toBe(2);
    });

    it("leaves the request of any other user in the queue", async () => {
        await setPolicy({ requestAutoApprove: true });

        const { request, dispatch } = await submit(1, OTHER_LISTENER);

        expect(request.status).toBe("pending");
        expect(dispatch).toBeNull();
        await expect(prisma.downloadJob.count()).resolves.toBe(0);
        await expect(
            prisma.notification.findMany({ select: { type: true } }),
        ).resolves.toEqual([
            { type: "request_submitted" },
            { type: "request_submitted" },
        ]);
    });

    it("asks an admin about an album that the library holds without its id", async () => {
        await setPolicy({ requestAutoApprove: true });
        const artist = await prisma.artist.create({
            data: {
                mbid: "temp-artist",
                name: "The National",
                normalizedName: "the national",
            },
        });
        await prisma.album.create({
            data: {
                rgMbid: "temp-album",
                artistId: artist.id,
                title: "Album 1 (Deluxe Edition)",
                primaryType: "Album",
                location: "LIBRARY",
                tracks: {
                    create: {
                        title: "Song",
                        trackNo: 1,
                        duration: 200,
                        filePath: "The National/Album 1/01.flac",
                        fileModified: new Date(),
                        fileSize: 1,
                    },
                },
            },
        });

        await expect(submit(1)).resolves.toMatchObject({
            request: { status: "pending" },
            dispatch: null,
        });
        await expect(submit(2)).resolves.toMatchObject({
            request: { status: "approved" },
        });
    });
}

describeWithPostgres("music request policy on PostgreSQL", () => {
    let admin: Client;

    beforeAll(async () => {
        admin = await createScaleDatabase(integrationUrl!, databaseName!);
        await applyScaleMigrations(process.env.DATABASE_URL!);
    }, 180_000);

    afterAll(async () => {
        await prisma.$disconnect();
        if (admin) await dropScaleDatabase(admin, databaseName!);
    });

    beforeEach(async () => {
        config.requests.dailyCapPerUser = DEFAULT_DAILY_CAP;
        await prisma.artist.deleteMany();
        await prisma.user.deleteMany();
        await prisma.user.createMany({
            data: [
                { id: "admin-newer", role: "admin", createdAt: new Date(2) },
                { id: OLDEST_ADMIN, role: "admin", createdAt: new Date(1) },
                { id: LISTENER },
                { id: OTHER_LISTENER },
            ].map((user) => ({ ...user, username: user.id })),
        });
    });

    describe("limits", limitTests);
    describe("automatic approval", autoApprovalTests);
});
