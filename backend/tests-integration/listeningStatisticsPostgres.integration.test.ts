import type { Prisma } from "@prisma/client";
import express from "express";
import type { Client } from "pg";
import request from "supertest";
import playsRouter from "../src/routes/plays";
import { getListeningStatistics } from "../src/services/listeningStatistics";
import { recordPlay } from "../src/services/playRecorder";
import type { StatisticsRequest } from "../src/services/listeningStatistics/statisticsPeriod";
import { config } from "../src/config";
import { prisma } from "../src/utils/db";
import { encrypt } from "../src/utils/encryption";
import { invalidateSystemSettingsCache } from "../src/utils/systemSettings";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

jest.mock("../src/middleware/auth", () => ({
    requireAuth: (
        req: express.Request,
        _res: express.Response,
        next: express.NextFunction,
    ) => {
        const id = req.get("x-test-user");
        if (!id) throw new Error("Missing x-test-user");
        req.user = { id, username: id, role: "user" };
        next();
    },
}));
jest.mock("../src/services/scrobbleForwarder", () => ({}));
jest.mock("../src/services/trackMappingService", () => ({}));
jest.mock("../src/services/remoteTrackMetadataResolver", () => ({}));

const url = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres = url && databaseName ? describe : describe.skip;

const now = new Date("2026-06-15T12:00:00.000Z");
const app = express().use("/api/plays", playsRouter);
const DAY_MS = 24 * 60 * 60 * 1000;

type TrackSeed = Partial<Prisma.TrackUncheckedCreateInput> & { id: string };

async function seedCatalog(): Promise<void> {
    await prisma.user.createMany({
        data: ["alice", "bob"].map((id) => ({ id, username: id })),
    });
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
    for (const [id, outboundStatus] of [
        ["peer-on", "ACTIVE"],
        ["peer-off", "OFFLINE"],
        ["peer-unpaired", "ACTIVE"],
    ] as const) {
        await prisma.federationPeer.create({
            data: {
                id,
                name: id,
                direction: "CONSUMER",
                scopes: ["library:read"],
                outboundStatus,
                baseUrl: "https://peer.example",
                outboundToken: "test-token",
                createdById: "alice",
            },
        });
    }
}

/** Connects Alice to TIDAL, or disconnects her. */
async function setTidalConnected(connected: boolean): Promise<void> {
    await prisma.systemSettings.upsert({
        where: { id: "default" },
        create: { id: "default", tidalEnabled: true },
        update: { tidalEnabled: true },
    });
    const tidalOAuthJson = connected
        ? encrypt(JSON.stringify({ access_token: "test" }))
        : null;
    await prisma.userSettings.upsert({
        where: { userId: "alice" },
        create: { userId: "alice", tidalOAuthJson },
        update: { tidalOAuthJson },
    });
    invalidateSystemSettingsCache();
}

async function seedTracks(...tracks: TrackSeed[]): Promise<void> {
    await prisma.track.createMany({
        data: tracks.map((track, index) => ({
            albumId: "album",
            title: `Title ${track.id}`,
            trackNo: index + 1,
            duration: 200,
            fileModified: new Date(0),
            fileSize: 1000,
            ...track,
        })),
    });
}

const peerTrack = (id: string, peerId: string, rest: object = {}) => ({
    id,
    peerId,
    remoteId: id,
    origin: "FEDERATED" as const,
    ...rest,
});

async function seedTidal(id: string, tidalId: number): Promise<void> {
    await prisma.trackTidal.create({
        data: {
            id,
            tidalId,
            title: `Tidal ${tidalId}`,
            artist: "Tidal artist",
            album: "Tidal album",
            duration: 180,
        },
    });
}

async function playLibrary(
    userId: string,
    trackId: string,
    ...times: string[]
): Promise<void> {
    for (const time of times) {
        await recordPlay({
            userId,
            target: { source: "LIBRARY", trackId },
            playedAt: new Date(time),
        });
    }
}

