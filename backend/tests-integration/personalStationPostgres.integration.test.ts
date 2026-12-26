import type { Client } from "pg";
import type { Prisma } from "@prisma/client";
import { config } from "../src/config";
import { metricsRegistry } from "../src/metrics";
import { applyTrackPreferenceSignalToTrackIds } from "../src/services/libraryTrackPreferences";
import {
    nextStationTracks,
    StationSourcesUnavailableError,
    type StationRequest,
} from "../src/services/personalStation/personalStation";
import {
    loadStationTuning,
    saveStationTuning,
} from "../src/services/personalStation/stationSettings";
import type { StationTuning } from "../src/services/personalStation/stationTypes";
import { prisma } from "../src/utils/db";
import { invalidateSystemSettingsCache } from "../src/utils/systemSettings";
import {
    clearTasteLibrary,
    seedTasteArtist as seedArtist,
} from "./listenerTasteLibrary";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

const url = process.env.INTEGRATION_DATABASE_URL;
const db = process.env.VIBE_INTEGRATION_DATABASE;
const suite = url && db ? describe : describe.skip;

interface StationTrack {
    id: string;
    streamSource?: string;
    artist: { name: string };
}

const HOUR = 60 * 60 * 1000;
const NEUTRAL: StationTuning = {
    familiarity: 50,
    energy: null,
    sources: "LIBRARY",
};

const seedListener = (id: string) =>
    prisma.user.create({ data: { id, username: id } });
const tune = (userId: string, tuning: Partial<StationTuning>) =>
    saveStationTuning(userId, { ...NEUTRAL, ...tuning });
const signal = (
    userId: string,
    trackIds: string[],
    value: "thumbs_up" | "thumbs_down",
) =>
    applyTrackPreferenceSignalToTrackIds(
        prisma,
        userId,
        trackIds,
        value,
        new Date(),
    );
const play = (userId: string, trackIds: string[], hoursAgo: number) =>
    prisma.play.createMany({
        data: trackIds.map((trackId) => ({
            userId,
            trackId,
            playedAt: new Date(Date.now() - hoursAgo * HOUR),
        })),
    });
const editTrack = (id: string, data: Prisma.TrackUpdateInput) =>
    prisma.track.update({ where: { id }, data });

async function next(userId: string, request: Partial<StationRequest> = {}) {
    const batch = await nextStationTracks(userId, {
        limit: 10,
        recentTracks: [],
        recentArtists: [],
        ...request,
    });
    const tracks = batch.tracks as StationTrack[];
    return { ...batch, tracks, ids: tracks.map((track) => track.id) };
}

/** Collect every track that a long session serves. */
async function listen(userId: string, batches: number) {
    const served: string[] = [];
    for (let batch = 0; batch < batches; batch += 1) {
        const { ids } = await next(userId, {
            recentTracks: served
                .slice(-200)
                .map((id) => ({ source: "library", id })),
        });
        served.push(...ids);
    }
    return served;
}

async function seedArtists(prefix: string, count: number, tracks = 1) {
    for (let index = 0; index < count; index += 1) {
        await seedArtist({
            id: `${prefix}${index}`,
            tracks,
            random: (index + 1) / (count + 1),
        });
    }
}

async function seedPeer(outboundStatus: "ACTIVE" | "OFFLINE") {
    jest.replaceProperty(config.features, "federation", true);
    await prisma.federationPeer.create({
        data: {
            id: "peer",
            name: "Peer",
            direction: "CONSUMER",
            createdById: "alice",
            baseUrl: "https://peer.example.test",
            outboundToken: "synthetic",
            outboundStatus,
        },
    });
    await seedArtist({
        id: "remote",
        tracks: 3,
        peerId: "peer",
        location: "FEDERATED",
    });
}

async function likeTidal(userId: string, tidalId: number) {
    await prisma.likedRemoteTrack.create({
        data: {
            user: { connect: { id: userId } },
            trackTidal: {
                create: {
                    tidalId,
                    title: `Song ${tidalId}`,
                    artist: `Tidal artist ${tidalId}`,
                    album: "Album",
                    duration: 180,
                },
            },
        },
    });
}

