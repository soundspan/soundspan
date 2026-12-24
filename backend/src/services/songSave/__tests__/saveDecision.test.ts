const mockConfig = {
    features: { requests: true },
    requests: { deniedCooldownDays: 30, dailyCapFromPlays: 3 },
};
const mockGetSystemSettings = jest.fn();
const mockEnqueue = jest.fn();
const mockGetSong = jest.fn();
const mockLoadFinishedPlay = jest.fn();
const mockLibrary = {
    checkTidalSong: jest.fn(),
    checkYoutubePresence: jest.fn(),
};
const mockFacts = {
    loadPriorSaves: jest.fn(),
    isAlbumDeclined: jest.fn(),
    countRecentSaves: jest.fn(),
    findSaveOwner: jest.fn(),
};
const mockCreateSongSave = jest.fn();
jest.mock("../../../config", () => ({ config: mockConfig }));
jest.mock("../../../utils/systemSettings", () => ({
    getSystemSettings: mockGetSystemSettings,
}));
jest.mock("../../songDownload/songDownloadQueueService", () => ({
    enqueueSongDownloadInBackground: mockEnqueue,
}));
jest.mock("../../youtubeDownload", () => ({
    youtubeDownloadService: { getSong: mockGetSong },
}));
jest.mock("../finishedPlay", () => ({
    loadFinishedPlay: mockLoadFinishedPlay,
}));
jest.mock("../libraryDecision", () => mockLibrary);
jest.mock("../saveFacts", () => mockFacts);
jest.mock("../saveRequest", () => ({ createSongSave: mockCreateSongSave }));

import { saveFinishedPlay } from "../saveDecision";

const videoId = "dQw4w9WgXcQ";
const song = {
    title: "Fake Empire",
    artist: "The National",
    album: "Boxer",
    duration: 205,
    isrc: null,
    row: null,
};
const catalogSong = {
    title: "Fake Empire",
    artists: ["The National", "Guest"],
    albumTitle: "Boxer (Deluxe)",
    duration: 206,
};
const settings = {
    saveTidalPlays: true,
    saveYoutubePlays: true,
    tidalEnabled: true,
    tidalAccessToken: "test-access",
    tidalRefreshToken: "test-refresh",
    ytMusicEnabled: true,
    savePlaysAdminId: "admin",
};
const tidalTarget = { provider: "tidal", trackId: 42 };
const tidalPlay = {
    userId: "listener",
    provider: "tidal",
    track: { target: tidalTarget, song, rgMbids: ["album-1"] },
};
const youtubePlay = {
    userId: "listener",
    provider: "youtube",
    track: { target: { provider: "youtube", videoId }, song, rgMbids: [] },
};

async function outcome(): Promise<string | undefined> {
    return (await saveFinishedPlay("play-1"))?.outcome;
}

beforeEach(() => {
    jest.resetAllMocks();
    mockConfig.features.requests = true;
    mockConfig.requests.deniedCooldownDays = 30;
    mockGetSystemSettings.mockResolvedValue(settings);
    mockLoadFinishedPlay.mockResolvedValue(tidalPlay);
    mockFacts.loadPriorSaves.mockResolvedValue([]);
    mockFacts.isAlbumDeclined.mockResolvedValue(false);
    mockFacts.countRecentSaves.mockResolvedValue(0);
    mockFacts.findSaveOwner.mockResolvedValue("admin");
    mockLibrary.checkTidalSong.mockResolvedValue({ song, upgrade: null });
    mockLibrary.checkYoutubePresence.mockImplementation(async (found) => ({
        song: found,
        upgrade: null,
    }));
    mockGetSong.mockResolvedValue(catalogSong);
    mockCreateSongSave.mockResolvedValue({ jobId: "job-1" });
});

