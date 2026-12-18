import express from "express";
import type { Client } from "pg";
import request from "supertest";
import { prisma } from "../src/utils/db";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

import {
    handleCreatePlaylist,
    handleDeletePlaylist,
    handleUpdatePlaylist,
} from "../src/routes/subsonic/playlists";

const integrationUrl = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres =
    integrationUrl && databaseName ? describe : describe.skip;
const app = express();
app.use("/:listener", (req, _res, next) => {
    Object.assign(req, { user: { id: req.params.listener } });
    next();
});
app.get("/:listener/createPlaylist", handleCreatePlaylist);
app.get("/:listener/deletePlaylist", handleDeletePlaylist);
app.get("/:listener/updatePlaylist", handleUpdatePlaylist);

describeWithPostgres("Subsonic playlist row ownership", () => {
    let admin: Client | undefined;
    beforeAll(async () => {
        const url = process.env.DATABASE_URL;
        if (!integrationUrl || !databaseName || !url)
            throw new Error("Missing PostgreSQL integration environment");
        admin = await createScaleDatabase(integrationUrl, databaseName);
        await applyScaleMigrations(url);
        await prisma.user.createMany({
            data: ["owner", "other"].map((id) => ({ id, username: id })),
        });
    });
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && databaseName) await dropScaleDatabase(admin, databaseName);
    });

    it.each(["createPlaylist", "updatePlaylist"])(
        "restricts %s on an existing playlist to its owner",
        async (method) => {
            const { id } = await prisma.playlist.create({
                data: { userId: "owner", name: "Original" },
            });
            const query = {
                f: "json",
                playlistId: `pl-${id}`,
                name: "Renamed",
            };
            const foreign = await request(app)
                .get(`/other/${method}`)
                .query(query)
                .expect(200);
            expect(foreign.body["subsonic-response"]).toMatchObject({
                status: "failed",
                error: { code: 50 },
            });
            expect(
                await prisma.playlist.findUniqueOrThrow({ where: { id } }),
            ).toMatchObject({ name: "Original" });

            const owner = await request(app)
                .get(`/owner/${method}`)
                .query(query)
                .expect(200);
            expect(owner.body["subsonic-response"].status).toBe("ok");
            expect(
                await prisma.playlist.findUniqueOrThrow({ where: { id } }),
            ).toMatchObject({ name: "Renamed" });
        },
    );

    it("restricts deletePlaylist to the owner", async () => {
        const { id } = await prisma.playlist.create({
            data: { userId: "owner", name: "Original" },
        });
        const query = { f: "json", id: `pl-${id}` };
        const foreign = await request(app)
            .get("/other/deletePlaylist")
            .query(query)
            .expect(200);
        expect(foreign.body["subsonic-response"]).toMatchObject({
            status: "failed",
            error: { code: 50 },
        });
        expect(
            await prisma.playlist.findUnique({ where: { id } }),
        ).not.toBeNull();

        const owner = await request(app)
            .get("/owner/deletePlaylist")
            .query(query)
            .expect(200);
        expect(owner.body["subsonic-response"].status).toBe("ok");
        expect(await prisma.playlist.findUnique({ where: { id } })).toBeNull();
    });
});
