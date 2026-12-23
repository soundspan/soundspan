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

    it("counts a track shared by several genres once", async () => {
        selectGenreIds.mockResolvedValue(["same"]);
        expect(await select({ artistIds: [], genres })).toEqual(["same"]);
        expect(selectGenreIds).toHaveBeenCalledTimes(20);
    });
});

describe("artist reads", () => {
    it("finds the one liked track among many disliked ones", async () => {
        const library = Array.from({ length: 200 }, (_, index) => `t${index}`);
        const disliked = library.slice(0, 199);
        dislikedFindMany.mockImplementation(async () =>
            disliked.map((entityId) => ({ entityId, dislikedAt: new Date() })),
        );
        trackFindMany.mockImplementation(async ({ where }) =>
            library
                .filter((id) =>
                    where.id.in
                        ? where.id.in.includes(id)
                        : !where.id.notIn.includes(id),
                )
                .map((id) => ({ id, album })),
        );
        const choices = { artistIds: ["artist"], genres: [] };
        expect(await select(choices)).toEqual(["t199"]);
    });
});
