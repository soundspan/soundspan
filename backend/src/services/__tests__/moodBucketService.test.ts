const mockPrisma = {
    track: { findUnique: jest.fn(), findMany: jest.fn() },
    moodBucket: {
        upsert: jest.fn(),
        deleteMany: jest.fn(),
        count: jest.fn(),
        findMany: jest.fn(),
    },
    userMoodMix: { upsert: jest.fn(), findUnique: jest.fn() },
    $transaction: jest.fn(),
    $connect: jest.fn(),
};

jest.mock("../../utils/db", () => ({
    prisma: mockPrisma,
    Prisma: jest.requireActual("@prisma/client").Prisma,
}));

jest.mock("../../utils/logger", () => ({
    logger: {
        child: jest.fn().mockReturnThis(),
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    },
}));

jest.mock("../../utils/shuffle", () => ({
    shuffleArray: jest.fn((arr: unknown[]) => [...arr]),
}));

jest.mock("../programmaticPlaylistArtistCap", () => ({
    applyArtistCap: jest.fn((tracks: unknown[]) => tracks),
}));

jest.mock("../../utils/separateArtists", () => ({
    separateArtists: jest.fn((tracks: unknown[]) => tracks),
}));

import { Prisma } from "../../utils/db";
import { separateArtists } from "../../utils/separateArtists";
import {
    MOOD_CONFIG,
    MoodBucketService,
    VALID_MOODS,
} from "../moodBucketService";
import { applyArtistCap } from "../programmaticPlaylistArtistCap";

type TestTrack = {
    id: string;
    updatedAt: Date;
    analyzedAt: Date | null;
    analysisStatus?: string;
    analysisMode: string | null;
    analysisVersion: string | null;
    moodHappy: number | null;
    moodSad: number | null;
    moodRelaxed: number | null;
    moodAggressive: number | null;
    moodParty: number | null;
    moodAcoustic: number | null;
    moodElectronic: number | null;
    valence: number | null;
    energy: number | null;
    arousal: number | null;
    danceability: number | null;
    acousticness: number | null;
    instrumentalness: number | null;
    bpm: number | null;
    keyScale: string | null;
    moodTags: string[];
};

const makeTrack = (overrides: Partial<TestTrack> = {}): TestTrack => ({
    id: "track-1",
    updatedAt: new Date(0),
    analyzedAt: new Date(0),
    analysisStatus: "completed",
    analysisMode: "standard",
    analysisVersion: "1.0",
    moodHappy: 0.8,
    moodSad: 0.1,
    moodRelaxed: 0.2,
    moodAggressive: 0.2,
    moodParty: 0.8,
    moodAcoustic: 0.2,
    moodElectronic: 0.1,
    valence: 0.7,
    energy: 0.8,
    arousal: 0.8,
    danceability: 0.9,
    acousticness: 0.2,
    instrumentalness: 0.2,
    bpm: 130,
    keyScale: "major",
    moodTags: [],
    ...overrides,
});

type PrivateMoodBucketService = {
    evaluateMoodRules: (
        track: TestTrack,
        rules: Record<string, unknown>,
    ) => number;
};

const asPrivate = (instance: MoodBucketService): PrivateMoodBucketService =>
    instance as unknown as PrivateMoodBucketService;