const link = (
    data: Omit<
        Prisma.TrackMappingUncheckedCreateInput,
        "confidence" | "source"
    >,
) =>
    prisma.trackMapping.create({
        data: { ...data, confidence: 1, source: "manual" },
    });

/** Join a TIDAL song and a new YouTube Music row without a library track. */
async function linkYouTube(tidalId: number, videoId: string) {
    const tidal = await prisma.trackTidal.findUniqueOrThrow({
        where: { tidalId },
    });
    const youtube = await prisma.trackYtMusic.create({
        data: {
            videoId,
            title: "Song",
            artist: "Artist",
            album: "Album",
            duration: 180,
        },
    });
    await link({ trackTidalId: tidal.id, trackYtMusicId: youtube.id });
    return { youtubeId: youtube.id };
}

async function connectTidal(userId: string, connected: boolean) {
    await prisma.systemSettings.upsert({
        where: { id: "default" },
        create: { id: "default", tidalEnabled: true, ytMusicEnabled: false },
        update: { tidalEnabled: true, ytMusicEnabled: false },
    });
    invalidateSystemSettingsCache();
    const tidalOAuthJson = connected ? "synthetic-token" : null;
    await prisma.userSettings.upsert({
        where: { userId },
        create: { userId, tidalOAuthJson },
        update: { tidalOAuthJson },
    });
}

function testSettings() {
    it("keeps tuning per listener and removes it with the account", async () => {
        await seedListener("bob");
        await tune("bob", { familiarity: 90, energy: 10, sources: "ALL" });
        expect(await loadStationTuning("alice")).toEqual(NEUTRAL);
        expect(await loadStationTuning("bob")).toEqual({
            familiarity: 90,
            energy: 10,
            sources: "ALL",
        });
        await tune("bob", { familiarity: 0 });
        expect(await loadStationTuning("bob")).toEqual({
            ...NEUTRAL,
            familiarity: 0,
        });
        await prisma.user.delete({ where: { id: "bob" } });
        expect(await prisma.personalStationSettings.count()).toBe(0);
    });
}

function testIsolation() {
    it("uses only the listener's own likes, plays and dislikes", async () => {
        await seedListener("bob");
        await seedArtists("a", 30);
        const bobs = Array.from({ length: 10 }, (_, index) => `a${index}-0`);
        await signal("bob", bobs.slice(0, 5), "thumbs_down");
        await play("bob", bobs.slice(5), 1);
        const alice = await listen("alice", 3);
        expect([...alice].sort()).toEqual(
            Array.from({ length: 30 }, (_, index) => `a${index}-0`).sort(),
        );
        const bob = await next("bob");
        expect(bob.ids.filter((id) => bobs.includes(id))).toEqual([]);
        expect(bob.relaxation).toBe("strict");
    });

    it("changes no plays, likes, playlists or downloads", async () => {
        const fetched = jest.spyOn(globalThis, "fetch");
        await seedArtists("a", 5);
        await next("alice");
        expect(
            await Promise.all([
                prisma.play.count(),
                prisma.likedTrack.count(),
                prisma.playlist.count(),
                prisma.downloadJob.count(),
            ]),
        ).toEqual([0, 0, 0, 0]);
        expect(fetched).not.toHaveBeenCalled();
    });
}

