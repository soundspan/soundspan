const mockTrackFindMany = jest.fn();
const mockPrismaQueryRaw = jest.fn();
const mockComputeAggregateFeatureVector = jest.fn();
const mockScoreTracksAgainstSeed = jest.fn();
const mockBuildTrackPreferenceScoreMapForUser = jest.fn();
const mockLoadScalarRadioCandidatePool = jest.fn();
const MAX_SQL_FRAGMENT_VALUES = 64;

interface SqlFragment {
    strings: readonly string[];
    values: readonly unknown[];
}

const isSqlFragment = (value: unknown): value is SqlFragment =>
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as Partial<SqlFragment>).strings) &&
    Array.isArray((value as Partial<SqlFragment>).values);

const collectSql = (
    fragment: SqlFragment,
): { text: string; values: unknown[] } => {
    const pending: unknown[] = [fragment];
    const values: unknown[] = [];
    let text = "";

    for (
        let index = 0;
        index < pending.length && index < MAX_SQL_FRAGMENT_VALUES;
        index += 1
    ) {
        const value = pending[index];
        if (isSqlFragment(value)) {
            text += value.strings.join("");
            pending.push(...value.values);
        } else if (Array.isArray(value)) {
            pending.push(...value);
        } else {
            values.push(value);
        }
    }

    if (pending.length > MAX_SQL_FRAGMENT_VALUES) {
        throw new Error("SQL fragment exceeded the test inspection bound");
    }

    return { text, values };
};

jest.mock("../../utils/db", () => ({
    prisma: {
        track: {
            findMany: mockTrackFindMany,
        },
        $queryRaw: mockPrismaQueryRaw,
    },
    Prisma: {
        sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({
            strings: [...strings],
            values,
        }),
        join: (values: unknown[]) => ({ strings: [""], values }),
    },
}));

jest.mock("../../utils/logger", () => ({
    logger: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    },
}));

jest.mock("../radioVibeEngine", () => ({
    computeAggregateFeatureVector: mockComputeAggregateFeatureVector,
    scoreTracksAgainstSeed: mockScoreTracksAgainstSeed,
}));

jest.mock("../trackPreference", () => ({
    applyTrackPreferenceSimilarityBias: jest.fn(),
}));

jest.mock("../libraryTrackPreferences", () => ({
    buildTrackPreferenceScoreMapForUser:
        mockBuildTrackPreferenceScoreMapForUser,
}));

const mockLoadNewestDislikedTrackIds = jest.fn();
jest.mock("../trackDislikes", () => ({
    loadNewestDislikedTrackIds: mockLoadNewestDislikedTrackIds,
}));

jest.mock("../libraryRadioCache", () => ({
    loadScalarRadioCandidatePool: mockLoadScalarRadioCandidatePool,
}));

jest.mock("../../utils/shuffle", () => ({
    shuffleArray: (values: unknown[]) => values,
}));

import {
    buildMultiTrackRadio,
    selectTracksWithArtistDiversity,
} from "../libraryRadioBuilder";

const createSeedTrack = (genre: string) => ({
    id: "seed-1",
    lastfmTags: [],
    essentiaGenres: [],
    album: {
        artistId: "artist-1",
        artist: {
            id: "artist-1",
            genres: [genre],
            userGenres: [],
        },
    },
});

describe("selectTracksWithArtistDiversity", () => {
    it("returns an empty selection for invalid tracks or target counts", () => {
        const tracks = [{ id: "a-1", artistId: "artist-a" }];

        expect(
            selectTracksWithArtistDiversity(tracks, Number.NaN, 1, 2),
        ).toEqual([]);
        expect(
            selectTracksWithArtistDiversity(
                null as unknown as typeof tracks,
                1,
                1,
                2,
            ),
        ).toEqual([]);
    });

    it("returns a shorter result instead of unbounded narrow-pool refill", () => {
        const tracks = [
            { id: "a-1", artistId: "artist-a" },
            { id: "a-2", artistId: "artist-a" },
            { id: "a-3", artistId: "artist-a" },
            { id: "a-4", artistId: "artist-a" },
            { id: "a-5", artistId: "artist-a" },
            { id: "b-1", artistId: "artist-b" },
        ];

        const selected = selectTracksWithArtistDiversity(tracks, 6, 1, 2);

        expect(selected.map((track) => track.id)).toEqual([
            "a-1",
            "b-1",
            "a-2",
        ]);
    });
});

