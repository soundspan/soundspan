import type { NextFunction, Request, Response } from "express";
import request from "supertest";

const forwardScrobbleIsolated = jest.fn();
const forwardTrackReferenceIsolated = jest.fn();
const ensureRemoteTrack = jest.fn();

interface StoredPlay {
    id: string;
    userId: string;
    clientPlayId: string;
    source: string;
    playedAt: Date;
    completedAt: Date | null;
    trackId?: string;
    trackTidalId?: string;
}

/** Applies the same unique key and guarded update as the database. */
const plays: StoredPlay[] = [];
const matches = (play: StoredPlay, key: Partial<StoredPlay>) =>
    play.userId === key.userId && play.clientPlayId === key.clientPlayId;

const prisma = {
    track: {
        findUnique: jest.fn(),
        findMany: jest.fn(async ({ where }) =>
            where.id.in.map((id: string) => ({
                id,
                title: `Song ${id}`,
                album: { title: "Album", artist: { name: "Artist" } },
            })),
        ),
    },
    play: {
        findUnique: jest.fn(async ({ where }) => {
            const play = plays.find((candidate) =>
                matches(candidate, where.userId_clientPlayId),
            );
            if (!play) return null;
            const { trackId, trackTidalId } = play;
            return {
                ...play,
                track: trackId ? { duration: 200 } : null,
                trackTidal: trackTidalId ? { duration: 180 } : null,
                trackYtMusic: null,
            };
        }),
        findFirst: jest.fn(
            async ({ where: { userId, playedAt } }) =>
                plays.find(
                    (play) =>
                        play.userId === userId &&
                        play.playedAt > playedAt.gt &&
                        play.playedAt <= playedAt.lte,
                ) ?? null,
        ),
        createMany: jest.fn(async ({ data: [row] }) => {
            if (plays.some((play) => matches(play, row))) return { count: 0 };
            const id = `row-${plays.length + 1}`;
            plays.push({ id, completedAt: null, ...row });
            return { count: 1 };
        }),
        updateMany: jest.fn(async ({ where, data }) => {
            const open = plays.filter(
                (play) => matches(play, where) && !play.completedAt,
            );
            open.forEach((play) => Object.assign(play, data));
            return { count: open.length };
        }),
    },
};