function testDislikes() {
    it("never repeats a disliked song, even when nothing else is left", async () => {
        await seedArtists("a", 4);
        await signal("alice", ["a0-0", "a1-0"], "thumbs_down");
        const served = await listen("alice", 3);
        expect([...new Set(served)].sort()).toEqual(["a2-0", "a3-0"]);
        await signal("alice", ["a2-0", "a3-0"], "thumbs_down");
        expect(await next("alice")).toMatchObject({
            tracks: [],
            exhausted: true,
        });
    });

    it.each([
        ["MusicBrainz recording", { recordingMbid: "same" }],
        ["audio", { audioHash: "sha256:same" }],
    ])(
        "covers other copies with the same %s, removed ones too",
        async (_name, identity) => {
            await seedArtists("a", 3);
            await seedArtist({ id: "gone", removed: true });
            await editTrack("a0-0", identity);
            await editTrack("gone-0", identity);
            await signal("alice", ["gone-0"], "thumbs_down");
            const served = await listen("alice", 2);
            expect([...new Set(served)].sort()).toEqual(["a1-0", "a2-0"]);
        },
    );

    it("follows links through a copy that is not in the pool", async () => {
        await seedArtists("a", 2);
        await seedArtist({ id: "middle", removed: true });
        await seedArtist({ id: "gone", removed: true });
        // a0 and gone share nothing. Only the removed middle copy joins them.
        await editTrack("a0-0", { recordingMbid: "one" });
        await editTrack("middle-0", {
            recordingMbid: "one",
            audioHash: "sha256:two",
        });
        await editTrack("gone-0", { audioHash: "sha256:two" });
        await signal("alice", ["gone-0"], "thumbs_down");
        const served = await listen("alice", 2);
        expect([...new Set(served)]).toEqual(["a1-0"]);
    });

    it("follows a chain of four links to a disliked copy", async () => {
        await seedArtists("a", 2);
        for (const id of ["m1", "m2", "m3", "gone"]) {
            await seedArtist({ id, removed: true });
        }
        await editTrack("a0-0", { recordingMbid: "one" });
        await editTrack("m1-0", { recordingMbid: "one", audioHash: "two" });
        await editTrack("m2-0", { recordingMbid: "three", audioHash: "two" });
        await editTrack("m3-0", { recordingMbid: "three", audioHash: "four" });
        await editTrack("gone-0", { audioHash: "four" });
        await signal("alice", ["gone-0"], "thumbs_down");
        const served = await listen("alice", 2);
        expect([...new Set(served)]).toEqual(["a1-0"]);
    });

    it("follows a TIDAL to YouTube Music link to a disliked track", async () => {
        await connectTidal("alice", true);
        await likeTidal("alice", 5);
        const { youtubeId } = await linkYouTube(5, "video");
        await seedArtist({ id: "gone", removed: true });
        await link({ trackId: "gone-0", trackYtMusicId: youtubeId });
        await signal("alice", ["gone-0"], "thumbs_down");
        await tune("alice", { sources: "ALL" });
        expect((await next("alice")).exhausted).toBe(true);
    });

    it("leaves out a library song whose YouTube Music copy is disliked", async () => {
        await seedArtists("a", 2);
        await seedListener("bob");
        await likeTidal("bob", 5);
        const { youtubeId } = await linkYouTube(5, "video");
        await link({ trackId: "a0-0", trackYtMusicId: youtubeId });
        await prisma.dislikedRemoteTrack.create({
            data: { userId: "alice", trackYtMusicId: youtubeId },
        });
        const served = await listen("alice", 2);
        expect([...new Set(served)]).toEqual(["a1-0"]);
    });

    it("lets a later like win", async () => {
        await seedArtists("a", 1);
        await signal("alice", ["a0-0"], "thumbs_down");
        await signal("alice", ["a0-0"], "thumbs_up");
        expect((await next("alice", { limit: 1 })).ids).toEqual(["a0-0"]);
    });

    it("finds the few songs left after many dislikes", async () => {
        await seedArtist({ id: "bulk", tracks: 1_200 });
        await seedArtists("a", 12);
        await signal(
            "alice",
            Array.from({ length: 1_200 }, (_, index) => `bulk-${index}`),
            "thumbs_down",
        );
        const { ids, relaxation } = await next("alice");
        expect(ids).toHaveLength(10);
        expect(ids.every((id) => id.startsWith("a"))).toBe(true);
        expect(relaxation).toBe("strict");
    });
}

