const mockAdd = jest.fn();
const mockGetSong = jest.fn();
jest.mock("../src/workers/queues", () => ({
    songDownloadQueue: { add: mockAdd },
}));
jest.mock("../src/services/youtubeDownload", () => ({
    youtubeDownloadService: { getSong: mockGetSong },
}));
jest.mock("../src/services/metadata/albumCoverResolver", () => ({
    resolveAlbumCover: async () => null,
}));

import { symlink } from "node:fs/promises";
import { join } from "node:path";
import type { Client } from "pg";
import { config } from "../src/config";
import {
    flacFile,
    mp3File,
} from "../src/services/__tests__/support/audioFixtures";
import {
    approveRequest,
    denyRequest,
    listAllRequests,
    listRequestsForUser,
} from "../src/services/musicRequestService";
import { MusicScannerService } from "../src/services/musicScanner";
import { saveFinishedPlay } from "../src/services/songSave/saveDecision";
import { prisma } from "../src/utils/db";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";
import {
    ADMIN_ID,
    clearLibrary,
    configureSaving,
    createLibrary,
    LISTENERS,
    listLibraryFiles,
    playTidalSong,
    playYoutubeSong,
    scanEverything,
    seedUsers,
    SONG,
    writeLibraryFile,
    YOUTUBE_IDENTITY,
    YOUTUBE_PATH,
} from "./songSaveFixtures";

const integrationUrl = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres =
    integrationUrl && databaseName ? describe : describe.skip;
const [listener, otherListener] = LISTENERS;
const youtubeCopy = { ...SONG, comment: YOUTUBE_IDENTITY };
const RG_MBID = "4f9d25d1-32c2-4093-83a5-34fcbaaf6f25";

async function outcomeOf(play: Promise<string>): Promise<string | undefined> {
    return (await saveFinishedPlay(await play))?.outcome;
}

function seedRequest(status: string, fields: Record<string, unknown> = {}) {
    return prisma.musicRequest.create({
        data: {
            userId: otherListener,
            type: "track",
            origin: "play",
            artistName: SONG.artist,
            albumTitle: SONG.album,
            rgMbid: "tidal:42",
            status,
            ...fields,
        },
    });
}

/** Ways to have a file in the library that no automatic download may touch. */
const CURATED_FILES: Array<[string, string, Buffer]> = [
    ["a lossy file of unknown origin", YOUTUBE_PATH, mp3File(SONG)],
    [
        "a lossless file",
        "Boxer/Fake Empire.flac",
        flacFile({ ...SONG, comment: YOUTUBE_IDENTITY }),
    ],
    [
        "a YouTube copy on another album",
        "Best Of/01.mp3",
        mp3File({ ...youtubeCopy, album: "Best Of" }),
    ],
    [
        "a YouTube copy of another length",
        YOUTUBE_PATH,
        mp3File({ ...youtubeCopy, seconds: 215 }),
    ],
    [
        "a YouTube copy of a live version",
        YOUTUBE_PATH,
        mp3File({ ...youtubeCopy, title: "Fake Empire (Live)" }),
    ],
    [
        "a YouTube copy of a remaster",
        YOUTUBE_PATH,
        mp3File({ ...youtubeCopy, title: "Fake Empire (2017 Remaster)" }),
    ],
];

