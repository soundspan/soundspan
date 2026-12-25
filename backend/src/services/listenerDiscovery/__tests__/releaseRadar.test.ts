const mockCalendar = jest.fn();
const mockMonitored = jest.fn();
const mockSimilar = jest.fn();
const mockAlbums = jest.fn();
const mockStored = jest.fn();
const mockProfile = jest.fn();
const mockFollowed = jest.fn();
const mockHidden = jest.fn();
const mockItems = jest.fn();
const mockRequest = jest.fn();
const features = { discovery: true };

jest.mock("../../../config", () => ({ config: { features } }));
jest.mock("../../../utils/logger", () => {
    const logger = { warn: jest.fn() };
    return { logger: { child: () => logger } };
});
jest.mock("../../../utils/db", () => ({
    prisma: {
        similarArtist: { findMany: mockSimilar },
        album: { findMany: mockAlbums },
        federationPeer: { findMany: async () => [] },
        recentRelease: { findMany: mockStored },
    },
}));
jest.mock("../../lidarr", () => ({
    lidarrService: {
        getCalendar: mockCalendar,
        getMonitoredArtists: mockMonitored,
    },
}));
jest.mock("../../listenerTaste/tasteProfile", () => ({
    loadTasteProfile: mockProfile,
}));
jest.mock("../newReleases", () => ({
    findHiddenReleases: mockHidden,
    loadFollowedReleases: mockFollowed,
    toRadarItems: mockItems,
}));
jest.mock("../releaseLookupJobs", () => ({
    requestReleaseLookup: mockRequest,
}));

import type { ReleaseRadarItem } from "../../releaseContracts";
import { loadReleaseRadar, mergeRadarItems } from "../releaseRadar";