function testSources() {
    it("plays local files only in a library session", async () => {
        await seedPeer("ACTIVE");
        await connectTidal("alice", true);
        await likeTidal("alice", 1);
        await signal("alice", ["remote-0"], "thumbs_up");
        await seedArtists("a", 3);
        const served = await listen("alice", 3);
        expect([...new Set(served)].sort()).toEqual(["a0-0", "a1-0", "a2-0"]);
    });

    it("adds online peers and liked provider songs, marked as remote", async () => {
        await seedPeer("ACTIVE");
        await connectTidal("alice", true);
        await likeTidal("alice", 7);
        await tune("alice", { sources: "ALL" });
        const { tracks, ids } = await next("alice", { limit: 4 });
        expect([...ids].sort()).toEqual([
            "remote-0",
            "remote-1",
            "remote-2",
            "tidal:7",
        ]);
        const sources = Object.fromEntries(
            tracks.map((track) => [track.id, track.streamSource]),
        );
        expect(sources).toMatchObject({
            "remote-0": "peer",
            "tidal:7": "tidal",
        });
    });

    it("does not let an offline peer hide the local songs", async () => {
        await seedPeer("OFFLINE");
        await seedArtist({
            id: "offline",
            tracks: 600,
            peerId: "peer",
            location: "FEDERATED",
        });
        await seedArtists("a", 10);
        await tune("alice", { sources: "ALL" });
        const { ids, relaxation } = await next("alice");
        expect(ids.every((id) => id.startsWith("a"))).toBe(true);
        expect(ids).toHaveLength(10);
        expect(relaxation).toBe("strict");
    });

    it("leaves out a disconnected provider and other listeners' likes", async () => {
        await seedListener("bob");
        await connectTidal("alice", false);
        await likeTidal("alice", 1);
        await likeTidal("bob", 2);
        await tune("alice", { sources: "ALL" });
        expect(await next("alice")).toMatchObject({
            exhausted: true,
            sources: "ALL",
        });
        await connectTidal("alice", true);
        expect((await next("alice", { limit: 1 })).ids).toEqual(["tidal:1"]);
    });

    it("plays the provider copy only while the peer copy cannot play", async () => {
        await seedPeer("OFFLINE");
        await connectTidal("alice", true);
        await likeTidal("alice", 1);
        const tidal = await prisma.trackTidal.findUniqueOrThrow({
            where: { tidalId: 1 },
        });
        await link({ trackId: "remote-0", trackTidalId: tidal.id });
        await tune("alice", { sources: "ALL" });
        expect((await next("alice", { limit: 1 })).ids).toEqual(["tidal:1"]);
        await prisma.federationPeer.update({
            where: { id: "peer" },
            data: { outboundStatus: "ACTIVE" },
        });
        const online = await next("alice", { limit: 3 });
        expect([...online.ids].sort()).toEqual([
            "remote-0",
            "remote-1",
            "remote-2",
        ]);
    });

    it("plays the local copy of a recording once", async () => {
        await seedPeer("ACTIVE");
        await seedArtists("a", 1);
        await editTrack("a0-0", { recordingMbid: "same" });
        await editTrack("remote-0", { recordingMbid: "same" });
        await tune("alice", { sources: "ALL" });
        const { ids } = await next("alice", { limit: 3 });
        expect([...ids].sort()).toEqual(["a0-0", "remote-1", "remote-2"]);
    });

    it("knows a TIDAL song by its YouTube Music copy across a refill", async () => {
        await connectTidal("alice", true);
        await likeTidal("alice", 1);
        await likeTidal("alice", 2);
        const { youtubeId } = await linkYouTube(1, "video");
        await tune("alice", { sources: "ALL" });
        const queued = await next("alice", {
            limit: 1,
            recentTracks: [{ source: "youtube", id: "video" }],
        });
        expect(queued.ids).toEqual(["tidal:2"]);
        await prisma.play.create({
            data: {
                userId: "alice",
                trackYtMusicId: youtubeId,
                source: "YOUTUBE_MUSIC",
            },
        });
        const heard = await next("alice", { limit: 1 });
        expect(heard.ids).toEqual(["tidal:2"]);
        expect(heard.relaxation).toBe("strict");
    });

    it("asks for another try when the only source fails", async () => {
        await connectTidal("alice", true);
        await tune("alice", { sources: "ALL" });
        const read = jest
            .spyOn(prisma.likedRemoteTrack, "findMany")
            .mockRejectedValue(new Error("synthetic"));
        await expect(next("alice")).rejects.toBeInstanceOf(
            StationSourcesUnavailableError,
        );
        read.mockRestore();
        expect((await next("alice")).exhausted).toBe(true);
    });

    it("keeps playing when the provider likes cannot be read", async () => {
        await seedArtists("a", 10);
        await connectTidal("alice", true);
        await tune("alice", { sources: "ALL" });
        jest.spyOn(prisma.likedRemoteTrack, "findMany").mockRejectedValue(
            new Error("synthetic"),
        );
        expect((await next("alice")).ids).toHaveLength(10);
        expect(
            await metricsRegistry.getSingleMetricAsString(
                "soundspan_station_source_failures_total",
            ),
        ).toMatch(/\{source="providers"\} \d/);
    });
}