function decisionTests() {
    it("creates one approved request and one hidden job owned by the admin", async () => {
        await expect(
            saveFinishedPlay(await playTidalSong(listener)),
        ).resolves.toEqual({ provider: "tidal", outcome: "saved" });

        const [job] = await prisma.downloadJob.findMany();
        const [request] = await prisma.musicRequest.findMany();
        expect(job).toMatchObject({
            userId: ADMIN_ID,
            type: "track",
            targetMbid: "tidal:42",
            status: "pending",
            cleared: true,
            metadata: { automatic: true, songTitle: SONG.title },
        });
        expect(job.metadata).not.toHaveProperty("replacesTrackId");
        expect(request).toMatchObject({
            userId: listener,
            origin: "play",
            type: "track",
            status: "approved",
            rgMbid: "tidal:42",
            trackTitle: SONG.title,
            reviewedById: null,
            downloadJobId: job.id,
        });
        expect(mockAdd).toHaveBeenCalledWith(
            "song-download",
            { jobId: job.id },
            { jobId: `songdl:${job.id}` },
        );
    });

    it("saves a song once when workers decide about it at the same time", async () => {
        const plays = await Promise.all(
            [listener, otherListener, listener, otherListener].map((user) =>
                playTidalSong(user),
            ),
        );
        const results = await Promise.all(plays.map(saveFinishedPlay));
        const outcomes = results.map((result) => result?.outcome);

        expect(outcomes.filter((outcome) => outcome === "saved")).toHaveLength(
            1,
        );
        expect(
            outcomes.every((outcome) =>
                ["saved", "already_saving", "already_saved"].includes(
                    outcome ?? "",
                ),
            ),
        ).toBe(true);
        await expect(prisma.downloadJob.count()).resolves.toBe(1);
        await expect(prisma.musicRequest.count()).resolves.toBe(1);
    });

    it.each([
        ["saveTidalPlays", false],
        ["tidalEnabled", false],
        ["tidalRefreshToken", null],
    ])("stays disabled while %s is %p", async (field, value) => {
        await configureSaving({ [field]: value });
        await expect(outcomeOf(playTidalSong(listener))).resolves.toBe(
            "disabled",
        );
    });

    it("saves nothing while music requests are turned off", async () => {
        config.features.requests = false;
        try {
            await expect(outcomeOf(playTidalSong(listener))).resolves.toBe(
                "disabled",
            );
        } finally {
            config.features.requests = true;
        }
    });

    it.each([{ title: "Unknown" }, { title: "  " }, { artist: "Unknown" }])(
        "skips a song without real names %j",
        async (names) => {
            await expect(
                outcomeOf(playTidalSong(listener, names)),
            ).resolves.toBe("no_metadata");
        },
    );

    it.each([
        ["approved", {}, "already_saved"],
        ["fulfilled", {}, "already_saved"],
        ["failed", {}, "recently_failed"],
        [
            "denied",
            { cooldownUntil: new Date(Date.now() + 60_000) },
            "declined",
        ],
        ["denied", { cooldownUntil: new Date(Date.now() - 60_000) }, "saved"],
        [
            "failed",
            { updatedAt: new Date(Date.now() - 25 * 3_600_000) },
            "saved",
        ],
    ])(
        "after another listener's %s request with %j decides %s",
        async (status, fields, outcome) => {
            await seedRequest(status, fields);
            await expect(outcomeOf(playTidalSong(listener))).resolves.toBe(
                outcome,
            );
        },
    );

    it("respects a declined album request", async () => {
        const play = await playTidalSong(listener);
        const artist = await prisma.artist.create({
            data: { mbid: "artist", name: SONG.artist },
        });
        const album = await prisma.album.create({
            data: {
                rgMbid: RG_MBID,
                artistId: artist.id,
                title: SONG.album,
                primaryType: "Album",
                location: "CATALOG",
            },
        });
        await prisma.trackTidal.updateMany({ data: { albumId: album.id } });
        await seedRequest("denied", {
            type: "album",
            origin: "user",
            rgMbid: RG_MBID,
            cooldownUntil: new Date(Date.now() + 60_000),
        });
        await expect(saveFinishedPlay(play)).resolves.toMatchObject({
            outcome: "declined",
        });
        config.requests.deniedCooldownDays = 0;
        try {
            await expect(saveFinishedPlay(play)).resolves.toMatchObject({
                outcome: "saved",
            });
        } finally {
            config.requests.deniedCooldownDays = 30;
        }
    });

    it("ignores stored cooldowns once an admin turns cooldowns off", async () => {
        const cooldownUntil = new Date(Date.now() + 60_000);
        await seedRequest("denied", { cooldownUntil });
        config.requests.deniedCooldownDays = 0;
        try {
            await expect(outcomeOf(playTidalSong(listener))).resolves.toBe(
                "saved",
            );
        } finally {
            config.requests.deniedCooldownDays = 30;
        }
    });

    it("counts only this listener's saved plays toward the daily limit", async () => {
        const rows = (userId: string, origin: string, count: number) =>
            Array.from({ length: count }, (_, index) => ({
                userId,
                origin,
                type: "track",
                artistName: "Artist",
                albumTitle: "Album",
                rgMbid: `${origin}:${userId}:${index}`,
                status: "fulfilled",
            }));
        await prisma.musicRequest.createMany({
            data: [
                ...rows(listener, "play", 100),
                ...rows(otherListener, "play", 99),
                ...rows(otherListener, "user", 50),
            ],
        });
        await expect(
            outcomeOf(playTidalSong(listener, { tidalId: 1 })),
        ).resolves.toBe("daily_cap");
        await expect(
            outcomeOf(playTidalSong(otherListener, { tidalId: 2 })),
        ).resolves.toBe("saved");
    });

    it("falls back to the oldest admin, and stops without one", async () => {
        const setRole = (role: string, where = {}) =>
            prisma.user.updateMany({ where, data: { role } });
        await setRole("user", { id: ADMIN_ID });
        await expect(outcomeOf(playTidalSong(listener))).resolves.toBe("saved");
        await expect(prisma.downloadJob.findFirst()).resolves.toMatchObject({
            userId: "admin-oldest",
        });
        await setRole("user", { id: "admin-oldest" });
        await expect(
            outcomeOf(playTidalSong(listener, { tidalId: 2 })),
        ).resolves.toBe("no_admin");
        await setRole("admin", { id: { in: [ADMIN_ID, "admin-oldest"] } });
    });
}

