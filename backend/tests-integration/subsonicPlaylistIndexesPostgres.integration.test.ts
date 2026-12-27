import express from "express";
import type { Client } from "pg";
import request from "supertest";
import subsonicRoutes from "../src/routes/subsonic";
import { prisma } from "../src/utils/db";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

jest.mock("../src/middleware/subsonicAuth", () => ({
    requireSubsonicAuth: (
        req: express.Request,
        _res: express.Response,
        next: express.NextFunction,
    ) => {
        req.user = { id: "owner", username: "owner", role: "user" };
        next();
    },
    subsonicRateLimiter: (
        _req: express.Request,
        _res: express.Response,
        next: express.NextFunction,
    ) => next(),
}));
jest.mock("../src/workers/queues", () => ({}));
jest.mock("../src/utils/redis", () => ({ redisClient: {} }));
jest.mock("../src/services/audioStreaming", () => ({}));

const integrationUrl = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres =
    integrationUrl && databaseName ? describe : describe.skip;
const app = express();
app.use("/rest", subsonicRoutes);

const VISIBLE = ["song-a", "song-b", "song-c", "song-d"];
/** Library songs that are not in the mixed playlist. */
const UNLISTED = ["song-e", "song-f"];
const TRACK_DURATION = 100;
/** Hidden items surround every song that a client can see. */
const MIXED_LAYOUT = [
    "tidal-1",
    "song-a",
    "yt-1",
    "song-b",
    "removed-1",
    "song-c",
    "tidal-2",
    "peer-duplicate-1",
    "song-d",
    "yt-2",
];

async function seedCatalog(): Promise<void> {
    await prisma.user.create({ data: { id: "owner", username: "owner" } });
    await prisma.artist.create({
        data: { id: "artist", mbid: "artist-mbid", name: "Artist" },
    });
    await prisma.album.create({
        data: {
            id: "album",
            rgMbid: "album-mbid",
            artistId: "artist",
            title: "Album",
            primaryType: "Album",
        },
    });
    await prisma.track.createMany({
        data: [...VISIBLE, ...UNLISTED, "removed-1"].map((id, index) => ({
            id,
            albumId: "album",
            title: id,
            trackNo: index + 1,
            duration: TRACK_DURATION,
            fileModified: new Date("2026-08-25T00:00:00.000Z"),
            fileSize: 1_000,
            removedAt: id === "removed-1" ? new Date() : null,
        })),
    });
    await prisma.federationPeer.create({
        data: {
            id: "peer",
            name: "Peer",
            direction: "CONSUMER",
            createdById: "owner",
        },
    });
    // A linked-server copy of a local song never shows next to the original.
    await prisma.track.create({
        data: {
            id: "peer-duplicate-1",
            albumId: "album",
            title: "song-a",
            trackNo: 1,
            duration: TRACK_DURATION,
            fileModified: new Date("2026-08-25T00:00:00.000Z"),
            fileSize: 1_000,
            origin: "FEDERATED",
            peerId: "peer",
            remoteId: "remote-song-a",
            dedupOfTrackId: "song-a",
        },
    });
    const remote = { artist: "Artist", album: "Album", duration: 100 };
    await prisma.trackTidal.createMany({
        data: ["tidal-1", "tidal-2"].map((id, index) => ({
            ...remote,
            id,
            title: id,
            tidalId: index + 1,
        })),
    });
    await prisma.trackYtMusic.createMany({
        data: ["yt-1", "yt-2"].map((id) => ({
            ...remote,
            id,
            title: id,
            videoId: id,
        })),
    });
}

function itemReference(name: string) {
    if (name.startsWith("tidal-")) return { trackTidalId: name };
    if (name.startsWith("yt-")) return { trackYtMusicId: name };
    return { trackId: name };
}