describe("MoodBucketService", () => {
    const lockTrack = jest.fn();
    const rows = new Map<string, TestTrack>();
    function storedTrack(overrides: Partial<TestTrack> = {}) {
        const row = makeTrack(overrides);
        rows.set(row.id, row);
        return row;
    }
    let service: MoodBucketService;

    beforeEach(() => {
        jest.clearAllMocks();
        rows.clear();
        lockTrack
            .mockReset()
            .mockImplementation(async (_sql: unknown, id: string) => [{ id }]);
        mockPrisma.track.findUnique.mockReset();
        mockPrisma.track.findMany.mockReset();
        mockPrisma.moodBucket.deleteMany.mockReset();
        mockPrisma.$transaction.mockReset();
        service = new MoodBucketService();
        mockPrisma.$connect.mockResolvedValue(undefined);
        mockPrisma.$transaction.mockImplementation(async (batch: unknown) =>
            typeof batch === "function"
                ? batch({
                      $queryRaw: lockTrack,
                      moodBucket: mockPrisma.moodBucket,
                      track: {
                          findUnique: async ({
                              where,
                          }: {
                              where: { id: string };
                          }) => rows.get(where.id) ?? null,
                      },
                  })
                : Promise.all(Array.isArray(batch) ? batch : []),
        );
        mockPrisma.moodBucket.deleteMany.mockResolvedValue({ count: 0 });
        mockPrisma.moodBucket.upsert.mockResolvedValue({});
    });

    it("counts only visible tracks in mood presets", async () => {
        mockPrisma.moodBucket.count.mockResolvedValue(3);

        const presets = await service.getMoodPresets();

        expect(presets).toHaveLength(VALID_MOODS.length);
        expect(mockPrisma.moodBucket.count).toHaveBeenCalledWith({
            where: {
                mood: VALID_MOODS[0],
                score: { gte: 0.5 },
                track: { removedAt: null, AND: expect.any(Array) },
            },
        });
    });

    describe("read recovery and write ownership", () => {
        it.each(["", "  "])(
            "rejects an invalid track identity before access [%s]",
            async (id) => {
                await expect(service.assignTrackToMoods(id)).rejects.toThrow(
                    "Invalid track",
                );
                await expect(service.clearTrackMoods(id)).rejects.toThrow(
                    "Invalid track",
                );
                expect(mockPrisma.track.findUnique).not.toHaveBeenCalled();
                expect(mockPrisma.moodBucket.deleteMany).not.toHaveBeenCalled();
            },
        );

        it.each([
            makeTrack({ id: "unrelated" }),
            makeTrack({ analyzedAt: new Date(NaN) }),
            makeTrack({ valence: NaN }),
            makeTrack({ analysisMode: "enhanced", energy: Infinity }),
        ])("rejects invalid analysis input before writing", async (track) => {
            mockPrisma.track.findUnique.mockResolvedValueOnce(track);
            await expect(service.assignTrackToMoods("track-1")).rejects.toThrow(
                "Invalid track",
            );
            expect(mockPrisma.$transaction).not.toHaveBeenCalled();
        });

        it("uses bounded pages even for oversized batches", async () => {
            mockPrisma.track.findMany.mockResolvedValueOnce([]);
            await service.backfillAllTracks(1_000);
            expect(mockPrisma.track.findMany).toHaveBeenCalledWith(
                expect.objectContaining({ take: 100 }),
            );
        });

        it("rejects a repeated cursor before replaying a batch", async () => {
            mockPrisma.track.findMany
                .mockResolvedValueOnce([storedTrack()])
                .mockResolvedValueOnce([storedTrack()])
                .mockResolvedValueOnce([]);
            await expect(service.backfillAllTracks(1)).rejects.toThrow(
                "did not advance",
            );
            expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
        });

        it("recovers a page read without repeating a completed track", async () => {
            jest.useFakeTimers();
            try {
                mockPrisma.track.findMany
                    .mockResolvedValueOnce([storedTrack()])
                    .mockRejectedValueOnce(new Error("Connection reset"))
                    .mockResolvedValueOnce([]);
                const pending = expect(
                    service.backfillAllTracks(1),
                ).resolves.toMatchObject({ processed: 1 });
                await jest.advanceTimersByTimeAsync(250);
                await pending;
                expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
                expect(mockPrisma.track.findMany).toHaveBeenCalledTimes(3);
            } finally {
                jest.useRealTimers();
            }
        });

        it.each([
            new Prisma.PrismaClientKnownRequestError("busy", {
                code: "P1001",
                clientVersion: "test",
            }),
            new Prisma.PrismaClientRustPanicError("unavailable", "test"),
            new Prisma.PrismaClientUnknownRequestError(
                "Engine has already exited",
                { clientVersion: "test" },
            ),
            new Error("Response from the Engine was empty"),
            new Error("Can't reach database server"),
        ])(
            "recovers a transient lookup before writing once",
            async (failure) => {
                jest.useFakeTimers();
                try {
                    mockPrisma.track.findUnique
                        .mockRejectedValueOnce(failure)
                        .mockResolvedValueOnce(storedTrack());
                    const pending = service.assignTrackToMoods("track-1");
                    await jest.advanceTimersByTimeAsync(250);
                    expect((await pending).length).toBeGreaterThan(0);
                    expect(mockPrisma.$connect).toHaveBeenCalledTimes(1);
                    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
                } finally {
                    jest.useRealTimers();
                }
            },
        );

        it.each([
            new Prisma.PrismaClientKnownRequestError("constraint", {
                code: "P2002",
                clientVersion: "test",
            }),
            new Prisma.PrismaClientUnknownRequestError("Connection reset", {
                clientVersion: "test",
            }),
            Object.assign(new Error("Connection reset"), {
                name: "AbortError",
            }),
            new Error("bad input"),
        ])(
            "propagates a terminal read without reconnect or write",
            async (failure) => {
                mockPrisma.track.findUnique.mockRejectedValueOnce(failure);
                await expect(
                    service.assignTrackToMoods("track-1"),
                ).rejects.toBe(failure);
                expect(mockPrisma.track.findUnique).toHaveBeenCalledTimes(1);
                expect(mockPrisma.$connect).not.toHaveBeenCalled();
                expect(mockPrisma.$transaction).not.toHaveBeenCalled();
            },
        );

        it("bounds unsuccessful reads at three attempts", async () => {
            jest.useFakeTimers();
            try {
                const failure = new Error("Connection reset");
                mockPrisma.track.findUnique.mockRejectedValue(failure);
                const result = expect(
                    service.assignTrackToMoods("track-1"),
                ).rejects.toBe(failure);
                await jest.advanceTimersByTimeAsync(750);
                await result;
                expect(mockPrisma.track.findUnique).toHaveBeenCalledTimes(3);
                expect(mockPrisma.$connect).toHaveBeenCalledTimes(2);
                expect(mockPrisma.$transaction).not.toHaveBeenCalled();
            } finally {
                jest.useRealTimers();
            }
        });

        it("does not submit the same assignment twice after an ambiguous commit", async () => {
            mockPrisma.track.findUnique.mockResolvedValueOnce(storedTrack());
            const failure = new Error("Connection reset");
            mockPrisma.$transaction.mockRejectedValueOnce(failure);
            await expect(service.assignTrackToMoods("track-1")).rejects.toBe(
                failure,
            );
            expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
            expect(mockPrisma.$connect).not.toHaveBeenCalled();
        });

        it("does not send a second deletion over a replacement assignment", async () => {
            const failure = new Error("Connection reset");
            mockPrisma.moodBucket.deleteMany.mockRejectedValueOnce(failure);
            await expect(service.clearTrackMoods("track-1")).rejects.toBe(
                failure,
            );
            expect(mockPrisma.moodBucket.deleteMany).toHaveBeenCalledTimes(1);
            expect(mockPrisma.moodBucket.deleteMany).toHaveBeenCalledWith({
                where: { trackId: "track-1" },
            });
            expect(mockPrisma.$connect).not.toHaveBeenCalled();
        });

        it("does not replay the rest of a batch after a failed transaction", async () => {
            mockPrisma.track.findMany
                .mockResolvedValueOnce([
                    makeTrack(),
                    makeTrack({ id: "track-2" }),
                ])
                .mockResolvedValueOnce([]);
            const failure = new Error("Connection reset");
            mockPrisma.$transaction.mockRejectedValueOnce(failure);
            await expect(service.backfillAllTracks()).rejects.toBe(failure);
            expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
            expect(mockPrisma.$connect).not.toHaveBeenCalled();
        });

        it("stops a backfill after the current transaction during drain", async () => {
            const { setRuntimeDrainState } =
                await import("../../utils/runtimeLifecycle");
            mockPrisma.track.findMany
                .mockResolvedValueOnce([
                    makeTrack(),
                    makeTrack({ id: "track-2" }),
                ])
                .mockResolvedValueOnce([]);
            mockPrisma.$transaction.mockImplementationOnce(async () => {
                setRuntimeDrainState(true);
                return undefined;
            });
            try {
                await expect(service.backfillAllTracks(2)).rejects.toThrow(
                    "draining",
                );
                expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
                expect(mockPrisma.track.findMany).toHaveBeenCalledTimes(1);
            } finally {
                setRuntimeDrainState(false);
            }
        });

        it.each([0, -1, 0.1, NaN, Infinity])(
            "rejects invalid page size %s before reading",
            async (size) => {
                mockPrisma.track.findMany.mockResolvedValue([]);
                await expect(service.backfillAllTracks(size)).rejects.toThrow(
                    RangeError,
                );
                expect(mockPrisma.track.findMany).not.toHaveBeenCalled();
            },
        );
    });

    describe("calculateMoodScores and rules", () => {
        it("uses enhanced primary rules when reliable enhanced version prefix is present", () => {
            const enhancedScores = service.calculateMoodScores(
                makeTrack({
                    analysisMode: "enhanced",
                    analysisVersion: "2.1b6-enhanced-v3-hotfix",
                    moodHappy: 0.9,
                    moodSad: 0.1,
                    valence: 0.2,
                    energy: 0.2,
                }),
            );

            const nonEnhancedScores = service.calculateMoodScores(
                makeTrack({
                    analysisMode: "enhanced",
                    analysisVersion: "2.1b5-enhanced-v2",
                    moodHappy: 0.9,
                    moodSad: 0.1,
                    valence: 0.2,
                    energy: 0.2,
                }),
            );

            expect(enhancedScores.happy).toBeGreaterThan(0.5);
            expect(nonEnhancedScores.happy).toBe(0);
        });

        it("uses mood tags when individual mood fields are absent", () => {
            const scores = service.calculateMoodScores(
                makeTrack({
                    moodHappy: null,
                    moodSad: null,
                    moodRelaxed: null,
                    moodAggressive: null,
                    moodParty: null,
                    moodAcoustic: null,
                    moodElectronic: null,
                    valence: null,
                    energy: null,
                    arousal: null,
                    danceability: null,
                    acousticness: null,
                    instrumentalness: null,
                    bpm: null,
                    keyScale: null,
                    moodTags: ["HAPPY", "upbeat", "joyful"],
                }),
            );

            expect(scores.happy).toBeCloseTo(0.7, 5);
            expect(scores.sad).toBe(0);
        });

        it("falls back to rules when neither individual moods nor mood tags exist", () => {
            const scores = service.calculateMoodScores(
                makeTrack({
                    moodHappy: null,
                    moodSad: null,
                    moodTags: [],
                    valence: 0.8,
                    energy: 0.9,
                }),
            );

            expect(scores.happy).toBeGreaterThan(0.5);
        });

        it("returns zero scores when mood tags have no keyword matches", () => {
            const scores = service.calculateMoodScores(
                makeTrack({
                    moodHappy: null,
                    moodSad: null,
                    moodTags: ["mysterious", "cinematic"],
                    valence: null,
                    energy: null,
                }),
            );

            expect(Object.values(scores).every((score) => score === 0)).toBe(
                true,
            );
        });

        it("evaluates mood rules across string and numeric constraint branches", () => {
            const privateService = asPrivate(service);
            expect(
                privateService.evaluateMoodRules(
                    makeTrack({ keyScale: "minor" }),
                    { keyScale: "minor" },
                ),
            ).toBe(1);

            expect(
                privateService.evaluateMoodRules(
                    makeTrack({ keyScale: "major" }),
                    { keyScale: "minor" },
                ),
            ).toBe(0);

            expect(
                privateService.evaluateMoodRules(makeTrack({ energy: 0.5 }), {
                    energy: { min: 0.4, max: 0.6 },
                }),
            ).toBe(1);

            expect(
                privateService.evaluateMoodRules(makeTrack({ energy: 0.1 }), {
                    energy: { min: 0.4, max: 0.6 },
                }),
            ).toBe(0);

            expect(
                privateService.evaluateMoodRules(makeTrack({ energy: 0.9 }), {
                    energy: { min: 0.4, max: 0.6 },
                }),
            ).toBe(0);

            expect(
                privateService.evaluateMoodRules(makeTrack({ valence: 0.9 }), {
                    valence: { min: 0.6 },
                }),
            ).toBeCloseTo(0.65, 5);

            expect(
                privateService.evaluateMoodRules(makeTrack({ valence: 0.2 }), {
                    valence: { min: 0.6 },
                }),
            ).toBe(0);

            expect(
                privateService.evaluateMoodRules(makeTrack({ arousal: 0.2 }), {
                    arousal: { max: 0.5 },
                }),
            ).toBeCloseTo(0.65, 5);

            expect(
                privateService.evaluateMoodRules(makeTrack({ arousal: 0.8 }), {
                    arousal: { max: 0.5 },
                }),
            ).toBe(0);

            expect(
                privateService.evaluateMoodRules(makeTrack({ energy: null }), {
                    energy: { min: 0.6 },
                }),
            ).toBe(0);
        });
    });

    describe("getMoodMix and user mix flows", () => {
        it("throws for invalid mood value", async () => {
            const invalidMood =
                "invalid" as unknown as (typeof VALID_MOODS)[number];
            await expect(service.getMoodMix(invalidMood)).rejects.toThrow(
                "Invalid mood: invalid",
            );
        });

        it("returns null when mood pool has fewer than eight tracks", async () => {
            mockPrisma.moodBucket.findMany.mockResolvedValue(
                Array.from({ length: 7 }, (_, i) => ({
                    trackId: `t-${i}`,
                    score: 0.8,
                })),
            );

            await expect(service.getMoodMix("happy")).resolves.toBeNull();
            expect(mockPrisma.track.findMany).not.toHaveBeenCalled();
        });

        it("returns valid mix and applies artist diversity pipeline", async () => {
            const buckets = Array.from({ length: 10 }, (_, i) => ({
                trackId: `track-${i + 1}`,
                score: 1 - i * 0.05,
            }));
            const tracks = buckets.map((bucket, i) => ({
                id: bucket.trackId,
                album: {
                    coverUrl: i < 5 ? `cover-${i + 1}.jpg` : null,
                    artist: { id: i < 3 ? "artist-a" : `artist-${i}` },
                },
            }));
            mockPrisma.moodBucket.findMany.mockResolvedValue(buckets);
            mockPrisma.track.findMany.mockResolvedValue(tracks);

            const mix = await service.getMoodMix("chill", 8);
            expect(mix).not.toBeNull();
            if (!mix) {
                throw new Error("Expected non-null mix");
            }
            expect(mix.mood).toBe("chill");
            expect(mix.trackCount).toBe(10);
            expect(mix.coverUrls.length).toBeLessThanOrEqual(4);
            expect((applyArtistCap as jest.Mock).mock.calls[0][1]).toEqual(
                expect.objectContaining({ maxPerArtist: 2, targetCount: 8 }),
            );
            expect(separateArtists).toHaveBeenCalled();
        });

        it("saveUserMoodMix returns null when mix generation fails", async () => {
            jest.spyOn(service, "getMoodMix").mockResolvedValue(null);
            await expect(
                service.saveUserMoodMix("user-1", "focus"),
            ).resolves.toBeNull();
            expect(mockPrisma.userMoodMix.upsert).not.toHaveBeenCalled();
        });

        it("getUserMoodMix returns null for missing and invalid persisted moods", async () => {
            mockPrisma.userMoodMix.findUnique.mockResolvedValueOnce(null);
            await expect(service.getUserMoodMix("u1")).resolves.toBeNull();

            mockPrisma.userMoodMix.findUnique.mockResolvedValueOnce({
                mood: "not-real",
                generatedAt: new Date(),
                trackIds: ["a"],
                coverUrls: [],
            });
            await expect(service.getUserMoodMix("u1")).resolves.toBeNull();
        });

        it("getUserMoodMix returns valid response for saved mood", async () => {
            mockPrisma.userMoodMix.findUnique.mockResolvedValue({
                mood: "party",
                generatedAt: new Date("2026-01-01T00:00:00.000Z"),
                trackIds: ["t1", "t2"],
                coverUrls: ["c1"],
            });

            const mix = await service.getUserMoodMix("u2");
            expect(mix).toEqual(
                expect.objectContaining({
                    type: "mood",
                    mood: "party",
                    trackCount: 2,
                    name: `Your ${MOOD_CONFIG.party.name} Mix`,
                }),
            );
        });
    });

    describe("backfillAllTracks and assignTrackToMoods", () => {
        it("does not write a missing locked track", async () => {
            mockPrisma.track.findUnique.mockResolvedValueOnce(storedTrack());
            lockTrack.mockResolvedValueOnce([]);
            expect(await service.assignTrackToMoods("track-1")).toEqual([]);
            expect(mockPrisma.moodBucket.upsert).not.toHaveBeenCalled();
            expect(mockPrisma.moodBucket.deleteMany).not.toHaveBeenCalled();
        });

        it("stops before writing when drain starts while waiting for a track", async () => {
            const { setRuntimeDrainState } =
                await import("../../utils/runtimeLifecycle");
            mockPrisma.track.findUnique.mockResolvedValueOnce(storedTrack());
            lockTrack.mockImplementationOnce(async () => {
                setRuntimeDrainState(true);
                return [{ id: "track-1" }];
            });
            try {
                await expect(
                    service.assignTrackToMoods("track-1"),
                ).rejects.toThrow("draining");
                expect(mockPrisma.moodBucket.upsert).not.toHaveBeenCalled();
                expect(mockPrisma.moodBucket.deleteMany).not.toHaveBeenCalled();
            } finally {
                setRuntimeDrainState(false);
            }
        });

        it("returns zeroes when first backfill batch is empty", async () => {
            mockPrisma.track.findMany.mockResolvedValueOnce([]);
            await expect(service.backfillAllTracks(10)).resolves.toEqual({
                processed: 0,
                assigned: 0,
            });
            expect(mockPrisma.moodBucket.upsert).not.toHaveBeenCalled();
        });

        it("backfills multiple batches and only upserts moods with score > 0", async () => {
            mockPrisma.track.findMany
                .mockResolvedValueOnce([
                    storedTrack({
                        id: "b1",
                        moodHappy: null,
                        moodSad: null,
                        moodTags: ["happy"],
                    }),
                ])
                .mockResolvedValueOnce([
                    storedTrack({
                        id: "b2",
                        moodHappy: null,
                        moodSad: null,
                        moodRelaxed: null,
                        moodAggressive: null,
                        moodParty: null,
                        moodAcoustic: null,
                        moodElectronic: null,
                        moodTags: [],
                        valence: null,
                        energy: null,
                        arousal: null,
                        danceability: null,
                        acousticness: null,
                        instrumentalness: null,
                        bpm: null,
                        keyScale: null,
                    }),
                ])
                .mockResolvedValueOnce([]);

            const result = await service.backfillAllTracks(1);
            expect(result.processed).toBe(2);
            expect(result.assigned).toBe(1);
            expect(mockPrisma.track.findMany).toHaveBeenNthCalledWith(
                1,
                expect.objectContaining({ orderBy: { id: "asc" }, take: 1 }),
            );
            expect(mockPrisma.track.findMany).toHaveBeenNthCalledWith(
                2,
                expect.objectContaining({
                    where: expect.objectContaining({ id: { gt: "b1" } }),
                    take: 1,
                }),
            );
            expect(mockPrisma.track.findMany).toHaveBeenNthCalledWith(
                3,
                expect.objectContaining({
                    where: expect.objectContaining({ id: { gt: "b2" } }),
                    take: 1,
                }),
            );
            expect(mockPrisma.moodBucket.upsert).toHaveBeenCalledTimes(1);
        });

        it("recovers a P2037 read before submitting one assignment transaction", async () => {
            jest.useFakeTimers();
            try {
                const busy = new Prisma.PrismaClientKnownRequestError("busy", {
                    code: "P2037",
                    clientVersion: "test",
                });
                mockPrisma.track.findUnique
                    .mockRejectedValueOnce(busy)
                    .mockResolvedValueOnce(storedTrack());
                const assigned = service.assignTrackToMoods("track-1");
                await jest.advanceTimersByTimeAsync(249);
                expect(mockPrisma.track.findUnique).toHaveBeenCalledTimes(1);
                expect(mockPrisma.$transaction).not.toHaveBeenCalled();
                await jest.advanceTimersByTimeAsync(1);
                expect((await assigned).length).toBeGreaterThan(0);
                expect(mockPrisma.$connect).toHaveBeenCalledTimes(1);
                expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
            } finally {
                jest.useRealTimers();
            }
        });

        it("assignTrackToMoods returns empty when track not found or analysis not complete", async () => {
            mockPrisma.track.findUnique.mockResolvedValueOnce(null);
            await expect(
                service.assignTrackToMoods("missing"),
            ).resolves.toEqual([]);

            mockPrisma.track.findUnique.mockResolvedValueOnce(
                makeTrack({ analysisStatus: "processing" }),
            );
            await expect(
                service.assignTrackToMoods("processing"),
            ).resolves.toEqual([]);

            expect(mockPrisma.$transaction).not.toHaveBeenCalled();
        });

        it("assignTrackToMoods issues only delete operations when all scores are zero", async () => {
            mockPrisma.track.findUnique.mockResolvedValue(
                storedTrack({
                    id: "zero-track",
                    moodHappy: null,
                    moodSad: null,
                    moodRelaxed: null,
                    moodAggressive: null,
                    moodParty: null,
                    moodAcoustic: null,
                    moodElectronic: null,
                    moodTags: [],
                    valence: null,
                    energy: null,
                    arousal: null,
                    danceability: null,
                    acousticness: null,
                    instrumentalness: null,
                    bpm: null,
                    keyScale: null,
                }),
            );

            const assigned = await service.assignTrackToMoods("zero-track");
            expect(assigned).toEqual([]);
            expect(mockPrisma.moodBucket.upsert).not.toHaveBeenCalled();
            expect(mockPrisma.moodBucket.deleteMany).toHaveBeenCalledTimes(1);
            expect(mockPrisma.moodBucket.deleteMany).toHaveBeenCalledWith({
                where: { trackId: "zero-track", mood: { in: VALID_MOODS } },
            });
            expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
        });

        it("assignTrackToMoods issues upserts for positive scores and deletes for zeros", async () => {
            mockPrisma.track.findUnique.mockResolvedValue(
                storedTrack({
                    moodHappy: null,
                    moodSad: null,
                    id: "mixed-track",
                    moodTags: ["happy", "party"],
                }),
            );

            const assigned = await service.assignTrackToMoods("mixed-track");
            expect(assigned).toEqual(
                expect.arrayContaining(["happy", "party"]),
            );
            expect(mockPrisma.moodBucket.upsert).toHaveBeenCalledTimes(2);
            expect(mockPrisma.moodBucket.deleteMany).toHaveBeenCalledTimes(1);
            expect(mockPrisma.moodBucket.deleteMany).toHaveBeenCalledWith({
                where: {
                    trackId: "mixed-track",
                    mood: {
                        in: VALID_MOODS.filter(
                            (m) => m !== "happy" && m !== "party",
                        ),
                    },
                },
            });
            expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
        });
    });

    describe("exports sanity", () => {
        it("exports all mood keys as valid moods", () => {
            expect([...VALID_MOODS].sort()).toEqual(
                Object.keys(MOOD_CONFIG).sort(),
            );
        });
    });
});