function youtubeTests() {
    const catalogSong = {
        title: SONG.title,
        artists: [SONG.artist],
        albumTitle: SONG.album,
        duration: SONG.seconds,
    };

    it("files a song under its catalog names", async () => {
        mockGetSong.mockResolvedValueOnce(catalogSong);
        await expect(
            outcomeOf(playYoutubeSong(listener, { artist: "A Channel" })),
        ).resolves.toBe("saved");
        await expect(prisma.musicRequest.findFirst()).resolves.toMatchObject({
            rgMbid: "ytmusic:dQw4w9WgXcQ",
            artistName: SONG.artist,
        });
    });

    it("looks again when only the catalog knows the length", async () => {
        await writeLibraryFile(
            "Hits/07.flac",
            flacFile({ ...SONG, artist: "Various Artists", album: "Hits" }),
        );
        await scanEverything();
        mockGetSong.mockResolvedValueOnce(catalogSong);
        await expect(
            outcomeOf(playYoutubeSong(listener, { seconds: 0 })),
        ).resolves.toBe("in_library");
    });

    it.each([
        [30, "declined", 0],
        [0, "saved", 1],
    ])(
        "with %i cooldown days a denial during the lookup means %s",
        async (days, outcome, jobs) => {
            const request = await seedRequest("failed", {
                rgMbid: "ytmusic:dQw4w9WgXcQ",
                updatedAt: new Date(Date.now() - 25 * 3_600_000),
            });
            mockGetSong.mockImplementationOnce(async () => {
                await denyRequest(ADMIN_ID, request.id);
                config.requests.deniedCooldownDays = days;
                return catalogSong;
            });
            try {
                await expect(
                    outcomeOf(playYoutubeSong(listener)),
                ).resolves.toBe(outcome);
            } finally {
                config.requests.deniedCooldownDays = 30;
            }
            await expect(prisma.downloadJob.count()).resolves.toBe(jobs);
        },
    );

    it("ignores a pasted video", async () => {
        mockGetSong.mockResolvedValueOnce(null);
        await expect(outcomeOf(playYoutubeSong(listener))).resolves.toBe(
            "not_a_song",
        );
        await expect(prisma.downloadJob.count()).resolves.toBe(0);
    });

    it("looks again when the catalog corrects the names", async () => {
        await writeLibraryFile("Boxer/01.flac", flacFile(SONG));
        await scanEverything();
        mockGetSong.mockResolvedValueOnce(catalogSong);
        await expect(
            outcomeOf(
                playYoutubeSong(listener, {
                    title: "the national fake empire official audio",
                    artist: "Some Channel",
                }),
            ),
        ).resolves.toBe("in_library");
    });

    it("never upgrades from YouTube", async () => {
        await writeLibraryFile(YOUTUBE_PATH, mp3File(youtubeCopy));
        await scanEverything();
        await expect(outcomeOf(playYoutubeSong(listener))).resolves.toBe(
            "in_library",
        );
        expect(mockGetSong).not.toHaveBeenCalled();
    });
}

