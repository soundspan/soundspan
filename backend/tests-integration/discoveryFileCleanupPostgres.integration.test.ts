import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Prisma } from "@prisma/client";
import type { Client } from "pg";
import {
    isOwnTransfer,
    recordLidarrFailure,
    recordLidarrGrab,
} from "../src/services/download/lidarrWebhookJobs";
import { DiscoveryAlbumLifecycle } from "../src/services/discovery/discoveryAlbumLifecycle";
import { prisma } from "../src/utils/db";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

const url = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres = url && databaseName ? describe : describe.skip;

const WEEK = new Date("2026-02-16T00:00:00.000Z");
const STARTED = new Date("2026-02-17T10:00:00.000Z");
const BEFORE = "2026-02-17T09:00:00Z";
const AFTER = "2026-02-17T11:00:00Z";
const LIDARR_ALBUM = 456;

type File = { id: number; dateAdded: string };

/** A Lidarr that keeps the files of one album and records what it was asked. */
class FakeLidarr {
    files: File[] = [];
    writes: string[] = [];
    /** Path that answers with a server error. */
    broken = "";
    hasAlbum = true;
    private server!: Server;

    async start(): Promise<string> {
        this.server = createServer((request, response) => {
            const { pathname, searchParams } = new URL(
                request.url!,
                "http://lidarr",
            );
            if (request.method !== "GET") {
                const flag = searchParams.get("deleteFiles");
                this.writes.push(
                    `${request.method} ${pathname}${flag ? ` deleteFiles=${flag}` : ""}`,
                );
            }
            const status = this.hasAlbum ? 200 : 404;
            response.statusCode = pathname === this.broken ? 500 : status;
            response.setHeader("content-type", "application/json");
            response.end(
                JSON.stringify(request.method === "GET" ? this.files : {}),
            );
        });
        await new Promise<void>((resolve) =>
            this.server.listen(0, "127.0.0.1", resolve),
        );
        const { port } = this.server.address() as AddressInfo;
        return `http://127.0.0.1:${port}`;
    }

    stop(): Promise<void> {
        return new Promise((resolve) => this.server.close(() => resolve()));
    }
}