describe("buildMultiTrackRadio genre fallback", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockComputeAggregateFeatureVector.mockReturnValue({ energy: 0.5 });
        mockScoreTracksAgainstSeed.mockReturnValue([]);
        mockBuildTrackPreferenceScoreMapForUser.mockResolvedValue(new Map());
        mockLoadScalarRadioCandidatePool.mockResolvedValue([]);
        mockLoadNewestDislikedTrackIds.mockResolvedValue([]);
        mockPrismaQueryRaw.mockResolvedValue([]);
    });

    it.each([
        ["drum%bass", "%drum\\%bass%"],
        ["rock", "%rock%"],
    ])("binds genre %j as literal LIKE pattern %j", async (genre, pattern) => {
        mockTrackFindMany
            .mockResolvedValueOnce([createSeedTrack(genre)])
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([]);

        await buildMultiTrackRadio(["seed-1"], ["seed-1"], 10, "user-1");

        expect(mockPrismaQueryRaw).toHaveBeenCalledTimes(1);
        const [strings, ...values] = mockPrismaQueryRaw.mock.calls[0];
        const query = collectSql({ strings: [...strings], values });
        expect(query.values).toContain(pattern);
        expect(query.text).toContain("ESCAPE '\\'");
    });

    it("scores no disliked candidate and keeps it out of every fallback", async () => {
        mockTrackFindMany
            .mockResolvedValueOnce([createSeedTrack("rock")])
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([]);
        mockLoadNewestDislikedTrackIds.mockResolvedValue(["bad"]);
        mockLoadScalarRadioCandidatePool.mockResolvedValue([
            { id: "bad", album: { artistId: "artist-2" } },
            { id: "good", album: { artistId: "artist-3" } },
        ]);

        await buildMultiTrackRadio(["seed-1"], ["seed-1"], 10, "user-1");

        const scored = mockScoreTracksAgainstSeed.mock.calls[0][3];
        expect(scored.map(({ id }: { id: string }) => id)).toEqual(["good"]);
        const [, byArtist, atRandom] = mockTrackFindMany.mock.calls;
        expect(byArtist[0].where.id.notIn).toContain("bad");
        expect(atRandom[0].where.id.notIn).toContain("bad");
        const [strings, ...values] = mockPrismaQueryRaw.mock.calls[0];
        expect(collectSql({ strings: [...strings], values }).values).toContain(
            "bad",
        );
    });

    it("loads preferences only for the final scalar selection", async () => {
        const candidates = [
            { id: "candidate-1", album: { artistId: "artist-2" } },
            { id: "candidate-2", album: { artistId: "artist-3" } },
        ];
        mockTrackFindMany.mockResolvedValueOnce([createSeedTrack("rock")]);
        mockLoadScalarRadioCandidatePool.mockResolvedValue(candidates);
        mockScoreTracksAgainstSeed.mockReturnValue([
            { id: "candidate-1", score: 0.9 },
            { id: "candidate-2", score: 0.8 },
        ]);

        await buildMultiTrackRadio(["seed-1"], ["seed-1"], 1, "user-1");

        expect(mockLoadScalarRadioCandidatePool).toHaveBeenCalledTimes(1);
        expect(mockBuildTrackPreferenceScoreMapForUser).toHaveBeenCalledWith(
            "user-1",
            ["candidate-1"],
        );
    });
});
