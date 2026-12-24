import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "pg";
import {
    completePlay,
    recordPlay,
    recordPlayOnce,
    recordStreamPlay,
    recordSubsonicPlays,
    type PlayTarget,
} from "../src/services/playRecorder";
import { prisma } from "../src/utils/db";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

const mockForward = jest.fn();
jest.mock("../src/services/scrobbleForwarder", () => ({
    forwardScrobbleIsolated: (event: unknown) => mockForward(event),
}));

const mockSave = jest.fn();
jest.mock("../src/services/songSave/songSaveTrigger", () => ({
    saveFinishedPlayIsolated: (play: unknown) => mockSave(play),
}));

const url = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres = url && databaseName ? describe : describe.skip;

const CONCURRENT_CALLS = 8;
const playId = "0b5f0f3e-6a43-4b7e-9d0a-2f1f6f6f0a11";
const playedAt = new Date("2026-03-01T10:00:00.000Z");
const backfillPath = resolve(
    __dirname,
    "../prisma/migrations/20261223120100_backfill_play_snapshot/migration.sql",
);

const library: PlayTarget = { source: "LIBRARY", trackId: "track-1" };
const tidal: PlayTarget = {
    source: "TIDAL",
    trackTidalId: "tidal-1",
    tidalTrackId: 42,
    title: "Tidal song",
    artist: "Tidal artist",
    album: "Tidal album",
};
const youtube: PlayTarget = {
    source: "YOUTUBE_MUSIC",
    trackYtMusicId: "youtube-1",
    youtubeVideoId: "video-1",
    title: "YouTube song",
    artist: "YouTube artist",
    album: "YouTube album",
};
const librarySnapshot = {
    recordedTrackKey: "library:track-1",
    recordedTitle: "Song",
    recordedArtist: "Artist",
    recordedAlbum: "Album",
};
const tidalSnapshot = {
    recordedTrackKey: "tidal:42",
    recordedTitle: "Tidal song",
    recordedArtist: "Tidal artist",
    recordedAlbum: "Tidal album",
};
const youtubeSnapshot = {
    recordedTrackKey: "ytmusic:video-1",
    recordedTitle: "YouTube song",
    recordedArtist: "YouTube artist",
    recordedAlbum: "YouTube album",
};

async function seedUsersAndArtist(): Promise<void> {
    await prisma.user.createMany({
        data: ["alice", "bob"].map((id) => ({ id, username: id })),
    });
    await prisma.artist.create({
        data: { id: "artist-1", mbid: "artist-1", name: "Artist" },
    });
    await prisma.album.create({
        data: {
            id: "album-1",
            rgMbid: "album-1",
            title: "Album",
            artistId: "artist-1",
            primaryType: "Album",
        },
    });
}

async function seedTracks(): Promise<void> {
    await prisma.track.create({
        data: {
            id: "track-1",
            albumId: "album-1",
            title: "Song",
            trackNo: 1,
            duration: 200,
            fileModified: new Date(0),
            fileSize: 1000,
        },
    });
    await prisma.trackTidal.create({
        data: {
            id: "tidal-1",
            tidalId: 42,
            title: "Tidal song",
            artist: "Tidal artist",
            album: "Tidal album",
            duration: 180,
        },
    });
    await prisma.trackYtMusic.create({
        data: {
            id: "youtube-1",
            videoId: "video-1",
            title: "YouTube song",
            artist: "YouTube artist",
            album: "YouTube album",
            duration: 190,
        },
    });
}

async function deleteTracks(): Promise<void> {
    await prisma.track.deleteMany();
    await prisma.trackTidal.deleteMany();
    await prisma.trackYtMusic.deleteMany();
}

const recordOnce = (userId = "alice") =>
    recordPlayOnce({
        userId,
        clientPlayId: playId,
        target: library,
        playedAt,
    });

const repeat = <T>(call: () => Promise<T>) =>
    Promise.all(Array.from({ length: CONCURRENT_CALLS }, call));

async function runBackfill(): Promise<void> {
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
        await client.query(readFileSync(backfillPath, "utf8"));
    } finally {
        await client.end();
    }
}