async function createPlaylist(
    layout: string[],
    sortOf: (index: number) => number = (index) => index,
): Promise<string> {
    const { id } = await prisma.playlist.create({
        data: { userId: "owner", name: "Mixed" },
    });
    await prisma.playlistItem.createMany({
        data: layout.map((name, index) => ({
            // Creation order differs from ID order, so equal sorts need a rule.
            id: `${id}-${layout.length - index}`,
            playlistId: id,
            sort: sortOf(index),
            ...itemReference(name),
        })),
    });
    return id;
}

async function storedLayout(playlistId: string): Promise<string[]> {
    const items = await prisma.playlistItem.findMany({
        where: { playlistId },
        orderBy: [{ sort: "asc" }, { id: "asc" }],
    });
    expect(items.map((item) => item.sort)).toEqual(items.map((_, i) => i));
    return items.map(
        (item) =>
            item.trackId ?? item.trackTidalId ?? item.trackYtMusicId ?? "",
    );
}

async function callRest(method: string, query: Record<string, unknown>) {
    const response = await request(app)
        .get(`/rest/${method}`)
        .query({ f: "json", ...query })
        .expect(200);
    const body = response.body["subsonic-response"];
    expect(body.status).toBe("ok");
    return body;
}

async function clientSongs(playlistId: string): Promise<string[]> {
    const { playlist } = await callRest("getPlaylist", {
        id: `pl-${playlistId}`,
    });
    return playlist.entry.map((entry: { id: string }) =>
        entry.id.replace(/^tr-/, ""),
    );
}