describe("saving a finished TIDAL play", () => {
    it("stores the request and queues its download", async () => {
        await expect(saveFinishedPlay("play-1")).resolves.toEqual({
            provider: "tidal",
            outcome: "saved",
        });
        expect(mockFacts.loadPriorSaves).toHaveBeenCalledWith("tidal:42");
        expect(mockFacts.findSaveOwner).toHaveBeenCalledWith("admin");
        expect(mockCreateSongSave).toHaveBeenCalledWith({
            listenerId: "listener",
            ownerId: "admin",
            target: tidalTarget,
            song,
            upgrade: null,
        });
        expect(mockEnqueue).toHaveBeenCalledWith("job-1");
    });

    it("says when the download is an upgrade", async () => {
        const upgrade = { replacesTrackId: "track-1" };
        mockLibrary.checkTidalSong.mockResolvedValue({ song, upgrade });
        await expect(outcome()).resolves.toBe("upgrade");
        expect(mockCreateSongSave).toHaveBeenCalledWith(
            expect.objectContaining({ upgrade }),
        );
    });

    it("ignores a play that is gone", async () => {
        mockLoadFinishedPlay.mockResolvedValue(null);
        await expect(saveFinishedPlay("play-1")).resolves.toBeNull();
        expect(mockGetSystemSettings).not.toHaveBeenCalled();
    });

    it("reads no history while music requests are turned off", async () => {
        mockConfig.features.requests = false;
        await expect(outcome()).resolves.toBe("disabled");
        expect(mockFacts.loadPriorSaves).not.toHaveBeenCalled();
    });

    it("reads no history while saving is turned off", async () => {
        mockGetSystemSettings.mockResolvedValue({
            ...settings,
            saveTidalPlays: false,
        });
        await expect(outcome()).resolves.toBe("disabled");
        expect(mockFacts.loadPriorSaves).not.toHaveBeenCalled();
    });

    it("skips a play whose song has no real names", async () => {
        mockLoadFinishedPlay.mockResolvedValue({ ...tidalPlay, track: null });
        await expect(outcome()).resolves.toBe("no_metadata");
        expect(mockFacts.loadPriorSaves).not.toHaveBeenCalled();
    });

    it("stops at an earlier save before it looks at the album", async () => {
        mockFacts.loadPriorSaves.mockResolvedValue([
            {
                status: "approved",
                updatedAt: new Date(),
                cooldownUntil: null,
            },
        ]);
        await expect(outcome()).resolves.toBe("already_saved");
        expect(mockFacts.isAlbumDeclined).not.toHaveBeenCalled();
        expect(mockLibrary.checkTidalSong).not.toHaveBeenCalled();
    });

    it("respects a declined album before the daily limit", async () => {
        mockFacts.isAlbumDeclined.mockResolvedValue(true);
        await expect(outcome()).resolves.toBe("declined");
        expect(mockFacts.isAlbumDeclined).toHaveBeenCalledWith(
            ["album-1"],
            expect.any(Date),
        );
        expect(mockFacts.countRecentSaves).not.toHaveBeenCalled();
    });

    it("forgets declined albums and songs while cooldowns are off", async () => {
        mockConfig.requests.deniedCooldownDays = 0;
        mockFacts.isAlbumDeclined.mockResolvedValue(true);
        mockFacts.loadPriorSaves.mockResolvedValue([
            {
                status: "denied",
                updatedAt: new Date(),
                cooldownUntil: new Date(Date.now() + 60_000),
            },
        ]);
        await expect(outcome()).resolves.toBe("saved");
    });

    it.each([
        [2, "saved"],
        [3, "daily_cap"],
        [4, "daily_cap"],
    ])(
        "with %i recent saves and a limit of 3 decides %s",
        async (count, expected) => {
            mockFacts.countRecentSaves.mockResolvedValue(count);
            await expect(outcome()).resolves.toBe(expected);
        },
    );

    it("needs no owner for a song that the library has", async () => {
        mockLibrary.checkTidalSong.mockResolvedValue({ outcome: "in_library" });
        await expect(outcome()).resolves.toBe("in_library");
        expect(mockFacts.findSaveOwner).not.toHaveBeenCalled();
    });

    it("stores nothing without an administrator", async () => {
        mockFacts.findSaveOwner.mockResolvedValue(null);
        await expect(outcome()).resolves.toBe("no_admin");
        expect(mockCreateSongSave).not.toHaveBeenCalled();
    });

    it.each(["already_saving", "declined"])(
        "queues nothing when another decision was faster (%s)",
        async (refusal) => {
            mockCreateSongSave.mockResolvedValue({ refusal });
            await expect(outcome()).resolves.toBe(refusal);
            expect(mockEnqueue).not.toHaveBeenCalled();
        },
    );
});

describe("saving a finished YouTube Music play", () => {
    beforeEach(() => mockLoadFinishedPlay.mockResolvedValue(youtubePlay));

    it("saves the song under its catalog names", async () => {
        await expect(outcome()).resolves.toBe("saved");
        expect(mockGetSong).toHaveBeenCalledWith(videoId);
        expect(mockCreateSongSave).toHaveBeenCalledWith(
            expect.objectContaining({
                song: {
                    ...song,
                    artist: "The National, Guest",
                    album: "Boxer (Deluxe)",
                    duration: 206,
                },
            }),
        );
    });

    it("keeps the played length when the catalog has none", async () => {
        mockGetSong.mockResolvedValue({ ...catalogSong, duration: null });
        await expect(outcome()).resolves.toBe("saved");
        expect(mockLibrary.checkYoutubePresence).toHaveBeenLastCalledWith(
            expect.objectContaining({ duration: 205 }),
        );
    });

    it("asks the catalog only about songs that the library misses", async () => {
        mockLibrary.checkYoutubePresence.mockResolvedValue({
            outcome: "in_library",
        });
        await expect(outcome()).resolves.toBe("in_library");
        expect(mockGetSong).not.toHaveBeenCalled();
    });

    it("looks again under the catalog names", async () => {
        mockLibrary.checkYoutubePresence
            .mockResolvedValueOnce({ song, upgrade: null })
            .mockResolvedValueOnce({ outcome: "in_library" });
        await expect(outcome()).resolves.toBe("in_library");
        expect(mockCreateSongSave).not.toHaveBeenCalled();
    });

    it.each([
        ["a video that is not a song", null],
        ["a placeholder title", { ...catalogSong, title: "Unknown" }],
        ["no artist", { ...catalogSong, artists: [] }],
    ])("does not save %s", async (_case, found) => {
        mockGetSong.mockResolvedValue(found);
        await expect(outcome()).resolves.toBe("not_a_song");
        expect(mockFacts.findSaveOwner).not.toHaveBeenCalled();
    });

    it("reports an outage so that the queue tries again", async () => {
        const outage = new Error("streamer unavailable");
        mockGetSong.mockRejectedValue(outage);
        await expect(saveFinishedPlay("play-1")).rejects.toBe(outage);
    });
});