function libraryTests() {
    it.each(CURATED_FILES)("leaves %s alone", async (_case, path, bytes) => {
        await writeLibraryFile(path, bytes);
        await scanEverything();
        await expect(outcomeOf(playTidalSong(listener))).resolves.toBe(
            "in_library",
        );
        await expect(prisma.downloadJob.count()).resolves.toBe(0);
        await expect(listLibraryFiles()).resolves.toEqual([path]);
    });

    it("upgrades exactly one YouTube copy of the same recording", async () => {
        await writeLibraryFile(YOUTUBE_PATH, mp3File(youtubeCopy));
        await scanEverything();
        const track = await prisma.track.findFirstOrThrow();

        await expect(outcomeOf(playTidalSong(listener))).resolves.toBe(
            "upgrade",
        );
        await expect(prisma.downloadJob.findFirst()).resolves.toMatchObject({
            metadata: {
                replacesTrackId: track.id,
                replacesPath: YOUTUBE_PATH,
                replacesIdentity: YOUTUBE_IDENTITY,
                recordingTitle: SONG.title,
                recordingArtist: SONG.artist,
                recordingAlbum: SONG.album,
                recordingDuration: SONG.seconds,
            },
        });
    });

    it.each([
        ["title", { title: "Another Song" }],
        ["length", { seconds: 90 }],
        ["artist", { artist: "Somebody Else" }],
        ["album", { album: "Another Album" }],
    ])(
        "does not upgrade when the file itself has another %s",
        async (_field, tags) => {
            await writeLibraryFile(YOUTUBE_PATH, mp3File(youtubeCopy));
            await scanEverything();
            // The scanner has not seen this file yet.
            await writeLibraryFile(
                YOUTUBE_PATH,
                mp3File({ ...youtubeCopy, ...tags }),
            );
            await expect(outcomeOf(playTidalSong(listener))).resolves.toBe(
                "in_library",
            );
        },
    );

    it.each([
        ["upgradeYoutubeSongs", false],
        ["tidalQuality", "HIGH"],
    ])("does not upgrade while %s is %p", async (field, value) => {
        await configureSaving({ [field]: value });
        await writeLibraryFile(YOUTUBE_PATH, mp3File(youtubeCopy));
        await scanEverything();
        await expect(outcomeOf(playTidalSong(listener))).resolves.toBe(
            "in_library",
        );
    });

    it("does not upgrade a soundtrack song that somebody else performs", async () => {
        await writeLibraryFile(
            YOUTUBE_PATH,
            mp3File({
                ...youtubeCopy,
                albumArtist: SONG.artist,
                artist: "Somebody Else",
            }),
        );
        await scanEverything();
        await expect(outcomeOf(playTidalSong(listener))).resolves.toBe(
            "in_library",
        );
    });

    it("does not upgrade when the library also has another copy", async () => {
        await writeLibraryFile(YOUTUBE_PATH, mp3File(youtubeCopy));
        await writeLibraryFile(
            "Best Of/03.flac",
            flacFile({ ...SONG, album: "Best Of" }),
        );
        await scanEverything();
        await expect(outcomeOf(playTidalSong(listener))).resolves.toBe(
            "in_library",
        );
    });

    it("does not upgrade a YouTube copy behind a link", async () => {
        const file = await writeLibraryFile(YOUTUBE_PATH, mp3File(youtubeCopy));
        await scanEverything();
        const linked = "The National/Boxer/02. Linked.mp3";
        await symlink(file, join(file, "..", "02. Linked.mp3"));
        await prisma.track.updateMany({ data: { filePath: linked } });
        await expect(outcomeOf(playTidalSong(listener))).resolves.toBe(
            "in_library",
        );
    });

    it.each([
        ["guest credits", { title: "Fake Empire (feat. Somebody)" }],
        ["joined artists", { artist: "The National, Somebody Else" }],
        ["another remaster", { title: "Fake Empire - 2017 Remaster" }],
        ["other case and accents", { title: "FAKÉ EMPIRE" }],
    ])("finds a song despite %s", async (_case, names) => {
        await writeLibraryFile("a.flac", flacFile(SONG));
        await scanEverything();
        await expect(outcomeOf(playTidalSong(listener, names))).resolves.toBe(
            "in_library",
        );
    });

    it("finds a song on a compilation by its title and length", async () => {
        await writeLibraryFile(
            "Hits/07.flac",
            flacFile({ ...SONG, artist: "Various Artists", album: "Hits" }),
        );
        await scanEverything();
        await expect(outcomeOf(playTidalSong(listener))).resolves.toBe(
            "in_library",
        );
    });

    it("tells songs with non-Latin titles apart", async () => {
        const names = { artist: "東京事変", album: "教育" };
        await writeLibraryFile(
            "a.flac",
            flacFile({ ...SONG, ...names, title: "群青日和" }),
        );
        await scanEverything();
        await expect(
            outcomeOf(playTidalSong(listener, { ...names, title: "入水願い" })),
        ).resolves.toBe("saved");
        await expect(
            outcomeOf(
                playTidalSong(listener, {
                    ...names,
                    title: "群青日和",
                    tidalId: 43,
                }),
            ),
        ).resolves.toBe("in_library");
    });

    it.each(["mapping", "isrc"])(
        "finds a renamed song by its %s",
        async (link) => {
            await writeLibraryFile(
                "a.flac",
                flacFile({ ...SONG, title: "Other", artist: "Someone" }),
            );
            await scanEverything();
            const play = await playTidalSong(listener, {
                isrc: "GBAAA0000001",
            });
            const track = await prisma.track.findFirstOrThrow();
            const tidal = await prisma.trackTidal.findFirstOrThrow();
            if (link === "isrc")
                await prisma.track.updateMany({
                    data: { isrc: "gbaaa0000001" },
                });
            else
                await prisma.trackMapping.create({
                    data: {
                        trackId: track.id,
                        trackTidalId: tidal.id,
                        confidence: 1,
                        source: "manual",
                    },
                });
            await expect(saveFinishedPlay(play)).resolves.toMatchObject({
                outcome: "in_library",
            });
        },
    );

    it("does not count removed tracks or discovery albums", async () => {
        await writeLibraryFile("a.flac", flacFile(SONG));
        await scanEverything();
        await prisma.album.updateMany({ data: { location: "DISCOVER" } });
        await expect(outcomeOf(playTidalSong(listener))).resolves.toBe("saved");
        await prisma.musicRequest.deleteMany({});
        await prisma.downloadJob.deleteMany({});
        await prisma.album.updateMany({ data: { location: "LIBRARY" } });
        await prisma.track.updateMany({ data: { removedAt: new Date() } });
        await expect(outcomeOf(playTidalSong(listener))).resolves.toBe("saved");
    });
}