describeWithPostgres("files of a rejected discovery album", () => {
    const lidarr = new FakeLidarr();
    const lifecycle = new DiscoveryAlbumLifecycle();
    let admin: Client | undefined;
    let settings: Parameters<DiscoveryAlbumLifecycle["deleteRejectedAlbum"]>[1];

    beforeAll(async () => {
        admin = await createScaleDatabase(url!, databaseName!);
        await applyScaleMigrations(process.env.DATABASE_URL!);
        settings = {
            lidarrEnabled: true,
            lidarrUrl: await lidarr.start(),
            lidarrApiKey: "key",
        };
        await prisma.user.createMany({
            data: ["alice", "bob"].map((id) => ({
                id,
                username: id,
                passwordHash: "x",
            })),
        });
    });
    beforeEach(async () => {
        lidarr.writes = [];
        lidarr.broken = "";
        lidarr.hasAlbum = true;
        lidarr.files = [
            { id: 1, dateAdded: AFTER },
            { id: 2, dateAdded: AFTER },
        ];
        await prisma.discoveryAlbum.deleteMany();
        await prisma.musicRequest.deleteMany();
        await prisma.downloadJob.deleteMany();
        await prisma.discoveryBatch.deleteMany();
        await prisma.ownedAlbum.deleteMany();
        await prisma.artist.deleteMany();
        await prisma.artist.create({
            data: {
                id: "artist",
                name: "Artist",
                normalizedName: "artist",
                mbid: "artist-mbid",
                albums: {
                    create: {
                        id: "album",
                        title: "Album",
                        rgMbid: "rg",
                        primaryType: "Album",
                        location: "DISCOVER",
                    },
                },
            },
        });
    });
    afterAll(async () => {
        await prisma.$disconnect();
        await lidarr.stop();
        if (admin) await dropScaleDatabase(admin, databaseName!);
    });

    async function addDownload(
        userId: string,
        metadata: object = { emptyLidarrAlbumId: LIDARR_ALBUM },
    ): Promise<void> {
        await prisma.discoveryBatch.create({
            data: {
                userId,
                weekStart: WEEK,
                targetSongCount: 1,
                jobs: {
                    create: {
                        userId,
                        subject: "Artist - Album",
                        type: "album",
                        targetMbid: "rg",
                        status: "completed",
                        lidarrAlbumId: LIDARR_ALBUM,
                        createdAt: STARTED,
                        metadata,
                    },
                },
            },
        });
    }

    function addDiscovery(
        userId: string,
        catalogAlbumId: string | null,
        fields: Partial<Prisma.DiscoveryAlbumUncheckedCreateInput> = {},
    ) {
        return prisma.discoveryAlbum.create({
            data: {
                userId,
                catalogAlbumId,
                rgMbid: "rg",
                artistName: "Artist",
                albumTitle: "Album",
                lidarrAlbumId: LIDARR_ALBUM,
                weekStartDate: WEEK,
                ...fields,
            },
        });
    }

    function addRequest(status: string) {
        return prisma.musicRequest.create({
            data: {
                userId: "bob",
                artistName: "Artist",
                albumTitle: "Album",
                rgMbid: "rg",
                status,
            },
        });
    }

    async function state() {
        const album = await prisma.album.findUnique({ where: { id: "album" } });
        const rows = await prisma.discoveryAlbum.findMany({
            orderBy: { userId: "asc" },
        });
        return {
            album: album?.location ?? null,
            rows: rows.map((row) => `${row.userId}:${row.status}`),
        };
    }

    const REMOVED = [
        "PUT /api/v1/album/monitor",
        "DELETE /api/v1/trackFile/1",
        "DELETE /api/v1/trackFile/2",
        `DELETE /api/v1/album/${LIDARR_ALBUM} deleteFiles=false`,
    ];

    it("deletes exactly the files that the discovery downloaded", async () => {
        await addDownload("alice");
        const album = await addDiscovery("alice", "album");

        await expect(
            lifecycle.deleteRejectedAlbum(album, settings),
        ).resolves.toBe(true);

        expect(lidarr.writes).toEqual(REMOVED);
        await expect(state()).resolves.toEqual({
            album: null,
            rows: ["alice:DELETED"],
        });
    });

    it.each<[string, () => Promise<unknown>]>([
        [
            "one file is older than the download",
            async () => {
                await addDownload("alice");
                lidarr.files[1].dateAdded = BEFORE;
            },
        ],
        [
            "the download did not find the album empty",
            () => addDownload("alice", {}),
        ],
        ["no download is known", async () => undefined],
        [
            "somebody liked it under another identity",
            async () => {
                await addDownload("alice");
                await addDiscovery("bob", null, {
                    rgMbid: "rg-deluxe",
                    status: "LIKED",
                });
            },
        ],
        ...["pending", "approved", "fulfilled"].map(
            (status): [string, () => Promise<unknown>] => [
                `bob has a ${status} request for it`,
                async () => {
                    await addDownload("alice");
                    await addRequest(status);
                },
            ],
        ),
        [
            "a new request waits and Lidarr has no file",
            async () => {
                await addDownload("alice");
                await addRequest("pending");
                lidarr.files = [];
            },
        ],
        [
            "a new request has no Lidarr album yet",
            async () => {
                await addDownload("alice");
                await prisma.downloadJob.create({
                    data: {
                        userId: "bob",
                        subject: "Artist - Album",
                        type: "album",
                        targetMbid: "rg",
                        status: "pending",
                    },
                });
            },
        ],
        [
            "somebody requested the album for the library",
            async () => {
                await addDownload("alice");
                await prisma.downloadJob.create({
                    data: {
                        userId: "bob",
                        subject: "Artist - Album",
                        type: "album",
                        targetMbid: "rg",
                        status: "completed",
                        lidarrAlbumId: LIDARR_ALBUM,
                    },
                });
            },
        ],
    ])("keeps every file and the album when %s", async (_case, arrange) => {
        await arrange();
        const album = await addDiscovery("alice", "album");

        await expect(
            lifecycle.deleteRejectedAlbum(album, settings),
        ).resolves.toBe(false);

        expect(lidarr.writes).toEqual([]);
        const { album: location, rows } = await state();
        expect(location).toBe("LIBRARY");
        expect(rows).toContain("alice:DELETED");
        await expect(
            prisma.ownedAlbum.findFirst({ select: { source: true } }),
        ).resolves.toEqual({ source: "native_scan" });
    });

    it("does not count a denied request", async () => {
        await addDownload("alice");
        await addRequest("denied");
        const album = await addDiscovery("alice", "album");

        await lifecycle.deleteRejectedAlbum(album, settings);

        expect(lidarr.writes).toEqual(REMOVED);
    });

    it.each(["album", null])(
        "keeps the album for another listener until the last one leaves (link: %s)",
        async (link) => {
            await addDownload("alice");
            await addDownload("bob", {});
            const first = await addDiscovery("alice", "album");
            const second = await addDiscovery("bob", link);

            await expect(
                lifecycle.deleteRejectedAlbum(first, settings),
            ).resolves.toBe(false);
            expect(lidarr.writes).toEqual([]);
            await expect(state()).resolves.toEqual({
                album: "DISCOVER",
                rows: ["alice:DELETED", "bob:ACTIVE"],
            });

            if (!link) return;
            await expect(
                lifecycle.deleteRejectedAlbum(second, settings),
            ).resolves.toBe(true);
            expect(lidarr.writes).toEqual(REMOVED);
        },
    );

    it("keeps the album for a listener who has it under another identity", async () => {
        await addDownload("alice");
        const album = await addDiscovery("alice", "album");
        await addDiscovery("bob", null, { rgMbid: "rg-deluxe" });

        await expect(
            lifecycle.deleteRejectedAlbum(album, settings),
        ).resolves.toBe(false);

        expect(lidarr.writes).toEqual([]);
        await expect(state()).resolves.toEqual({
            album: "DISCOVER",
            rows: ["alice:DELETED", "bob:ACTIVE"],
        });
    });

    it("keeps the album when Lidarr is off", async () => {
        const album = await addDiscovery("alice", "album");

        await expect(
            lifecycle.deleteRejectedAlbum(album, { lidarrEnabled: false }),
        ).resolves.toBe(false);

        await expect(state()).resolves.toEqual({
            album: "LIBRARY",
            rows: ["alice:DELETED"],
        });
    });

    it("finishes a cleanup that Lidarr interrupted", async () => {
        await addDownload("alice");
        const album = await addDiscovery("alice", "album");
        lidarr.broken = "/api/v1/trackFile/2";

        await expect(
            lifecycle.deleteRejectedAlbum(album, settings),
        ).resolves.toBe(false);
        await expect(state()).resolves.toEqual({
            album: null,
            rows: ["alice:ACTIVE"],
        });

        lidarr.broken = "";
        lidarr.writes = [];
        lidarr.files = [{ id: 2, dateAdded: AFTER }];
        await expect(
            lifecycle.deleteRejectedAlbum(
                { ...album, catalogAlbumId: null },
                settings,
            ),
        ).resolves.toBe(true);
        expect(lidarr.writes).toEqual(
            REMOVED.filter((write) => !write.endsWith("/1")),
        );
        await expect(state()).resolves.toEqual({
            album: null,
            rows: ["alice:DELETED"],
        });
    });

    it("ends a cleanup whose album Lidarr has already removed", async () => {
        await addDownload("alice");
        const album = await addDiscovery("alice", null);
        await prisma.artist.deleteMany();
        lidarr.hasAlbum = false;

        await expect(
            lifecycle.deleteRejectedAlbum(album, settings),
        ).resolves.toBe(true);
        expect(lidarr.writes).toEqual([]);
        await expect(state()).resolves.toEqual({
            album: null,
            rows: ["alice:DELETED"],
        });
    });

    it("finds a request under the id that the download had", async () => {
        await addDownload("alice");
        await addRequest("pending");
        await prisma.album.update({
            where: { id: "album" },
            data: { rgMbid: "temp-1" },
        });
        const album = await addDiscovery("alice", "album", {
            rgMbid: "temp-1",
        });

        await lifecycle.deleteRejectedAlbum(album, settings);

        expect(lidarr.writes).toEqual([]);
        expect((await state()).album).toBe("LIBRARY");
    });

    it("keeps the files of an album that left the catalog without proof", async () => {
        await prisma.artist.deleteMany();
        const album = await addDiscovery("alice", null);

        await lifecycle.deleteRejectedAlbum(album, settings);

        expect(lidarr.writes).toEqual([]);
    });

    const event = {
        downloadId: "dl",
        albumMbid: "rg-other",
        artistName: "Artist",
        albumTitle: "Album",
        lidarrAlbumId: 999,
    };
    const requested = {
        userId: "alice",
        subject: "Artist - Album",
        type: "album",
        targetMbid: "rg",
        status: "processing",
        metadata: { artistName: "Artist", albumTitle: "Album" },
    };

    it.each([
        ["by release group", { albumMbid: "rg", albumTitle: "Other" }, true],
        ["by both names", {}, true],
        ["only by a part of the title", { albumTitle: "Alb" }, false],
    ])("owns a transfer that a grab matched %s", async (_case, grab, own) => {
        await prisma.downloadJob.create({ data: requested });

        const match = await recordLidarrGrab(
            prisma,
            { ...event, ...grab },
            new Date(),
        );

        expect(match.matched).toBe(true);
        await expect(isOwnTransfer(prisma, "dl")).resolves.toBe(own);
        await expect(isOwnTransfer(prisma, "other")).resolves.toBe(false);
        await expect(isOwnTransfer(prisma, undefined)).resolves.toBe(false);
    });

    it("gives up a transfer when the job ends", async () => {
        const job = await prisma.downloadJob.create({ data: requested });
        await recordLidarrGrab(prisma, event, new Date());
        await recordLidarrFailure(
            prisma,
            { downloadId: "dl" },
            "import failed",
            new Date(),
        );
        await expect(isOwnTransfer(prisma, "dl")).resolves.toBe(true);

        await prisma.downloadJob.update({
            where: { id: job.id },
            data: { status: "completed" },
        });
        await expect(isOwnTransfer(prisma, "dl")).resolves.toBe(false);
    });

    it.each([
        ["Lidarr started", { downloadId: "dl", source: "lidarr-auto-grab" }],
        ["only completed the job", { completedDownloadId: "dl" }],
        ["another album job failed on", { previousDownloadIds: ["x"] }],
    ])("does not own a transfer that %s", async (_case, metadata) => {
        await prisma.downloadJob.create({
            data: { ...requested, lidarrRef: "dl", metadata },
        });
        await expect(isOwnTransfer(prisma, "dl")).resolves.toBe(false);
    });
});
