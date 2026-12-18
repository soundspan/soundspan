import express from "express";
import type { Client } from "pg";
import request from "supertest";
import { prisma } from "../src/utils/db";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

jest.mock("../src/middleware/auth", () => ({ requireAuth: jest.fn() }));
jest.mock("../src/services/audioStreaming", () => ({
    AudioStreamingService: jest.fn(),
}));
jest.mock("../src/services/imageProxy", () => ({
    fetchExternalImage: jest.fn(),
}));
import shareLinks from "../src/routes/shareLinks";

const integrationUrl = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres =
    integrationUrl && databaseName ? describe : describe.skip;
const app = express();
app.use(shareLinks);

async function seedLink(
    token: string,
    maxPlays: number | null,
    lastStreamedAt: Date | null,
) {
    return prisma.shareLink.create({
        data: {
            token,
            userId: "owner",
            resourceType: "playlist",
            resourceId: "shared",
            maxPlays,
            playCount: lastStreamedAt ? 1 : 0,
            lastStreamedAt,
        },
    });
}

async function playCount(token: string) {
    const row = await prisma.shareLink.findUniqueOrThrow({ where: { token } });
    return row.playCount;
}

describeWithPostgres("Share link play limits", () => {
    let admin: Client | undefined;
    beforeAll(async () => {
        const url = process.env.DATABASE_URL;
        if (!integrationUrl || !databaseName || !url)
            throw new Error("Missing PostgreSQL integration environment");
        admin = await createScaleDatabase(integrationUrl, databaseName);
        await applyScaleMigrations(url);
        await prisma.user.create({ data: { id: "owner", username: "owner" } });
        await prisma.playlist.create({
            data: { id: "shared", name: "Shared", userId: "owner" },
        });
    });
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && databaseName) await dropScaleDatabase(admin, databaseName);
    });

    it.each([1, null])(
        "consumes one play across concurrent first requests with maxPlays %s",
        async (maxPlays) => {
            const token = `race-${maxPlays}`;
            await seedLink(token, maxPlays, null);
            const replies = await Promise.all(
                Array.from({ length: 10 }, () =>
                    request(app).get(`/access/${token}`),
                ),
            );
            // Later readers can join the active session. The stored counter is the invariant.
            expect(replies.some((reply) => reply.status === 200)).toBe(true);
            expect(
                replies.every((reply) => [200, 404].includes(reply.status)),
            ).toBe(true);
            expect(await playCount(token)).toBe(1);
        },
    );

    it("rejects a stale read when the last play is consumed without refreshing the session", async () => {
        const stale = await seedLink(
            "stale",
            2,
            new Date(Date.now() - 2 * 60 * 60 * 1000),
        );
        await prisma.shareLink.update({
            where: { id: stale.id },
            data: { playCount: 2 },
        });
        // Keep the session expired so only the database counter can reject the write.
        const read = jest
            .spyOn(prisma.shareLink, "findUnique")
            .mockResolvedValueOnce(stale);
        try {
            await request(app).get("/access/stale").expect(404);
            expect(read).toHaveBeenCalled();
            expect(await playCount("stale")).toBe(2);
        } finally {
            read.mockRestore();
        }
    });

    it("allows an exhausted link during its active session", async () => {
        await seedLink("active", 1, new Date());
        await request(app).get("/access/active").expect(200);
        expect(await playCount("active")).toBe(1);
    });
});
