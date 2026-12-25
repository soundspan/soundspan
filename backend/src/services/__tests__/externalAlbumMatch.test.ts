const mockSearchReleaseGroups = jest.fn();
const mockRecordings = jest.fn();
const mockHeldGroups = jest.fn();

jest.mock("../musicbrainz", () => ({
    musicBrainzService: {
        searchReleaseGroups: mockSearchReleaseGroups,
        searchRecordingsInGroup: mockRecordings,
    },
}));
jest.mock("../../utils/db", () => ({ prisma: {} }));
jest.mock("../remoteLibrary/matchedLibraryAlbums", () => ({
    findLibraryHeldReleaseGroups: mockHeldGroups,
}));

import { matchExternalAlbum } from "../externalAlbumMatch";

const RG = "11111111-1111-4111-8111-111111111111";
const OTHER_RG = "22222222-2222-4222-8222-222222222222";

function group(title: string, artist: string, id = RG, type = "Album") {
    return {
        id,
        title,
        "primary-type": type,
        "artist-credit": [{ name: artist, artist: { id: "a", name: artist } }],
        score: 100,
    };
}

beforeEach(() => {
    jest.clearAllMocks();
    mockHeldGroups.mockResolvedValue(new Set());
});

describe("matchExternalAlbum", () => {
    it("matches by artist and title and reports an owned album", async () => {
        mockSearchReleaseGroups.mockResolvedValue([group("Debut", "Björk")]);
        mockHeldGroups.mockResolvedValueOnce(new Set([RG]));

        await expect(
            matchExternalAlbum({ title: "Debut", artist: "Bjork" }),
        ).resolves.toEqual({ rgMbid: RG, inLibrary: true });
    });

    it.each([
        "In Rainbows (Deluxe Edition)",
        "In Rainbows – Deluxe Edition",
        "In Rainbows (Deluxe Edition, 2011 Remaster)",
        "In Rainbows (Deluxe Edition - 2011 Remaster)",
        "In Rainbows [Deluxe Edition – 2011 Remaster]",
        "In Rainbows - Deluxe Edition - 2011 Remaster",
        "In Rainbows - Remastered / Expanded",
    ])("finds %s under its plain title", async (title) => {
        mockSearchReleaseGroups.mockImplementation(async (asked: string) =>
            asked === "In Rainbows" ? [group("In Rainbows", "Radiohead")] : [],
        );

        await expect(
            matchExternalAlbum({
                title,
                artist: "Radiohead",
            }),
        ).resolves.toEqual({ rgMbid: RG, inLibrary: false });
    });

    it("accepts a group that only the plain title finds with a good score", async () => {
        const found = group("In Rainbows", "Radiohead");
        mockSearchReleaseGroups.mockImplementation(async (title: string) => [
            title === "In Rainbows" ? found : { ...found, score: 80 },
        ]);

        await expect(
            matchExternalAlbum({
                title: "In Rainbows (Deluxe Edition)",
                artist: "Radiohead",
            }),
        ).resolves.toMatchObject({ rgMbid: RG });
    });

    it.each([
        ["Record (Live, 2011 Remaster)", "Record (Live)"],
        ["Record (Live / 2011 Remaster)", "Record (Live)"],
        ["Record (Live – 2011 Remaster)", "Record (Live)"],
        ["Record - Live, 2011 Remaster", "Record - Live"],
    ])("finds %s under its live title only", async (title, liveTitle) => {
        const find = () => matchExternalAlbum({ title, artist: "Radiohead" });
        mockSearchReleaseGroups.mockResolvedValue([
            group("Record", "Radiohead"),
        ]);
        await expect(find()).resolves.toBeNull();
        expect(mockSearchReleaseGroups).toHaveBeenLastCalledWith(
            liveTitle,
            "Radiohead",
            expect.anything(),
            { strict: true },
        );

        mockSearchReleaseGroups.mockResolvedValue([
            group("Record", "Radiohead", OTHER_RG),
            group("Record (Live)", "Radiohead"),
        ]);
        await expect(find()).resolves.toMatchObject({ rgMbid: RG });
    });

    it("never takes a remastered concert for one of another year", async () => {
        const find = () =>
            matchExternalAlbum({
                title: "Live at Wembley - 1986 - 2011 Remaster",
                artist: "Queen",
            });
        mockSearchReleaseGroups.mockResolvedValue([
            group("Live at Wembley", "Queen"),
            group("Live at Wembley - 1992", "Queen", OTHER_RG),
        ]);
        await expect(find()).resolves.toBeNull();

        mockSearchReleaseGroups.mockResolvedValue([
            group("Live at Wembley (1986)", "Queen"),
        ]);
        await expect(find()).resolves.toMatchObject({ rgMbid: RG });
    });

    it("keeps the year of a date in front of an edition", async () => {
        mockSearchReleaseGroups.mockResolvedValue([
            group("Live - 12/31/1996 Remastered", "Phish"),
        ]);
        await expect(
            matchExternalAlbum({
                title: "Live - 12/31/1995 Remastered",
                artist: "Phish",
            }),
        ).resolves.toBeNull();
    });

    it("asks once for a title without an edition", async () => {
        mockSearchReleaseGroups.mockResolvedValue([]);

        await expect(
            matchExternalAlbum({
                title: "Hello, Goodbye (Live, 1967)",
                artist: "Radiohead",
            }),
        ).resolves.toBeNull();
        expect(mockSearchReleaseGroups).toHaveBeenCalledTimes(1);
    });

    it("looks for the plain title before it takes another edition", async () => {
        const deluxe = group("Record (Deluxe Edition)", "Radiohead");
        const find = () =>
            matchExternalAlbum({
                title: "Record (Deluxe)",
                artist: "Radiohead",
            });
        mockSearchReleaseGroups.mockImplementation(async (title: string) =>
            title === "Record"
                ? [group("Record", "Radiohead", OTHER_RG), deluxe]
                : [deluxe],
        );
        await expect(find()).resolves.toBeNull();

        mockSearchReleaseGroups.mockClear();
        mockSearchReleaseGroups.mockResolvedValue([
            group("Record (Deluxe)", "Radiohead"),
        ]);
        await expect(find()).resolves.toMatchObject({ rgMbid: RG });
        expect(mockSearchReleaseGroups).toHaveBeenCalledTimes(1);
    });

    it("searches a concert by its date as written", async () => {
        mockSearchReleaseGroups.mockResolvedValue([
            group("Live 1995-2-3", "Phish"),
        ]);
        await expect(
            matchExternalAlbum({
                title: "Live 1995-02-03 (2011 Remaster)",
                artist: "Phish",
            }),
        ).resolves.toMatchObject({ rgMbid: RG });
        expect(mockSearchReleaseGroups).toHaveBeenLastCalledWith(
            "Live 1995-02-03",
            "Phish",
            expect.anything(),
            { strict: true },
        );
    });

    it("keeps concerts of different dates apart", async () => {
        mockSearchReleaseGroups.mockResolvedValue([
            group("Live 1995-11-2", "Phish"),
        ]);
        const find = (title: string) =>
            matchExternalAlbum({ title, artist: "Phish" });

        await expect(find("Live 1995-1-12")).resolves.toBeNull();
        mockSearchReleaseGroups.mockResolvedValueOnce([
            group("Live 11/2/1995", "Phish"),
        ]);
        await expect(find("Live 1/12/1995")).resolves.toBeNull();
        mockSearchReleaseGroups.mockResolvedValueOnce([
            group("Live (11/2/95)", "Phish"),
        ]);
        await expect(find("Live (1/12/95)")).resolves.toBeNull();
        await expect(find("Live 1995-11-02")).resolves.toMatchObject({
            rgMbid: RG,
        });
    });

    it("matches a title without letters as written", async () => {
        mockSearchReleaseGroups.mockResolvedValue([
            group("?", "XXXTENTACION"),
            group("!", "XXXTENTACION", OTHER_RG),
        ]);

        for (const title of ["?", "? (Deluxe)"])
            await expect(
                matchExternalAlbum({ title, artist: "XXXTENTACION" }),
            ).resolves.toMatchObject({ rgMbid: RG });

        mockSearchReleaseGroups.mockResolvedValue([
            group("! (Deluxe)", "XXXTENTACION"),
        ]);
        await expect(
            matchExternalAlbum({ title: "? (Deluxe)", artist: "XXXTENTACION" }),
        ).resolves.toBeNull();
    });

    it("matches a single", async () => {
        mockSearchReleaseGroups.mockResolvedValue([
            group("Creep", "Radiohead", RG, "Single"),
        ]);

        await expect(
            matchExternalAlbum({ title: "Creep", artist: "Radiohead" }),
        ).resolves.toMatchObject({ rgMbid: RG });
    });

    it.each([
        ["another artist", [group("Debut", "Someone Else")]],
        ["another title", [group("Debut Live", "Björk")]],
        ["a broadcast", [group("Debut", "Björk", RG, "Broadcast")]],
        [
            "two equal candidates",
            [group("Debut", "Björk"), group("Debut", "Björk", OTHER_RG)],
        ],
    ])("returns no match for %s", async (_case, groups) => {
        mockSearchReleaseGroups.mockResolvedValue(groups);

        await expect(
            matchExternalAlbum({ title: "Debut", artist: "Björk" }),
        ).resolves.toBeNull();
        expect(mockHeldGroups).not.toHaveBeenCalled();
    });

    it("tells an album from a single with the same title by its kind", async () => {
        mockSearchReleaseGroups.mockResolvedValue([
            group("Creep", "Radiohead", RG, "Album"),
            group("Creep", "Radiohead", OTHER_RG, "Single"),
        ]);
        const creep = { title: "Creep", artist: "Radiohead" };

        await expect(matchExternalAlbum(creep)).resolves.toBeNull();
        await expect(
            matchExternalAlbum({ ...creep, kind: "single" }),
        ).resolves.toMatchObject({ rgMbid: OTHER_RG });
        await expect(
            matchExternalAlbum({ ...creep, kind: "album" }),
        ).resolves.toMatchObject({ rgMbid: RG });
    });

    it("counts a rival with a weak score as a doubt", async () => {
        mockSearchReleaseGroups.mockResolvedValue([
            group("Creep", "Radiohead", RG, "Album"),
            { ...group("Creep", "Radiohead", OTHER_RG, "Single"), score: 89 },
        ]);

        await expect(
            matchExternalAlbum({ title: "Creep", artist: "Radiohead" }),
        ).resolves.toBeNull();
    });

    it("accepts the only release when catalogs disagree about its kind", async () => {
        mockSearchReleaseGroups.mockResolvedValue([
            group("Airbag", "Radiohead", RG, "EP"),
        ]);

        await expect(
            matchExternalAlbum({
                title: "Airbag",
                artist: "Radiohead",
                kind: "album",
            }),
        ).resolves.toMatchObject({ rgMbid: RG });
    });

    it.each([
        ["single", "Album"],
        ["album", "Single"],
        ["single", "EP"],
        ["ep", "Single"],
    ] as const)("never takes a %s for an %s", async (kind, type) => {
        mockSearchReleaseGroups.mockResolvedValue([
            group("Creep", "Radiohead", RG, type),
        ]);

        await expect(
            matchExternalAlbum({ title: "Creep", artist: "Radiohead", kind }),
        ).resolves.toBeNull();
    });

    it("matches an album by its complete artist credit", async () => {
        const joint = group("Watch the Throne", "JAY-Z");
        joint["artist-credit"].push({
            name: "Kanye West",
            artist: { id: "b", name: "Kanye West" },
        });
        mockSearchReleaseGroups.mockResolvedValue([joint]);

        await expect(
            matchExternalAlbum({
                title: "Watch the Throne",
                artist: "JAY-Z & Kanye West",
            }),
        ).resolves.toMatchObject({ rgMbid: RG });
        await expect(
            matchExternalAlbum({ title: "Watch the Throne", artist: "JAY-Z" }),
        ).resolves.toBeNull();
    });

    it("leaves guests out of the credit", async () => {
        const single = group("Umbrella", "Rihanna", RG, "Single");
        mockSearchReleaseGroups.mockResolvedValue([
            {
                ...single,
                "artist-credit": [
                    { ...single["artist-credit"][0], joinphrase: " feat. " },
                    { name: "JAY-Z", artist: { id: "b", name: "JAY-Z" } },
                ],
            },
        ]);

        await expect(
            matchExternalAlbum({ title: "Umbrella", artist: "Rihanna" }),
        ).resolves.toMatchObject({ rgMbid: RG });
    });

    it.each([
        ["the song", "Intro", ["Queen"], true],
        ["the song with another artist", "Intro", ["Queen", "Bowie"], true],
        ["no song", "", [], false],
        ["another title", "Outro", ["Queen"], false],
        ["a song of another artist", "Intro", ["Bowie"], false],
        ["a song without an artist", "Intro", undefined, false],
    ])(
        "needs the selected song: %s",
        async (_case, title, artists, isMatch) => {
            mockSearchReleaseGroups.mockResolvedValue([
                group("Greatest Hits", "Queen"),
            ]);
            mockRecordings.mockResolvedValueOnce(
                title
                    ? [
                          {
                              title,
                              "artist-credit": artists?.map((name) => ({
                                  name,
                                  artist: { id: name, name },
                              })),
                          },
                      ]
                    : [],
            );

            await expect(
                matchExternalAlbum({
                    title: "Greatest Hits",
                    artist: "Queen",
                    track: "Intro",
                }),
            ).resolves.toEqual(
                isMatch ? { rgMbid: RG, inLibrary: false } : null,
            );
            expect(mockRecordings).toHaveBeenCalledWith(RG, "Intro");
        },
    );

    it("passes a MusicBrainz failure on", async () => {
        mockSearchReleaseGroups.mockRejectedValue(new Error("down"));

        await expect(
            matchExternalAlbum({ title: "Debut", artist: "Björk" }),
        ).rejects.toThrow("down");
    });
});