async function playTidal(
    userId: string,
    trackTidalId: string,
    tidalTrackId: number,
    ...times: string[]
): Promise<void> {
    for (const time of times) {
        await recordPlay({
            userId,
            target: {
                source: "TIDAL",
                trackTidalId,
                tidalTrackId,
                title: `Tidal ${tidalTrackId}`,
                artist: "Tidal artist",
                album: "Tidal album",
            },
            playedAt: new Date(time),
        });
    }
}

const statistics = (
    request: Partial<StatisticsRequest> = {},
    userId = "alice",
) =>
    getListeningStatistics(
        userId,
        { period: "all", timezone: "UTC", ...request } as StatisticsRequest,
        now,
    );

const ranking = (result: Awaited<ReturnType<typeof statistics>>) =>
    result.top.recordings.map(({ id, plays }) => [id, plays]);

describeWithPostgres("listening statistics PostgreSQL behavior", () => {
    let admin: Client | undefined;

    beforeAll(async () => {
        admin = await createScaleDatabase(url!, databaseName!);
        await applyScaleMigrations(process.env.DATABASE_URL!);
        await seedCatalog();
        await prisma.federationPeer.update({
            where: { id: "peer-unpaired" },
            data: { outboundToken: "" },
        });
    });

    beforeEach(async () => {
        await prisma.play.deleteMany();
        await prisma.trackMapping.deleteMany();
        await prisma.track.deleteMany();
        await prisma.trackTidal.deleteMany();
        await prisma.trackYtMusic.deleteMany();
        await setTidalConnected(true);
        config.features.federation = true;
    });

    afterAll(async () => {
        await prisma.$disconnect();
        if (admin) await dropScaleDatabase(admin, databaseName!);
    });

    it("keeps two listeners apart", async () => {
        await seedTracks({ id: "a" }, { id: "b" });
        await playLibrary("alice", "a", "2026-06-01T10:00:00Z");
        await playLibrary(
            "bob",
            "b",
            "2026-06-01T10:00:00Z",
            "2026-06-02T10:00:00Z",
        );

        const alice = await statistics();
        const bob = await statistics({}, "bob");

        expect(ranking(alice)).toEqual([["library:a", 1]]);
        expect(alice.totals).toEqual({
            plays: 1,
            recordings: 1,
            artists: 1,
            albums: 1,
            listeningDays: 1,
        });
        expect(alice.coverage).toEqual({ played: 1, total: 2 });
        expect(ranking(bob)).toEqual([["library:b", 2]]);
        expect(bob.totals.listeningDays).toBe(2);
    });

    it("splits years at local midnight, half open", async () => {
        await seedTracks({ id: "a" });
        // Tokyo midnight of 1 January 2026 is 15:00 UTC on 31 December.
        await playLibrary(
            "alice",
            "a",
            "2025-12-31T14:59:59.999Z",
            "2025-12-31T15:00:00.000Z",
            "2025-12-31T23:59:59.999Z",
            "2026-01-01T00:00:00.000Z",
        );
        const plays = async (year: number, timezone: string) =>
            (await statistics({ period: "year", year, timezone })).totals.plays;

        expect(await plays(2025, "Asia/Tokyo")).toBe(1);
        expect(await plays(2026, "Asia/Tokyo")).toBe(3);
        expect(await plays(2025, "UTC")).toBe(3);
        expect(await plays(2026, "UTC")).toBe(1);
    });

    it("counts local days across daylight-saving changes", async () => {
        await seedTracks({ id: "a" });
        await playLibrary(
            "alice",
            "a",
            // 8 March 2026 has 23 hours in New York.
            "2026-03-08T04:59:59Z",
            "2026-03-08T05:00:00Z",
            "2026-03-08T07:00:00Z",
            "2026-03-09T03:59:59Z",
            "2026-03-09T04:00:00Z",
            // 2 November 2025 has 25 hours.
            "2025-11-02T04:00:00Z",
            "2025-11-02T06:30:00Z",
            "2025-11-03T04:59:59Z",
            "2025-11-03T05:00:00Z",
        );
        const days = async (year: number) => {
            const { trend, totals } = await statistics({
                period: "year",
                year,
                timezone: "America/New_York",
            });
            return { trend, totals };
        };

        const { totals: autumn } = await days(2025);
        expect(autumn).toMatchObject({ plays: 4, listeningDays: 2 });
        const { totals: spring } = await days(2026);
        expect(spring).toMatchObject({ plays: 5, listeningDays: 3 });
        const recent = await getListeningStatistics(
            "alice",
            { period: "30d", timezone: "America/New_York" },
            new Date("2026-03-09T20:00:00Z"),
        );
        expect(recent.trend.buckets).toHaveLength(30);
        expect(recent.trend.buckets.slice(-3)).toEqual([
            { label: "2026-03-07", plays: 1 },
            { label: "2026-03-08", plays: 3 },
            { label: "2026-03-09", plays: 1 },
        ]);
    });

    it("groups verified copies and splits plays by source", async () => {
        await seedTracks(
            { id: "local", recordingMbid: "mbid" },
            { id: "reissue", recordingMbid: "mbid" },
            peerTrack("peer", "peer-on", { dedupOfTrackId: "local" }),
            { id: "other" },
        );
        await seedTidal("tidal-row", 42);
        await seedTidal("weak-row", 43);
        await seedTidal("stale-row", 44);
        const link = { trackId: "local", source: "isrc" };
        await prisma.trackMapping.createMany({
            data: [
                { ...link, trackTidalId: "tidal-row", confidence: 0.9 },
                { ...link, trackTidalId: "weak-row", confidence: 0.89 },
                {
                    ...link,
                    trackTidalId: "stale-row",
                    confidence: 1,
                    stale: true,
                },
            ],
        });
        await playLibrary("alice", "reissue", "2026-06-01T10:00:00Z");
        await playLibrary(
            "alice",
            "peer",
            "2026-06-01T11:00:00Z",
            "2026-06-01T12:00:00Z",
        );
        await playTidal("alice", "tidal-row", 42, "2026-06-02T10:00:00Z");
        await playTidal("alice", "weak-row", 43, "2026-06-02T11:00:00Z");
        await playTidal("alice", "stale-row", 44, "2026-06-02T12:00:00Z");
        await playLibrary("alice", "other", "2026-06-02T09:00:00Z");

        const result = await statistics();

        expect(ranking(result)).toEqual([
            ["library:peer", 4],
            ["tidal:44", 1],
            ["tidal:43", 1],
            ["library:other", 1],
        ]);
        expect(result.top.recordings[0]).toMatchObject({
            source: "peer",
            playback: { isPlayable: true },
            track: {
                id: "peer",
                streamSource: "peer",
                peer: { name: "peer-on", online: true },
            },
        });
        expect(result.sources).toEqual({
            local: 2,
            peer: 2,
            tidal: 3,
            youtube: 0,
            unknown: 0,
        });
        // The hidden peer copy counts as "local"; TIDAL plays do not count.
        expect(result.coverage).toEqual({ played: 3, total: 3 });
    });

    it("keeps plays of removed, offline and deleted tracks", async () => {
        await seedTracks(
            { id: "removed", removedAt: new Date(0) },
            peerTrack("offline", "peer-off"),
            { id: "deleted" },
        );
        await playLibrary("alice", "removed", "2026-06-01T10:00:00Z");
        await playLibrary("alice", "offline", "2026-06-02T10:00:00Z");
        await playLibrary(
            "alice",
            "deleted",
            "2026-06-03T10:00:00Z",
            "2026-06-04T10:00:00Z",
        );
        await prisma.track.delete({ where: { id: "deleted" } });

        const result = await statistics();

        expect(
            result.top.recordings.map(({ title, playback, track, source }) => [
                title,
                playback.reason,
                track?.id ?? null,
                source,
            ]),
        ).toEqual([
            ["Title deleted", "recording_deleted", null, "unknown"],
            ["Title offline", "peer_offline", "offline", "peer"],
            ["Title removed", "track_removed", "removed", "local"],
        ]);
        expect(result.totals.plays).toBe(4);
        expect(result.sources).toMatchObject({ local: 1, peer: 1, unknown: 2 });
        expect(result.dataQuality).toEqual({
            playsWithoutRecording: 2,
            playsNamedBySnapshot: 2,
        });
        expect(result.top.artists).toEqual([
            expect.objectContaining({ name: "Artist", plays: 4 }),
        ]);
    });

    it("plays only what this listener can stream", async () => {
        await seedTracks(
            peerTrack("unpaired", "peer-unpaired"),
            peerTrack("paired", "peer-on"),
            { id: "local" },
        );
        await seedTidal("alone-row", 41);
        await seedTidal("mapped-row", 42);
        await prisma.trackMapping.create({
            data: {
                trackId: "local",
                trackTidalId: "mapped-row",
                confidence: 1,
                source: "isrc",
            },
        });
        await playTidal("alice", "alone-row", 41, "2026-06-01T10:00:00Z");
        await playTidal("alice", "mapped-row", 42, "2026-06-02T10:00:00Z");
        await playLibrary("alice", "unpaired", "2026-06-03T10:00:00Z");
        await playLibrary("alice", "paired", "2026-06-04T10:00:00Z");
        const playback = async () =>
            (await statistics()).top.recordings.map(
                ({ id, playback: { reason }, track }) => [
                    id,
                    reason,
                    track?.id,
                ],
            );

        expect(await playback()).toEqual([
            ["library:paired", null, "paired"],
            ["library:unpaired", "peer_offline", "unpaired"],
            ["tidal:42", null, "tidal:42"],
            ["tidal:41", null, "tidal:41"],
        ]);

        await setTidalConnected(false);
        config.features.federation = false;
        expect(await playback()).toEqual([
            ["library:paired", "peer_offline", "paired"],
            ["library:unpaired", "peer_offline", "unpaired"],
            // The library copy stands in for the disconnected service.
            ["tidal:42", null, "local"],
            ["tidal:41", "provider_disconnected", "tidal:41"],
        ]);
    });

    it("plays the edition that replaced a removed one", async () => {
        const removedAt = new Date(0);
        await seedTracks(
            { id: "old-mbid", recordingMbid: "m", removedAt },
            { id: "new-mbid", recordingMbid: "m", audioHash: "bridge" },
            { id: "old-hash", audioHash: "h", removedAt },
            { id: "new-hash", audioHash: "h" },
            { id: "gone-too", audioHash: "h", removedAt },
            { id: "lonely", audioHash: "x", removedAt },
            { id: "bridged", audioHash: "bridge", removedAt },
        );
        await playLibrary("alice", "old-mbid", "2026-06-05T10:00:00Z");
        await playLibrary("alice", "bridged", "2026-06-04T10:00:00Z");
        await playLibrary("alice", "old-hash", "2026-06-03T10:00:00Z");
        await playLibrary("alice", "lonely", "2026-06-02T10:00:00Z");

        const result = await statistics();

        expect(
            result.top.recordings.map(({ id, plays, playback, track }) => [
                id,
                plays,
                playback.isPlayable,
                track?.id,
            ]),
        ).toEqual([
            // An unplayed copy also joins the two copies it links.
            ["library:bridged", 2, true, "new-mbid"],
            ["library:old-hash", 1, true, "new-hash"],
            ["library:lonely", 1, false, "lonely"],
        ]);
        // The listener has not played the new editions themselves.
        expect(result.coverage).toEqual({ played: 0, total: 2 });
    });

    it("plays a peer copy that is linked to a removed library track", async () => {
        const removedAt = new Date(0);
        await seedTracks({ id: "original", removedAt });
        await seedTracks(
            peerTrack("on", "peer-on", { dedupOfTrackId: "original" }),
            peerTrack("off", "peer-off", { dedupOfTrackId: "original" }),
        );
        await playLibrary("alice", "original", "2026-06-01T10:00:00Z");

        const [recording] = (await statistics()).top.recordings;

        expect(recording).toMatchObject({
            id: "library:original",
            plays: 1,
            source: "peer",
            playback: { isPlayable: true },
            track: { id: "on" },
        });
    });

    it("plays a mapped provider copy that was never played", async () => {
        await seedTracks({ id: "removed", removedAt: new Date(0) });
        await seedTidal("row", 42);
        await seedTidal("weak", 43);
        const link = { trackId: "removed", source: "isrc" };
        await prisma.trackMapping.createMany({
            data: [
                { ...link, trackTidalId: "row", confidence: 0.95 },
                { ...link, trackTidalId: "weak", confidence: 0.8 },
            ],
        });
        await playLibrary("alice", "removed", "2026-06-01T10:00:00Z");
        const top = async () => {
            const { top: lists, totals, sources } = await statistics();
            expect(totals).toMatchObject({ plays: 1, recordings: 1 });
            expect(sources).toMatchObject({ local: 1, tidal: 0 });
            return lists.recordings.map(({ id, plays, playback, track }) => [
                id,
                plays,
                playback.reason,
                track?.id,
            ]);
        };

        expect(await top()).toEqual([["library:removed", 1, null, "tidal:42"]]);
        await setTidalConnected(false);
        expect(await top()).toEqual([
            ["library:removed", 1, "track_removed", "removed"],
        ]);
    });

    it("uses a provider copy played before the period to play a recording", async () => {
        await seedTracks({ id: "removed", removedAt: new Date(0) });
        await seedTidal("row", 42);
        await prisma.trackMapping.create({
            data: {
                trackId: "removed",
                trackTidalId: "row",
                confidence: 1,
                source: "isrc",
            },
        });
        await playTidal("alice", "row", 42, "2025-06-01T10:00:00Z");
        await playLibrary("alice", "removed", "2026-06-01T10:00:00Z");

        const result = await statistics({ period: "year", year: 2026 });

        expect(result.totals.plays).toBe(1);
        expect(result.top.recordings).toEqual([
            expect.objectContaining({
                plays: 1,
                source: "tidal",
                track: expect.objectContaining({ id: "tidal:42" }),
            }),
        ]);
        expect(result.discoveries.count).toBe(0);
    });

    it("counts albums by the copy that was played", async () => {
        await prisma.album.create({
            data: {
                id: "compilation",
                rgMbid: "compilation",
                title: "Compilation",
                artistId: "artist",
                primaryType: "Album",
            },
        });
        await seedTracks(
            { id: "original", recordingMbid: "m" },
            { id: "again", recordingMbid: "m", albumId: "compilation" },
        );
        await playLibrary("alice", "original", "2026-06-01T10:00:00Z");
        await playLibrary(
            "alice",
            "again",
            "2026-06-02T10:00:00Z",
            "2026-06-03T10:00:00Z",
        );

        const result = await statistics();

        expect(result.totals).toMatchObject({ recordings: 1, albums: 2 });
        expect(
            result.top.albums.map(({ albumId, plays }) => [albumId, plays]),
        ).toEqual([
            ["compilation", 2],
            ["album", 1],
        ]);
    });

    it("joins plays of a deleted provider track to its new row", async () => {
        await seedTidal("first-row", 42);
        await playTidal("alice", "first-row", 42, "2026-06-01T10:00:00Z");
        await prisma.trackTidal.deleteMany();
        await seedTidal("second-row", 42);
        await playTidal("alice", "second-row", 42, "2026-06-02T10:00:00Z");

        const result = await statistics();

        expect(ranking(result)).toEqual([["tidal:42", 2]]);
        expect(result.top.recordings[0].playback.isPlayable).toBe(true);
        expect(result.dataQuality.playsWithoutRecording).toBe(0);
    });

    it("counts plays without any metadata in totals only", async () => {
        await prisma.play.createMany({
            data: [
                { userId: "alice", playedAt: new Date("2026-06-01T10:00:00Z") },
                {
                    userId: "alice",
                    playedAt: new Date("2026-06-01T11:00:00Z"),
                    recordedTrackKey: "library:nameless",
                },
            ],
        });

        const result = await statistics();

        expect(result.totals).toEqual({
            plays: 2,
            recordings: 1,
            artists: 0,
            albums: 0,
            listeningDays: 1,
        });
        expect(result.top.recordings).toEqual([
            expect.objectContaining({
                id: "library:nameless",
                title: null,
                artistName: null,
            }),
        ]);
        expect(result.sources.unknown).toBe(2);
        expect(result.dataQuality).toEqual({
            playsWithoutRecording: 2,
            playsNamedBySnapshot: 0,
        });
    });

    it("reports discoveries by the first remaining play", async () => {
        await seedTracks({ id: "old" }, { id: "found" });
        await playLibrary(
            "alice",
            "old",
            "2025-05-01T10:00:00Z",
            "2026-05-01T10:00:00Z",
        );
        await playLibrary("alice", "found", "2026-05-02T10:00:00Z");
        const discovered = async () => {
            const { discoveries } = await statistics({
                period: "year",
                year: 2026,
            });
            return [
                discoveries.count,
                discoveries.recordings.map(({ id }) => id),
            ];
        };

        expect(await discovered()).toEqual([1, ["library:found"]]);
        await prisma.play.deleteMany({
            where: { playedAt: { lt: new Date("2026-01-01T00:00:00Z") } },
        });
        expect(await discovered()).toEqual([
            2,
            ["library:found", "library:old"],
        ]);
    });

    it("returns a complete empty year", async () => {
        await seedTracks({ id: "a" });
        await playLibrary("alice", "a", "2026-06-01T10:00:00Z");

        const result = await statistics({ period: "year", year: 2024 });

        expect(result.totals).toEqual({
            plays: 0,
            recordings: 0,
            artists: 0,
            albums: 0,
            listeningDays: 0,
        });
        expect(result.trend.unit).toBe("month");
        expect(result.trend.buckets).toHaveLength(12);
        expect(result.trend.buckets.every(({ plays }) => plays === 0)).toBe(
            true,
        );
        expect(result.top).toEqual({ recordings: [], artists: [], albums: [] });
        expect(result.discoveries).toEqual({ count: 0, recordings: [] });
        expect(result.coverage).toEqual({ played: 1, total: 1 });
        expect(result.history).toEqual({ firstDay: "2026-06-01" });
        expect((await statistics({}, "bob")).history.firstDay).toBeNull();
    });

    it("matches the summary before and after a partial clear", async () => {
        await seedTracks({ id: "a" }, { id: "b" });
        const daysAgo = (days: number) =>
            new Date(Date.now() - days * DAY_MS).toISOString();
        await playLibrary("alice", "a", daysAgo(1), daysAgo(3), daysAgo(20));
        await playLibrary("alice", "b", daysAgo(400), daysAgo(2));
        await playLibrary("bob", "a", daysAgo(1));
        const as = (user: string) => ({
            get: async (path: string) =>
                (await request(app).get(path).set("x-test-user", user)).body,
        });
        const totals = async (user: string) => {
            const summary = await as(user).get("/api/plays/summary");
            const query = "/api/plays/statistics?timezone=UTC&period=";
            const all = await as(user).get(`${query}all`);
            const month = await as(user).get(`${query}30d`);
            expect(all.totals.plays).toBe(summary.allTime);
            expect(month.totals.plays).toBe(summary.last30Days);
            return [all.totals.plays, month.totals.plays];
        };

        expect(await totals("alice")).toEqual([5, 4]);
        const cleared = await request(app)
            .delete("/api/plays/history?range=7d")
            .set("x-test-user", "alice");
        expect(cleared.body.deletedCount).toBe(3);
        expect(await totals("alice")).toEqual([2, 1]);
        expect(await totals("bob")).toEqual([1, 1]);
    });
});