describeWithPostgres("play recorder PostgreSQL behavior", () => {
    let admin: Client | undefined;

    beforeAll(async () => {
        admin = await createScaleDatabase(url!, databaseName!);
        await applyScaleMigrations(process.env.DATABASE_URL!);
        await seedUsersAndArtist();
    });

    beforeEach(async () => {
        await prisma.play.deleteMany();
        await deleteTracks();
        await seedTracks();
    });

    afterAll(async () => {
        await prisma.$disconnect();
        if (admin) await dropScaleDatabase(admin, databaseName!);
    });

    it("creates one play for concurrent requests with one id", async () => {
        const results = await repeat(() => recordOnce());

        expect(await prisma.play.count()).toBe(1);
        expect(results.filter((result) => result.created)).toHaveLength(1);
        expect(new Set(results.map((result) => result.play.id)).size).toBe(1);
    });

    it("scopes the id to the user and never links plays without an id", async () => {
        await recordOnce("alice");
        const other = await recordOnce("bob");
        await recordPlay({ userId: "alice", target: library, playedAt });
        await recordPlay({ userId: "alice", target: library, playedAt });

        expect(other.created).toBe(true);
        expect(await prisma.play.count()).toBe(4);
    });

    it("lets one of several concurrent completions forward a scrobble", async () => {
        const { play } = await recordOnce();

        const results = await repeat(() => completePlay("alice", playId));

        expect(mockForward).toHaveBeenCalledTimes(1);
        expect(mockForward).toHaveBeenCalledWith(
            expect.objectContaining({
                kind: "scrobble",
                listenedAt: playedAt,
                playId: play.id,
            }),
        );
        expect(mockSave).toHaveBeenCalledTimes(1);
        expect(mockSave).toHaveBeenCalledWith(
            expect.objectContaining({ id: play.id }),
        );
        const stored = await prisma.play.findUniqueOrThrow({
            where: { id: play.id },
        });
        expect(stored.completedAt).not.toBeNull();
        for (const result of results) {
            expect(result?.completedAt).toEqual(stored.completedAt);
        }
    });

    it("does not complete another user's play", async () => {
        await recordOnce("alice");

        await expect(completePlay("bob", playId)).resolves.toBeNull();
        expect(mockForward).not.toHaveBeenCalled();
        expect(await prisma.play.count({ where: { completedAt: null } })).toBe(
            1,
        );
    });

    it("keeps the snapshot and still scrobbles after the track is deleted", async () => {
        await recordOnce();
        await recordPlay({ userId: "bob", target: tidal, playedAt });
        await recordPlay({ userId: "bob", target: youtube, playedAt });
        await recordStreamPlay("bob", "track-1");
        await recordSubsonicPlays("bob", [{ trackId: "track-1", playedAt }]);
        // Plays without a client id are never offered for saving.
        expect(mockSave).not.toHaveBeenCalled();

        await deleteTracks();
        await completePlay("alice", playId);

        const plays = await prisma.play.findMany();
        expect(plays).toHaveLength(5);
        for (const play of plays) {
            expect(play).toMatchObject({
                trackId: null,
                trackTidalId: null,
                trackYtMusicId: null,
            });
        }
        expect(plays).toEqual(
            expect.arrayContaining([
                expect.objectContaining(tidalSnapshot),
                expect.objectContaining(youtubeSnapshot),
            ]),
        );
        expect(
            plays.filter(
                (play) =>
                    play.recordedTrackKey === "library:track-1" &&
                    play.recordedTitle === "Song",
            ),
        ).toHaveLength(3);
        expect(mockForward).toHaveBeenCalledWith(
            expect.objectContaining({
                track: expect.objectContaining({
                    title: "Song",
                    artist: "Artist",
                }),
            }),
        );
    });

    it("backfills surviving references and leaves other rows alone", async () => {
        const row = { userId: "alice", playedAt };
        await prisma.play.createMany({
            data: [
                { ...row, id: "local", trackId: "track-1" },
                { ...row, id: "tidal", trackTidalId: "tidal-1" },
                { ...row, id: "youtube", trackYtMusicId: "youtube-1" },
                { ...row, id: "orphan" },
                {
                    ...row,
                    id: "recorded",
                    trackId: "track-1",
                    recordedTrackKey: "library:track-1",
                    recordedTitle: "Title when played",
                },
            ],
        });

        await runBackfill();

        const plays = await prisma.play.findMany();
        const byId = new Map(plays.map((play) => [play.id, play]));
        expect(byId.get("local")).toMatchObject(librarySnapshot);
        expect(byId.get("tidal")).toMatchObject(tidalSnapshot);
        expect(byId.get("youtube")).toMatchObject(youtubeSnapshot);
        expect(byId.get("orphan")).toMatchObject({
            recordedTrackKey: null,
            recordedTitle: null,
            recordedArtist: null,
            recordedAlbum: null,
        });
        expect(byId.get("recorded")).toMatchObject({
            recordedTitle: "Title when played",
            recordedArtist: null,
        });
    });
});
