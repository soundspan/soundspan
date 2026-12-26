const selectGenreIds = jest.fn();
const trackFindMany = jest.fn();
const dislikedFindMany = jest.fn();
jest.mock("../../../config", () => ({
    config: {
        features: { federation: false },
        generationDiversity: { shareCeiling: 1 },
    },
}));
jest.mock("../../../utils/db", () => ({
    prisma: {
        track: { findMany: trackFindMany },
        dislikedEntity: { findMany: dislikedFindMany },
        likedTrack: { findMany: async () => [] },
        trackMapping: { findMany: async () => [] },
    },
}));
jest.mock("../../libraryRadioGenreCandidates", () => ({ selectGenreIds }));

import { config } from "../../../config";
import { selectTasteTrackIds } from "../tasteHints";

const genres = Array.from({ length: 20 }, (_, index) => `genre-${index}`);
const album = { artistId: "artist" };
const select = (choices: { artistIds: string[]; genres: string[] }) =>
    selectTasteTrackIds({ userId: "alice", choices, limit: 5 });

afterEach(() => jest.restoreAllMocks());
beforeEach(() => {
    jest.resetAllMocks();
    dislikedFindMany.mockResolvedValue([]);
    trackFindMany.mockImplementation(async ({ where }) =>
        where.id.in.map((id: string) => ({ id, album })),
    );
});

describe("genre reads", () => {
    it.each(genres)(
        "finds the only playable genre when it is %s",
        async (only) => {
            selectGenreIds.mockImplementation(async (_client, genre) =>
                genre === only ? ["t1"] : [],
            );
            expect(await select({ artistIds: [], genres })).toEqual(["t1"]);
            expect(selectGenreIds).toHaveBeenCalledTimes(20);
        },
    );

    it("stops after six genres once they hold enough tracks", async () => {
        selectGenreIds.mockImplementation(async (_client, genre) => [
            `${genre}-track`,
        ]);
        expect(await select({ artistIds: [], genres })).toHaveLength(5);
        expect(selectGenreIds).toHaveBeenCalledTimes(6);
    });

    it("reads on while the artist cap leaves the result short", async () => {
        jest.replaceProperty(config.generationDiversity, "shareCeiling", 0.4);
        const crowd = Array.from(
            { length: 30 },
            (_, index) => `crowd-${index}`,
        );
        const others = ["b-1", "c-1", "d-1"];
        trackFindMany.mockImplementation(async ({ where }) =>
            where.id.in.map((id: string) => ({
                id,
                album: { artistId: id.split("-")[0] },
            })),
        );
        for (const varied of genres) {
            selectGenreIds.mockImplementation(async (_client, genre) =>
                genre === varied ? others : crowd,
            );
            const ids = await select({ artistIds: [], genres });
            expect(ids).toHaveLength(5);
            expect(ids).toEqual(expect.arrayContaining(others));
        }
    });

    it("reads artist genres when one artist holds all tagged tracks", async () => {
        jest.replaceProperty(config.generationDiversity, "shareCeiling", 0.4);
        const crowd = Array.from(
            { length: 20 },
            (_, index) => `crowd-${index}`,
        );
        const byArtistGenre = ["b-1", "c-1", "d-1"];
        serveLibrary(
            [...crowd, ...byArtistGenre].map((id) => ({
                id,
                artistId: id.split("-")[0],
                random: 0,
            })),
        );
        // Stands in for the two reads: tags first, artist genres when short.
        selectGenreIds.mockImplementation(
            async (_client, _genre, _limit, _eligible, isEnough) =>
                (await isEnough(crowd)) ? crowd : [...crowd, ...byArtistGenre],
        );
        const ids = await select({ artistIds: [], genres: ["dub"] });
        expect(ids).toHaveLength(5);
        expect(ids).toEqual(expect.arrayContaining(byArtistGenre));
        // The second read asks only for the ids that the first one lacked.
        const read = trackFindMany.mock.calls.map(
            ([query]) => query.where.id.in,
        );
        expect(read).toEqual([crowd, byArtistGenre]);
    });

    it("reads the tracks of a sufficient genre once", async () => {
        const tagged = ["t-1", "t-2", "t-3", "t-4", "t-5"];
        selectGenreIds.mockImplementation(
            async (_client, _genre, _limit, _eligible, isEnough) => {
                expect(await isEnough(tagged)).toBe(true);
                return tagged;
            },
        );
        await select({ artistIds: [], genres: ["dub"] });
        expect(trackFindMany).toHaveBeenCalledTimes(1);
    });

    it("counts a track shared by several genres once", async () => {
        selectGenreIds.mockResolvedValue(["same"]);
        expect(await select({ artistIds: [], genres })).toEqual(["same"]);
        expect(selectGenreIds).toHaveBeenCalledTimes(20);
    });
});

interface LibraryTrack {
    id: string;
    artistId: string;
    random: number;
}

const tracksOf = (artistId: string, count: number): LibraryTrack[] =>
    Array.from({ length: count }, (_, index) => ({
        id: `${artistId}-${index}`,
        artistId,
        random: index / count,
    }));

/** Answer the artist sample and the id lookup from an in-memory library. */
function serveLibrary(library: LibraryTrack[]) {
    const { MAX_SAFE_INTEGER } = Number;
    trackFindMany.mockImplementation(async ({ where, take }) => {
        const matches = where.id.in
            ? library.filter((track) => where.id.in.includes(track.id))
            : library.filter(
                  (track) =>
                      track.artistId === where.album.artistId &&
                      !where.id.notIn.includes(track.id) &&
                      track.random >= (where.random.gte ?? 0) &&
                      track.random < (where.random.lt ?? 1),
              );
        return matches
            .slice(0, take ?? MAX_SAFE_INTEGER)
            .map(({ id, artistId }) => ({ id, album: { artistId } }));
    });
}

describe("artist reads", () => {
    it("finds the one liked track among many disliked ones", async () => {
        const library = tracksOf("artist", 200);
        serveLibrary(library);
        dislikedFindMany.mockImplementation(async () =>
            library.slice(0, 199).map(({ id }) => ({
                entityId: id,
                dislikedAt: new Date(),
            })),
        );
        const choices = { artistIds: ["artist"], genres: [] };
        expect(await select(choices)).toEqual(["artist-199"]);
    });

    it("always offers a one-track artist beside a huge one, and varies the rest", async () => {
        serveLibrary([...tracksOf("huge", 10_000), ...tracksOf("small", 1)]);
        const choices = { artistIds: ["huge", "small"], genres: [] };
        const seen = new Set<string>();
        for (const pivot of [0, 0.2, 0.4, 0.6, 0.8, 0.95]) {
            jest.spyOn(Math, "random").mockReturnValue(pivot);
            const ids = await select(choices);
            expect(ids).toHaveLength(5);
            expect(ids).toContain("small-0");
            for (const id of ids) seen.add(id);
        }
        expect(seen.size).toBe(6 * 4 + 1);
    });
});