function reviewTests() {
    const page = { limit: 50, offset: 0 };

    it("keeps the listener out of everything an admin sees", async () => {
        await seedRequest("failed", { userId: listener });
        const list = await listAllRequests({ ...page, origin: "play" });
        expect(list.requests).toHaveLength(1);
        expect(list.requests[0]).toMatchObject({ userId: null, user: null });
        expect(JSON.stringify(list)).not.toContain(listener);
        await expect(listAllRequests(page)).resolves.toMatchObject({
            total: 0,
        });
        await expect(
            listRequestsForUser(listener, { ...page, origin: "play" }),
        ).resolves.toMatchObject({ total: 1 });
        await expect(listRequestsForUser(listener)).resolves.toMatchObject({
            total: 0,
        });
    });

    /** Fail the listener's request, as an exhausted download does. */
    async function failRequest(): Promise<string> {
        const request = await prisma.musicRequest.findFirstOrThrow();
        await prisma.downloadJob.deleteMany({});
        await prisma.musicRequest.update({
            where: { id: request.id },
            data: { status: "failed" },
        });
        return request.id;
    }

    it("approves a failed song that is still missing as a plain download", async () => {
        await expect(outcomeOf(playTidalSong(listener))).resolves.toBe("saved");
        const result = await approveRequest(
            "admin-oldest",
            await failRequest(),
        );

        if (result.kind !== "updated") throw new Error("Not approved");
        expect(result.dispatch).toEqual({
            type: "track",
            jobId: result.request.downloadJobId,
        });
        const job = await prisma.downloadJob.findFirstOrThrow();
        expect(job).toMatchObject({
            type: "track",
            targetMbid: "tidal:42",
            userId: "admin-oldest",
            cleared: true,
            metadata: { automatic: true },
        });
        expect(job.metadata).not.toHaveProperty("replacesTrackId");
        await expect(prisma.notification.count()).resolves.toBe(0);
    });

    it("upgrades on approval even if the failed job is gone", async () => {
        await writeLibraryFile(YOUTUBE_PATH, mp3File(youtubeCopy));
        await scanEverything();
        await expect(outcomeOf(playTidalSong(listener))).resolves.toBe(
            "upgrade",
        );
        await approveRequest(ADMIN_ID, await failRequest());
        await expect(prisma.downloadJob.findFirst()).resolves.toMatchObject({
            metadata: {
                replacesPath: YOUTUBE_PATH,
                replacesIdentity: YOUTUBE_IDENTITY,
            },
        });
    });

    it("fulfills on approval when the library has the song by now", async () => {
        await expect(outcomeOf(playTidalSong(listener))).resolves.toBe("saved");
        const id = await failRequest();
        await writeLibraryFile("a.flac", flacFile(SONG));
        await scanEverything();
        // The provider row can be gone as well.
        await prisma.trackTidal.deleteMany({});

        await expect(approveRequest(ADMIN_ID, id)).resolves.toMatchObject({
            kind: "updated",
            request: { status: "fulfilled", reviewedById: ADMIN_ID },
            dispatch: null,
        });
        await expect(prisma.downloadJob.count()).resolves.toBe(0);
        await expect(prisma.notification.count()).resolves.toBe(0);
    });

    it("joins an active job of the song during approval", async () => {
        await expect(outcomeOf(playTidalSong(listener))).resolves.toBe("saved");
        const job = await prisma.downloadJob.findFirstOrThrow();
        const request = await seedRequest("failed");
        await expect(
            approveRequest(ADMIN_ID, request.id),
        ).resolves.toMatchObject({
            kind: "updated",
            duplicate: true,
            dispatch: null,
            request: { downloadJobId: job.id },
        });
    });

    it("declines a failed song silently and pauses further saving", async () => {
        const request = await seedRequest("failed");
        await expect(denyRequest(ADMIN_ID, request.id)).resolves.toMatchObject({
            kind: "updated",
            request: { status: "denied", cooldownUntil: expect.any(Date) },
        });
        await expect(prisma.notification.count()).resolves.toBe(0);
        await expect(outcomeOf(playTidalSong(listener))).resolves.toBe(
            "declined",
        );
    });

    it("forgets a deleted listener and keeps the shared download", async () => {
        await prisma.user.create({
            data: { id: "leaving", username: "leaving" },
        });
        await expect(outcomeOf(playTidalSong("leaving"))).resolves.toBe(
            "saved",
        );
        await prisma.user.delete({ where: { id: "leaving" } });
        await expect(prisma.musicRequest.count()).resolves.toBe(0);
        await expect(prisma.downloadJob.count()).resolves.toBe(1);
    });
}