describeWithPostgres("Subsonic playlist song indexes", () => {
    let admin: Client | undefined;
    beforeAll(async () => {
        const url = process.env.DATABASE_URL;
        if (!integrationUrl || !databaseName || !url)
            throw new Error("Missing PostgreSQL integration environment");
        admin = await createScaleDatabase(integrationUrl, databaseName);
        await applyScaleMigrations(url);
        await seedCatalog();
    });
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && databaseName) await dropScaleDatabase(admin, databaseName);
    });

    it.each(VISIBLE.map((song, index) => ({ song, index })))(
        "removes $song at client index $index and keeps hidden items in order",
        async ({ song, index }) => {
            const id = await createPlaylist(MIXED_LAYOUT);
            expect((await clientSongs(id))[index]).toBe(song);

            await callRest("updatePlaylist", {
                playlistId: `pl-${id}`,
                songIndexToRemove: index,
            });

            expect(await storedLayout(id)).toEqual(
                MIXED_LAYOUT.filter((name) => name !== song),
            );
            expect(await clientSongs(id)).toEqual(
                VISIBLE.filter((name) => name !== song),
            );
        },
    );

    it("resolves several indexes against the list from before the call", async () => {
        const id = await createPlaylist(MIXED_LAYOUT);

        await callRest("updatePlaylist", {
            playlistId: `pl-${id}`,
            songIndexToRemove: [3, 0, 2, 0],
        });

        expect(await storedLayout(id)).toEqual([
            "tidal-1",
            "yt-1",
            "song-b",
            "removed-1",
            "tidal-2",
            "peer-duplicate-1",
            "yt-2",
        ]);
    });

    it.each([
        ["past the visible songs", [VISIBLE.length, MIXED_LAYOUT.length - 1]],
        ["that is not a whole number", ["1.2", "1x", "-1", "x", ""]],
    ])("ignores an index %s", async (_case, songIndexToRemove) => {
        const id = await createPlaylist(MIXED_LAYOUT);

        await callRest("updatePlaylist", {
            playlistId: `pl-${id}`,
            songIndexToRemove,
        });

        expect(await storedLayout(id)).toEqual(MIXED_LAYOUT);
    });

    it("uses one order for reads and removals when positions are equal", async () => {
        const id = await createPlaylist(
            ["song-a", "song-b", "song-c"],
            () => 0,
        );
        const before = await clientSongs(id);
        expect(before).toEqual(["song-c", "song-b", "song-a"]);

        await callRest("updatePlaylist", {
            playlistId: `pl-${id}`,
            songIndexToRemove: 0,
        });

        expect(await clientSongs(id)).toEqual(before.slice(1));
    });

    it("removes by index and appends in one call", async () => {
        const id = await createPlaylist(["tidal-1", "song-a", "song-b"]);

        await callRest("updatePlaylist", {
            playlistId: `pl-${id}`,
            songIndexToRemove: 0,
            songIdToAdd: "tr-song-c",
        });

        expect(await storedLayout(id)).toEqual(["tidal-1", "song-b", "song-c"]);
    });

    it.each([
        {
            change: "an unchanged list",
            songs: VISIBLE,
            expected: MIXED_LAYOUT,
        },
        {
            change: "a reorder",
            songs: ["song-d", "song-b", "song-a", "song-c"],
            expected: [
                "tidal-1",
                "song-d",
                "yt-2",
                "song-b",
                "removed-1",
                "song-a",
                "yt-1",
                "song-c",
                "tidal-2",
                "peer-duplicate-1",
            ],
        },
        {
            change: "a removal",
            songs: ["song-b", "song-d"],
            expected: MIXED_LAYOUT.filter(
                (name) => name !== "song-a" && name !== "song-c",
            ),
        },
        {
            change: "an added song",
            songs: ["song-a", "song-e", "song-b", "song-c", "song-d"],
            expected: MIXED_LAYOUT.flatMap((name) =>
                name === "song-b" ? ["song-e", name] : [name],
            ),
        },
        {
            change: "a reorder with a removal and an added song",
            songs: ["song-d", "song-a", "song-e"],
            expected: [
                "tidal-1",
                "song-d",
                "yt-2",
                "song-a",
                "yt-1",
                "removed-1",
                "tidal-2",
                "peer-duplicate-1",
                "song-e",
            ],
        },
        {
            change: "a fully new list",
            songs: UNLISTED,
            expected: [
                ...UNLISTED,
                ...MIXED_LAYOUT.filter((name) => !VISIBLE.includes(name)),
            ],
        },
    ])(
        "keeps the hidden items when a client saves $change",
        async ({ songs, expected }) => {
            const id = await createPlaylist(MIXED_LAYOUT);

            await callRest("createPlaylist", {
                playlistId: `pl-${id}`,
                songId: songs.map((song) => `tr-${song}`),
            });

            expect(await storedLayout(id)).toEqual(expected);
            expect(await clientSongs(id)).toEqual(songs);
        },
    );

    it("puts the first visible song before the hidden items", async () => {
        const id = await createPlaylist(["tidal-1", "yt-1"]);

        await callRest("createPlaylist", {
            playlistId: `pl-${id}`,
            songId: "tr-song-a",
        });

        expect(await storedLayout(id)).toEqual(["song-a", "tidal-1", "yt-1"]);
    });

    it("keeps the ID of a hidden item when a client replaces the list", async () => {
        const id = await createPlaylist(["song-a", "tidal-1", "song-b"]);
        const hidden = { playlistId: id, trackTidalId: "tidal-1" };
        const before = await prisma.playlistItem.findFirstOrThrow({
            where: hidden,
        });

        await callRest("createPlaylist", {
            playlistId: `pl-${id}`,
            songId: ["tr-song-b", "tr-song-a"],
        });

        expect(
            await prisma.playlistItem.findFirstOrThrow({ where: hidden }),
        ).toEqual({ ...before, sort: 2 });
    });

    it("reports the same song count and duration in the list and the playlist", async () => {
        const id = await createPlaylist(MIXED_LAYOUT);
        const expected = {
            songCount: VISIBLE.length,
            duration: VISIBLE.length * TRACK_DURATION,
        };

        const { playlists } = await callRest("getPlaylists", {});
        const { playlist } = await callRest("getPlaylist", { id: `pl-${id}` });

        expect(playlist).toMatchObject(expected);
        expect(
            playlists.playlist.find(
                (entry: { id: string }) => entry.id === `pl-${id}`,
            ),
        ).toMatchObject(expected);
    });
});
