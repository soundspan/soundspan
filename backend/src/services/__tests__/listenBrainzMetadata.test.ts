import axios from "axios";
import {
    loadListenBrainzGenreAlbums,
    loadListenBrainzGenres,
} from "../listenBrainzMetadata";

jest.mock("axios");
jest.mock("../rateLimiter", () => ({
    rateLimiter: {
        execute: (_service: string, send: () => Promise<unknown>) => send(),
    },
}));

const mockGet = axios.get as jest.Mock;
const tag = (name: string, count: number, genre_mbid?: string) => ({
    tag: name,
    count,
    genre_mbid,
});

describe("loadListenBrainzGenres", () => {
    beforeEach(() => mockGet.mockReset());

    it("keeps voted genres and sorts them by votes", async () => {
        mockGet.mockResolvedValue({
            data: [
                {
                    artist_mbid: "id",
                    tag: {
                        artist: [
                            tag("downtempo", 2, "g1"),
                            tag("french", 9),
                            tag("electronic", 7, "g2"),
                            tag("rock", -1, "g3"),
                        ],
                    },
                },
            ],
        });
        await expect(loadListenBrainzGenres("artist", "id")).resolves.toEqual([
            "electronic",
            "downtempo",
        ]);
        const [url, options] = mockGet.mock.calls[0];
        expect(url).toBe("https://api.listenbrainz.org/1/metadata/artist/");
        expect(options.params).toEqual({ artist_mbids: "id", inc: "tag" });
    });

    it("reads the own genres of an album", async () => {
        mockGet.mockResolvedValue({
            data: {
                id: {
                    tag: {
                        artist: [tag("pop", 3, "g1")],
                        release_group: [tag("downtempo", 1, "g2")],
                    },
                },
            },
        });
        await expect(
            loadListenBrainzGenres("release_group", "id"),
        ).resolves.toEqual(["downtempo"]);
    });

    it.each([
        ["artist", []],
        ["release_group", {}],
        ["artist", [{ artist_mbid: "id" }]],
    ] as const)("finds nothing for an unknown %s", async (entity, data) => {
        mockGet.mockResolvedValue({ data });
        await expect(loadListenBrainzGenres(entity, "id")).resolves.toEqual([]);
    });

    it("shares one request between lookups of the same time", async () => {
        const album = (name: string) => ({
            tag: { release_group: [tag(name, 1, "g")] },
        });
        mockGet.mockResolvedValue({
            data: { a: album("dub"), b: album("ska") },
        });
        await expect(
            Promise.all(
                ["a", "b", "a", "c"].map((id) =>
                    loadListenBrainzGenres("release_group", id),
                ),
            ),
        ).resolves.toEqual([["dub"], ["ska"], ["dub"], []]);
        expect(mockGet).toHaveBeenCalledTimes(1);
        expect(mockGet.mock.calls[0][1].params.release_group_mbids).toBe(
            "a,b,c",
        );
    });

    it("rejects another reply", async () => {
        mockGet.mockResolvedValue({ data: { error: "busy" } });
        await expect(loadListenBrainzGenres("artist", "id")).rejects.toThrow();
    });
});

describe("loadListenBrainzGenreAlbums", () => {
    beforeEach(() => mockGet.mockReset());

    it("names one album per artist of the songs of a genre", async () => {
        const recording = (artist: string, release: string | null) => ({
            artist: { name: artist },
            release: release && { name: release },
        });
        mockGet
            .mockResolvedValueOnce({
                data: [1, 2, 3, 4, 6].map((id) => ({
                    recording_mbid: String(id),
                })),
            })
            .mockResolvedValueOnce({
                data: {
                    1: recording("Slowdive", "Souvlaki"),
                    2: recording("Slowdive", "Just for a Day"),
                    3: recording("Lush", null),
                    4: recording("Ride", "Nowhere"),
                    // Nobody asked for this one.
                    5: recording("Oasis", "Definitely Maybe"),
                },
            });
        await expect(loadListenBrainzGenreAlbums("Shoegaze ")).resolves.toEqual(
            [
                { name: "Souvlaki", artist: { name: "Slowdive" } },
                { name: "Nowhere", artist: { name: "Ride" } },
            ],
        );
        expect(mockGet.mock.calls[0][1].params.tag).toBe("shoegaze");
        expect(mockGet.mock.calls[1][1].params.recording_mbids).toBe(
            "1,2,3,4,6",
        );
    });

    it("finds nothing for an unknown genre", async () => {
        mockGet.mockResolvedValue({ data: [] });
        await expect(loadListenBrainzGenreAlbums("x")).resolves.toEqual([]);
        expect(mockGet).toHaveBeenCalledTimes(1);
    });
});