jest.mock("../../middleware/auth", () => ({
    requireAuth: (req: Request, _res: Response, next: NextFunction) => {
        const id = req.header("x-user") ?? "alice";
        req.user = { id, username: id, role: "user" };
        next();
    },
}));
jest.mock("../../utils/db", () => ({ prisma }));
jest.mock("../../utils/logger", () => ({
    logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock("../../services/trackMappingService", () => ({
    trackMappingService: { ensureRemoteTrack },
}));
jest.mock("../../services/remoteTrackMetadataResolver", () => ({
    resolveRemoteTrackMetadataForRequest: async ({
        metadata,
    }: {
        metadata: unknown;
    }) => metadata,
}));
jest.mock("../../services/scrobbleForwarder", () => ({
    forwardScrobbleIsolated,
    forwardTrackReferenceIsolated,
}));

import router from "../plays";
import { createRouteTestApp } from "./helpers/createRouteTestApp";

const app = createRouteTestApp("/api/plays", router);
const playId = "0b5f0f3e-6a43-4b7e-9d0a-2f1f6f6f0a11";
const start = { trackId: "song-1", playId };
const tidal = {
    tidalTrackId: 42,
    title: "Remote",
    artist: "Remote Artist",
    album: "Remote Album",
    duration: 180,
    playId,
};

const post = (body: object, user = "alice") =>
    request(app).post("/api/plays").set("x-user", user).send(body);
const complete = (id = playId, user = "alice") =>
    request(app).post(`/api/plays/${id}/complete`).set("x-user", user);
const forwardedKinds = () =>
    forwardScrobbleIsolated.mock.calls.map(([event]) => event.kind);

beforeEach(() => {
    jest.clearAllMocks();
    plays.length = 0;
    prisma.track.findUnique.mockResolvedValue({ id: "song-1" });
    ensureRemoteTrack.mockImplementation(async ({ tidalId }) => ({
        id: `row-${tidalId}`,
    }));
});

describe("POST /api/plays with playId", () => {
    it("logs the play once and sends one now-playing update", async () => {
        const first = await post(start);
        const repeat = await post(start);

        expect(first.status).toBe(200);
        expect(repeat.status).toBe(200);
        expect(repeat.body).toEqual(first.body);
        expect(first.body).toMatchObject({
            clientPlayId: playId,
            trackId: "song-1",
            completedAt: null,
            recordedTitle: "Song song-1",
        });
        expect(first.body).not.toHaveProperty("track");
        expect(plays).toHaveLength(1);
        expect(forwardScrobbleIsolated).toHaveBeenCalledTimes(1);
        expect(forwardScrobbleIsolated).toHaveBeenCalledWith({
            userId: "alice",
            mediaType: "music",
            kind: "now_playing",
            listenedAt: plays[0].playedAt,
            playId: plays[0].id,
            track: {
                title: "Song song-1",
                artist: "Artist",
                album: "Album",
                durationSeconds: 200,
            },
        });
        expect(forwardTrackReferenceIsolated).not.toHaveBeenCalled();
    });

    it("sends no now-playing update for a play that started earlier", async () => {
        const playedAt = new Date(Date.now() - 60_000).toISOString();

        const res = await post({ ...start, playedAt });

        expect(res.body.playedAt).toBe(playedAt);
        expect(forwardScrobbleIsolated).not.toHaveBeenCalled();
    });

    it("keeps the newer song announced when an older lookup finishes late", async () => {
        let finishLookup = (_row: { id: string }) => {};
        const lookupStarted = new Promise<void>((started) => {
            ensureRemoteTrack.mockImplementationOnce(() => {
                started();
                return new Promise((resolve) => {
                    finishLookup = resolve;
                });
            });
        });
        const older = post(tidal).then((res) => res);
        await lookupStarted;
        await new Promise((resolve) => setTimeout(resolve, 5));
        const newerId = "7f0c5b84-9c0e-4f39-8a55-0f6f0d7f1c22";
        const newer = await post({ trackId: "song-1", playId: newerId });
        finishLookup({ id: "row-42" });
        const olderResult = await older;

        expect(olderResult.status).toBe(200);
        expect(Date.parse(olderResult.body.playedAt)).toBeLessThan(
            Date.parse(newer.body.playedAt),
        );
        expect(forwardScrobbleIsolated).toHaveBeenCalledTimes(1);
        expect(forwardScrobbleIsolated.mock.calls[0][0].track.title).toBe(
            "Song song-1",
        );
    });

    it("announces a song despite plays of others and future-dated plays", async () => {
        await post({ ...tidal, playId }, "bob");
        await post(start, "alice");
        plays[1].playedAt = new Date(Date.now() + 60 * 60_000);
        forwardScrobbleIsolated.mockClear();

        const nextId = "7f0c5b84-9c0e-4f39-8a55-0f6f0d7f1c22";
        await post({ trackId: "song-1", playId: nextId }, "alice");

        expect(forwardedKinds()).toEqual(["now_playing"]);
    });

    it("rejects a repeat that names another track", async () => {
        await post(tidal);

        const otherId = await post({ ...tidal, tidalTrackId: 43 });
        const otherSource = await post(start);

        expect(otherId.status).toBe(409);
        expect(otherSource.status).toBe(409);
        expect(plays).toHaveLength(1);
        expect(ensureRemoteTrack).toHaveBeenCalledTimes(1);
    });

    it.each([
        ["library", start, { trackId: "song-2", playId }],
        ["TIDAL", tidal, { ...tidal, tidalTrackId: 43 }],
        [
            "YouTube Music",
            { ...tidal, tidalTrackId: undefined, youtubeVideoId: "video-1" },
            { ...tidal, tidalTrackId: undefined, youtubeVideoId: "video-2" },
        ],
    ])(
        "tells %s tracks apart after the played track was removed",
        async (_source, played, other) => {
            await post(played);
            prisma.track.findUnique.mockResolvedValue(null);
            plays[0].trackId = undefined;
            plays[0].trackTidalId = undefined;
            forwardScrobbleIsolated.mockClear();

            const conflict = await post({ ...other, completed: true });
            expect(conflict.status).toBe(409);
            expect(plays[0].completedAt).toBeNull();
            expect(forwardScrobbleIsolated).not.toHaveBeenCalled();

            const retry = await post(played);
            expect(retry.status).toBe(200);
            expect(retry.body.id).toBe(plays[0].id);
        },
    );

    it("returns 404 for an unknown track and logs nothing", async () => {
        prisma.track.findUnique.mockResolvedValue(null);

        expect((await post(start)).status).toBe(404);
        expect(plays).toHaveLength(0);
    });

    it("keeps equal ids of different users apart", async () => {
        await post(start, "alice");
        const other = await post(tidal, "bob");

        expect(other.status).toBe(200);
        expect(plays).toHaveLength(2);
    });

    it("scrobbles once when the play is created complete, then repeated", async () => {
        const playedAt = new Date(Date.now() - 60_000).toISOString();
        const finished = { ...tidal, playedAt, completed: true };

        const first = await post(finished);
        const repeat = await post(finished);
        await complete();

        expect(first.body.completedAt).toEqual(expect.any(String));
        expect(repeat.body.completedAt).toBe(first.body.completedAt);
        expect(forwardedKinds()).toEqual(["scrobble"]);
        expect(forwardScrobbleIsolated.mock.calls[0][0].listenedAt).toEqual(
            new Date(playedAt),
        );
    });
});

describe("POST /api/plays/:playId/complete", () => {
    it("scrobbles once, dated at the start of the play", async () => {
        await post(start);

        const first = await complete();
        const repeat = await complete();

        expect(first.status).toBe(200);
        expect(first.body.completedAt).toEqual(expect.any(String));
        expect(repeat.status).toBe(200);
        expect(repeat.body.completedAt).toBe(first.body.completedAt);
        expect(forwardedKinds()).toEqual(["now_playing", "scrobble"]);
        expect(forwardScrobbleIsolated.mock.calls[1][0].listenedAt).toEqual(
            plays[0].playedAt,
        );
    });

    it("hides other users' plays and unknown ids", async () => {
        await post(start, "alice");

        expect((await complete(playId, "bob")).status).toBe(404);
        const unknown = "7f0c5b84-9c0e-4f39-8a55-0f6f0d7f1c22";
        expect((await complete(unknown)).status).toBe(404);
        expect((await complete("not-a-uuid")).status).toBe(400);
        expect(plays[0].completedAt).toBeNull();
        expect(forwardedKinds()).toEqual(["now_playing"]);
    });

    it("reports a database failure without forwarding", async () => {
        await post(start);
        prisma.play.updateMany.mockRejectedValueOnce(new Error("down"));

        const res = await complete();

        expect(res.status).toBe(500);
        expect(res.body).toEqual({ error: "Failed to complete play" });
        expect(forwardedKinds()).toEqual(["now_playing"]);
    });
});
