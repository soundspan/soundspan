const discoveryAlbum = { findFirst: jest.fn() };
const album = { findFirst: jest.fn() };
jest.mock("../../../utils/db", () => ({ prisma: { discoveryAlbum, album } }));

import {
    isDiscoveryDownload,
    isDiscoveryPath,
    matchesDiscoveryJob,
    normalizeDiscoveryName,
} from "../discoveryDownloads";

function release(
    artistName: string,
    albumTitle: string,
    folder = `${artistName}/${albumTitle}`,
) {
    return { artistName, albumTitle, relativePath: `${folder}/01 Song.flac` };
}

function job(artistName: unknown, albumTitle: unknown) {
    return { targetMbid: "rg-job", metadata: { artistName, albumTitle } };
}

describe("isDiscoveryPath", () => {
    it.each([
        ["Discovery/Artist/Album/track.flac", true],
        ["discover\\Artist\\Album\\track.flac", true],
        ["library/Discovery/Album/track.flac", false],
        ["Discovery Artist/Album/track.flac", false],
    ])("classifies %s", (path, expected) => {
        expect(isDiscoveryPath(path)).toBe(expected);
    });
});

describe("normalizeDiscoveryName", () => {
    it.each([
        ["  Café   Déjà   Vu  ", "cafe deja vu"],
        ["Don’t “Stop” – Live!", `don't "stop" - live`],
        ["久石譲", "久石譲"],
    ])("normalizes %s", (name, expected) => {
        expect(normalizeDiscoveryName(name)).toBe(expected);
    });
});

describe("matchesDiscoveryJob", () => {
    it.each([
        ["the same release", release("Artist", "Album")],
        ["another edition", release("Artist", "Album (Deluxe)")],
        ["a guest in the artist tag", release("Artist feat. Guest", "Album")],
        [
            "the release group of the job",
            { ...release("Guest", "Other Title"), albumMbid: "rg-job" },
        ],
        [
            "a guest track in the folder of the artist",
            release("Guest", "Album", "Artist/Album"),
        ],
    ])("accepts %s", (_name, scanned) => {
        expect(matchesDiscoveryJob(scanned, [job("Artist", "Album")])).toBe(
            true,
        );
    });

    it.each([
        [
            "the same title by another artist",
            release("Red Hot Chili Peppers", "Greatest Hits"),
            job("Foo Fighters", "Greatest Hits"),
        ],
        [
            "another title by the same artist",
            release("Artist", "Second"),
            job("Artist", "First"),
        ],
        [
            "another edition by a guest",
            release("Guest", "Album (Deluxe)", "Artist/Album (Deluxe)"),
            job("Artist", "Album"),
        ],
        [
            "two names in another script",
            release("久石譲", "菊次郎の夏"),
            job("坂本龍一", "音楽図鑑"),
        ],
        [
            "a job artist without letters",
            release("Artist", "Album"),
            job("!!!", "Album"),
        ],
        ["a job without names", release("Artist", "Album"), job(undefined, 1)],
        [
            "no metadata",
            release("Artist", "Album"),
            { targetMbid: "rg-job", metadata: null },
        ],
    ])("rejects %s", (_name, scanned, other) => {
        expect(matchesDiscoveryJob(scanned, [other])).toBe(false);
    });
});

describe("isDiscoveryDownload", () => {
    beforeEach(() => {
        discoveryAlbum.findFirst.mockReset().mockResolvedValue(null);
        album.findFirst.mockReset().mockResolvedValue(null);
    });

    it("needs the release group, or the title and an artist, of a downloaded album", async () => {
        discoveryAlbum.findFirst.mockResolvedValueOnce({ id: "download" });

        await expect(
            isDiscoveryDownload(
                {
                    ...release("Guest", "Album", "Artist/Album"),
                    albumMbid: "rg-album",
                },
                [],
            ),
        ).resolves.toBe(true);

        const { where } = discoveryAlbum.findFirst.mock.calls[0][0];
        expect(where).toMatchObject({
            lidarrAlbumId: { not: null },
            status: { in: ["ACTIVE", "LIKED"] },
        });
        const [byRelease, byName] = where.OR;
        expect(byRelease).toEqual({ rgMbid: "rg-album" });
        expect(byName.albumTitle).toEqual({
            equals: "Album",
            mode: "insensitive",
        });
        expect(
            byName.OR.map(
                (option: { artistName: { equals: string } }) =>
                    option.artistName.equals,
            ),
        ).toEqual(["Guest", "Artist", "Album"]);
    });

    it.each([
        ["accepts", null, true],
        ["rejects", { id: "library-album" }, false],
    ])(
        "%s other music of a downloaded artist by what the library has",
        async (_verb, libraryAlbum, expected) => {
            discoveryAlbum.findFirst
                .mockResolvedValueOnce(null)
                .mockResolvedValueOnce({ id: "download" });
            album.findFirst.mockResolvedValueOnce(libraryAlbum);

            await expect(
                isDiscoveryDownload(release("Artist", "Other"), []),
            ).resolves.toBe(expected);
            expect(
                discoveryAlbum.findFirst.mock.calls[1][0].where,
            ).toMatchObject({ lidarrAlbumId: { not: null } });
        },
    );

    it("rejects music that no download explains", async () => {
        await expect(
            isDiscoveryDownload(release("Artist", "Album"), []),
        ).resolves.toBe(false);
        expect(album.findFirst).not.toHaveBeenCalled();
    });

    it("rejects a release without a name before it asks the database", async () => {
        await expect(
            isDiscoveryDownload(release("", "Album"), []),
        ).resolves.toBe(false);
        expect(discoveryAlbum.findFirst).not.toHaveBeenCalled();
    });
});