const NOW = new Date("2026-05-10T12:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const RANGE = { daysBack: 30, daysAhead: 90 };

const item = (over: Partial<ReleaseRadarItem>): ReleaseRadarItem => ({
    id: "a",
    title: "One",
    artistName: "Air",
    artistCredit: "Air",
    albumMbid: "a",
    type: null,
    releaseDate: "2026-05-01",
    coverUrl: null,
    coverPending: false,
    source: "lidarr",
    status: "released",
    inLibrary: false,
    canDownload: true,
    ...over,
});
const followed = item({
    type: "EP",
    artistCredit: "Air & Beth",
    coverPending: true,
    source: "musicbrainz",
});

const calendar = (albumMbid: string, inDays: number, over: object = {}) => ({
    id: albumMbid,
    title: `Title ${albumMbid}`,
    artistName: "Air",
    artistMbid: "artist-1",
    albumMbid,
    releaseDate: new Date(NOW.getTime() + inDays * DAY_MS).toISOString(),
    coverUrl: null,
    hasFile: false,
    ...over,
});

describe("mergeRadarItems", () => {
    it("lists a release of both sources once and fills in what Lidarr lacks", () => {
        const planned = item({ id: 7, inLibrary: true });
        expect(mergeRadarItems([planned], [followed])).toEqual([
            {
                ...planned,
                type: "EP",
                artistCredit: "Air & Beth",
                coverPending: true,
            },
        ]);
    });

    it("keeps the Lidarr cover and releases of a single source", () => {
        const planned = item({ id: 7, coverUrl: "https://lidarr/1" });
        const only = item({ id: 8, albumMbid: "b" });
        const other = { ...followed, id: "c", albumMbid: "c" };
        const merged = mergeRadarItems([planned, only], [followed, other]);
        expect(merged.map(({ id }) => id)).toEqual([7, 8, "c"]);
        expect(merged[0]).toMatchObject({
            coverUrl: "https://lidarr/1",
            coverPending: false,
        });
    });
});

describe("loadReleaseRadar", () => {
    const load = () => loadReleaseRadar("alice", RANGE, NOW);

    beforeEach(() => {
        jest.resetAllMocks();
        features.discovery = true;
        mockCalendar.mockResolvedValue([]);
        mockMonitored.mockResolvedValue([]);
        mockSimilar.mockResolvedValue([]);
        mockAlbums.mockResolvedValue([]);
        mockStored.mockResolvedValue([]);
        mockHidden.mockResolvedValue(new Set());
        mockItems.mockResolvedValue([]);
        mockProfile.mockResolvedValue({
            avoidedKeys: new Set(),
            avoidedMbids: new Set(),
        });
        mockFollowed.mockResolvedValue({
            releases: [],
            needsLookup: false,
            isPending: false,
        });
    });

    it("classifies calendar releases by date and ownership", async () => {
        mockCalendar.mockResolvedValue([
            calendar("RG-FUTURE", 1),
            calendar("rg-owned", -1),
            calendar("rg-missing", -2),
        ]);
        mockMonitored.mockResolvedValue([{ mbid: "artist-1" }]);
        mockSimilar.mockResolvedValue(
            ["artist-9", "artist-1", null].map((mbid) => ({
                toArtist: { mbid },
            })),
        );
        mockAlbums.mockResolvedValue([
            {
                rgMbid: "RG-OWNED",
                title: "Any",
                artist: { name: "Air", mbid: "temp-1" },
            },
        ]);
        const radar = await load();
        expect(radar).toMatchObject({
            monitoredArtistCount: 1,
            similarArtistCount: 1,
        });
        const summary = (items: ReleaseRadarItem[]) =>
            items.map((entry) => [
                entry.albumMbid,
                entry.status,
                entry.inLibrary,
                entry.canDownload,
            ]);
        expect(summary(radar.upcoming)).toEqual([
            ["rg-future", "upcoming", false, false],
        ]);
        expect(summary(radar.recent)).toEqual([
            ["rg-owned", "available", true, false],
            ["rg-missing", "released", false, true],
        ]);
    });

    it("recognizes an untagged album by name, unless it is only a single", async () => {
        mockCalendar.mockResolvedValue([calendar("rg-1", -1)]);
        const album = {
            rgMbid: "temp-1",
            title: "Title RG-1 (Deluxe Edition)",
            primaryType: "Album",
            artist: { name: "AIR", mbid: "temp-1" },
        };
        mockAlbums.mockResolvedValue([album]);
        expect((await load()).recent[0].inLibrary).toBe(true);
        mockAlbums.mockResolvedValue([{ ...album, title: "Other" }]);
        expect((await load()).recent[0].inLibrary).toBe(false);
        const mbid = "f59c5520-5f46-4d2c-b2c4-822eabf53419";
        mockAlbums.mockResolvedValue([
            { ...album, artist: { name: "Former name", mbid } },
        ]);
        expect((await load()).recent[0].inLibrary).toBe(false);
        mockCalendar.mockResolvedValue([
            calendar("rg-1", -1, { artistMbid: mbid }),
        ]);
        expect((await load()).recent[0].inLibrary).toBe(true);
        const namesake = "0383dadf-2a4e-4d10-a46a-e9e041da8eb3";
        const ofPeer = Buffer.from(namesake).toString("base64url");
        for (const mbid of [namesake, `federation:peer:${ofPeer}`]) {
            mockAlbums.mockResolvedValue([
                { ...album, artist: { name: "Air", mbid } },
            ]);
            expect((await load()).recent[0].inLibrary).toBe(false);
        }
        mockAlbums.mockResolvedValue([{ ...album, primaryType: "Single" }]);
        mockStored.mockResolvedValue([
            { rgMbid: "rg-1", primaryType: "Album", artistMbids: [] },
        ]);
        expect((await load()).recent[0]).toMatchObject({
            inLibrary: false,
            // Only the listener's own releases may name the stored type.
            type: null,
        });
    });

    it("reads the real id that an album of a peer carries", async () => {
        const id = "0383dadf-2a4e-4d10-a46a-e9e041da8eb3";
        mockCalendar.mockResolvedValue([
            calendar(id, -1),
            calendar("rg-2", -1, { title: "Same" }),
        ]);
        const encoded = Buffer.from(id).toString("base64url");
        mockAlbums.mockResolvedValue([
            {
                rgMbid: `federation:peer:${encoded}`,
                title: "Same",
                primaryType: "Album",
                artist: { name: "Air", mbid: "temp-1" },
            },
        ]);
        const { recent } = await load();
        expect(recent.map((entry) => entry.inLibrary)).toEqual([true, false]);
    });

    it("leaves out hidden releases and disliked artists", async () => {
        mockCalendar.mockResolvedValue([
            calendar("keep", -1),
            calendar("hidden", -1),
            calendar("disliked", -1, { artistMbid: "LOUD" }),
            calendar("featured", -1),
            calendar("by-name", -1, { artistName: "Untagged" }),
        ]);
        mockHidden.mockResolvedValue(new Set(["hidden"]));
        mockProfile.mockResolvedValue({
            avoidedKeys: new Set(["untagged"]),
            avoidedMbids: new Set(["loud"]),
        });
        mockStored.mockResolvedValue([
            {
                rgMbid: "featured",
                primaryType: "Album",
                artistMbids: ["artist-1", "loud"],
            },
        ]);
        const names = async () =>
            (await load()).recent.map(({ albumMbid }) => albumMbid);
        expect(await names()).toEqual(["keep"]);
        features.discovery = false;
        expect(await names()).toEqual(["keep"]);
        expect(mockFollowed).toHaveBeenCalledTimes(1);
    });

    it("lists the closest releases of a very long calendar", async () => {
        const days = Array.from({ length: 1_200 }, (_, index) => index + 1);
        mockCalendar.mockResolvedValue([
            calendar("no-date", 0, { releaseDate: undefined }),
            ...days.reverse().map((day) => calendar(`rg-${day}`, day)),
        ]);
        const { upcoming } = await load();
        expect(upcoming).toHaveLength(1_000);
        expect(upcoming[0].albumMbid).toBe("rg-1");
    });

    it("asks for a lookup when the stored releases are old", async () => {
        mockFollowed.mockResolvedValue({
            releases: [],
            needsLookup: true,
            isPending: true,
        });
        expect(await load()).toMatchObject({ isPending: true });
        expect(mockRequest).toHaveBeenCalledWith("alice");
    });

    it("keeps the calendar when another Lidarr answer fails or hangs", async () => {
        mockCalendar.mockResolvedValue([calendar("keep", -1)]);
        mockMonitored.mockRejectedValueOnce(new Error("down"));
        expect((await load()).recent).toHaveLength(1);
        jest.useFakeTimers();
        try {
            mockMonitored.mockReturnValue(new Promise(() => undefined));
            const radar = load();
            await jest.advanceTimersByTimeAsync(8_000);
            expect(await radar).toMatchObject({
                recent: [{ albumMbid: "keep" }],
                monitoredArtistCount: 0,
            });
        } finally {
            jest.useRealTimers();
        }
    });
});