/** Two local copies that only a removed third copy joins, and one more song. */
async function seedSplitRecording() {
    await seedArtists("a", 3);
    await seedArtist({ id: "gone", removed: true });
    await editTrack("a0-0", { recordingMbid: "one" });
    await editTrack("a1-0", { audioHash: "sha256:two" });
    await editTrack("gone-0", {
        recordingMbid: "one",
        audioHash: "sha256:two",
    });
}

function testSplitRecordings() {
    beforeEach(seedSplitRecording);

    it("plays one of two copies that a removed one joins", async () => {
        const { ids } = await next("alice", { limit: 2 });
        const copies = ids.filter((id) => id !== "a2-0");
        expect(ids).toContain("a2-0");
        expect(copies).toHaveLength(1);
    });

    it("does not follow a played copy with the other one", async () => {
        await play("alice", ["a0-0"], 1);
        const heard = await next("alice", { limit: 1 });
        expect(heard).toMatchObject({ ids: ["a2-0"], relaxation: "strict" });
    });

    it("does not follow a queued copy with the other one", async () => {
        const queued = await next("alice", {
            limit: 1,
            recentTracks: [{ source: "library", id: "a1-0" }],
        });
        expect(queued).toMatchObject({ ids: ["a2-0"], relaxation: "strict" });
    });
}

function testLibraryShapes() {
    it("keeps a tiny library going without a song twice in a row", async () => {
        await seedArtists("a", 3);
        const served = await listen("alice", 5);
        expect(served).toHaveLength(50);
        const adjacent = served.filter((id, index) => id === served[index + 1]);
        expect(adjacent).toEqual([]);
    });

    it("reports an empty library as exhausted", async () => {
        expect(await next("alice")).toMatchObject({
            tracks: [],
            exhausted: true,
        });
    });

    it("plays unanalyzed songs when an energy is set", async () => {
        await seedArtists("a", 10);
        await tune("alice", { energy: 100 });
        expect((await next("alice")).ids).toHaveLength(10);
    });

    it("prefers songs that fit the energy", async () => {
        await seedArtists("calm", 10);
        await seedArtists("loud", 10);
        const setArousal = (prefix: string, arousal: number) =>
            prisma.track.updateMany({
                where: { id: { startsWith: prefix } },
                data: { arousal },
            });
        await setArousal("calm", 0.1);
        await setArousal("loud", 0.9);
        await tune("alice", { energy: 100 });
        const { ids } = await next("alice");
        expect(ids.every((id) => id.startsWith("loud"))).toBe(true);
    });

    it("separates familiar songs from discoveries", async () => {
        await seedArtists("known", 10);
        await seedArtists("new", 10);
        await play(
            "alice",
            Array.from({ length: 10 }, (_, index) => `known${index}-0`),
            48,
        );
        await tune("alice", { familiarity: 0 });
        const fresh = await next("alice");
        expect(fresh.ids.every((id) => id.startsWith("new"))).toBe(true);
        await tune("alice", { familiarity: 100 });
        const familiar = await next("alice");
        expect(familiar.ids.every((id) => id.startsWith("known"))).toBe(true);
    });
}

suite("personal station", () => {
    let admin: Client | undefined;
    beforeAll(async () => {
        if (!url || !db) throw new Error("Missing disposable database");
        admin = await createScaleDatabase(url, db);
        await applyScaleMigrations(process.env.DATABASE_URL!);
    });
    beforeEach(async () => {
        await clearTasteLibrary();
        await seedListener("alice");
    });
    afterEach(() => jest.restoreAllMocks());
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && db) await dropScaleDatabase(admin, db);
    });
    describe("tuning", testSettings);
    describe("isolation", testIsolation);
    describe("dislikes", testDislikes);
    describe("sources", testSources);
    describe("split recordings", testSplitRecordings);
    describe("library shapes", testLibraryShapes);
});