function discoveryTests() {
    const path = "The National/Boxer/01. Fake Empire.flac";
    const scanSong = () =>
        new MusicScannerService().scanKnownFiles(
            config.music.musicPath,
            [path],
            { intoLibrary: true },
        );

    async function seedDiscovery(title: string) {
        await writeLibraryFile(
            "discovery/The National/01.flac",
            flacFile({ ...SONG, album: title, title: "Discovered" }),
        );
        await scanEverything();
        await expect(prisma.album.findMany()).resolves.toMatchObject([
            { title, location: "DISCOVER" },
        ]);
        await writeLibraryFile(path, flacFile(SONG));
    }

    const locationOf = async (title: string) =>
        (await prisma.album.findFirst({ where: { title } }))?.location;

    it("files a saved song of a discovery-only artist in the library", async () => {
        await seedDiscovery("Trouble Will Find Me");
        await scanSong();
        await expect(locationOf(SONG.album)).resolves.toBe("LIBRARY");
        await expect(locationOf("Trouble Will Find Me")).resolves.toBe(
            "DISCOVER",
        );
    });

    it("moves an existing discovery album into the library", async () => {
        await seedDiscovery(SONG.album);
        await scanSong();
        await expect(locationOf(SONG.album)).resolves.toBe("LIBRARY");
    });

    it("corrects a song that a full scan filed as a discovery", async () => {
        await seedDiscovery("Trouble Will Find Me");
        await scanEverything();
        await expect(locationOf(SONG.album)).resolves.toBe("DISCOVER");
        await scanSong();
        await scanEverything();
        await expect(locationOf(SONG.album)).resolves.toBe("LIBRARY");
    });
}

describeWithPostgres("saving finished songs on PostgreSQL", () => {
    let admin: Client | undefined;
    let root: string;

    beforeAll(async () => {
        const url = process.env.DATABASE_URL;
        if (!integrationUrl || !databaseName || !url)
            throw new Error("PostgreSQL integration environment is missing");
        admin = await createScaleDatabase(integrationUrl, databaseName);
        await applyScaleMigrations(url);
        await seedUsers();
    });
    beforeEach(async () => {
        mockAdd.mockResolvedValue({});
        root = await createLibrary();
        await configureSaving();
    });
    afterEach(() => clearLibrary(root));
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && databaseName) await dropScaleDatabase(admin, databaseName);
    });

    describe("decision", decisionTests);
    describe("YouTube Music", youtubeTests);
    describe("library check", libraryTests);
    describe("requests", reviewTests);
    describe("discovery", discoveryTests);
});
