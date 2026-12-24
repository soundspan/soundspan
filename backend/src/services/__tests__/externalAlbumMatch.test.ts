const mockSearchReleaseGroups = jest.fn();
const mockFindAlbum = jest.fn();

jest.mock("../musicbrainz", () => ({
    musicBrainzService: { searchReleaseGroups: mockSearchReleaseGroups },
}));
jest.mock("../../utils/db", () => ({
    prisma: { album: { findFirst: mockFindAlbum } },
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
    mockFindAlbum.mockResolvedValue(null);
});

describe("matchExternalAlbum", () => {
    it("matches by artist and title and reports an owned album", async () => {
        mockSearchReleaseGroups.mockResolvedValue([group("Debut", "Björk")]);
        mockFindAlbum.mockResolvedValueOnce({ id: "album-1" });

        await expect(
            matchExternalAlbum({ title: "Debut", artist: "Bjork" }),
        ).resolves.toEqual({ rgMbid: RG, inLibrary: true });
    });

    it("finds an edition under its plain title", async () => {
        mockSearchReleaseGroups.mockImplementation(async (title: string) =>
            title === "In Rainbows" ? [group("In Rainbows", "Radiohead")] : [],
        );

        await expect(
            matchExternalAlbum({
                title: "In Rainbows (Deluxe Edition)",
                artist: "Radiohead",
            }),
        ).resolves.toEqual({ rgMbid: RG, inLibrary: false });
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
        [
            "two equal candidates",
            [group("Debut", "Björk"), group("Debut", "Björk", OTHER_RG)],
        ],
    ])("returns no match for %s", async (_case, groups) => {
        mockSearchReleaseGroups.mockResolvedValue(groups);

        await expect(
            matchExternalAlbum({ title: "Debut", artist: "Björk" }),
        ).resolves.toBeNull();
        expect(mockFindAlbum).not.toHaveBeenCalled();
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

    it("passes a MusicBrainz failure on", async () => {
        mockSearchReleaseGroups.mockRejectedValue(new Error("down"));

        await expect(
            matchExternalAlbum({ title: "Debut", artist: "Björk" }),
        ).rejects.toThrow("down");
    });
});
