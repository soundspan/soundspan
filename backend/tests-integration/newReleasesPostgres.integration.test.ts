import type { Client } from "pg";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";
import {
    clearTasteLibrary,
    seedTasteArtist as seedArtist,
} from "./listenerTasteLibrary";

const mockSearch = jest.fn();
const mockPeek = jest.fn();
const mockResolve = jest.fn();
const mockAdd = jest.fn();
const mockAddBulk = jest.fn();
const mockCalendar = jest.fn();
const mockMonitored = jest.fn();
const mockRedis = new Map<string, string>();
jest.mock("../src/utils/redis", () => ({
    redisClient: {
        get: async (key: string) => mockRedis.get(key) ?? null,
        set: async (key: string, value: string, options?: { NX?: boolean }) => {
            if (options?.NX && mockRedis.has(key)) return null;
            mockRedis.set(key, value);
            return "OK";
        },
        setEx: async (key: string, _seconds: number, value: string) => {
            mockRedis.set(key, value);
            return "OK";
        },
    },
}));
jest.mock("../src/workers/queues", () => ({
    releaseLookupQueue: {
        add: (...args: unknown[]) => mockAdd(...args),
        addBulk: (...args: unknown[]) => mockAddBulk(...args),
    },
}));
jest.mock("../src/services/musicbrainz", () => ({
    musicBrainzService: {
        searchArtistReleaseGroups: (query: unknown) => mockSearch(query),
    },
}));
jest.mock("../src/services/lidarr", () => ({
    lidarrService: {
        getCalendar: () => mockCalendar(),
        getMonitoredArtists: () => mockMonitored(),
    },
}));
jest.mock("../src/services/metadata/albumCoverResolver", () => ({
    peekAlbumCovers: (albums: unknown[]) => mockPeek(albums),
    resolveAlbumCover: (album: unknown) => mockResolve(album),
}));

import { config } from "../src/config";
import { prisma } from "../src/utils/db";
import {
    listNewReleases,
    setReleaseHidden,
} from "../src/services/listenerDiscovery/newReleases";
import {
    findDueArtists,
    pruneReleases,
    refreshReleases,
} from "../src/services/listenerDiscovery/recentReleases";
import { loadArtistWeights } from "../src/services/listenerDiscovery/releaseArtists";
import { queueReleaseLookups } from "../src/services/listenerDiscovery/releaseLookupJobs";
import { loadReleaseRadar } from "../src/services/listenerDiscovery/releaseRadar";
import { applyTrackPreferenceSignalToTrackIds } from "../src/services/libraryTrackPreferences";
import { saveListeningPreferences } from "../src/services/listenerTaste/listeningPreferences";
import { loadTasteProfile } from "../src/services/listenerTaste/tasteProfile";
import { processReleaseLookup } from "../src/workers/processors/releaseLookupProcessor";

const url = process.env.INTEGRATION_DATABASE_URL;
const db = process.env.VIBE_INTEGRATION_DATABASE;
const suite = url && db ? describe : describe.skip;
const NOW = new Date("2026-05-10T12:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const inDays = (days: number) => new Date(NOW.getTime() + days * DAY_MS);
const dateText = (days: number) => inDays(days).toISOString().slice(0, 10);

const uuid = (kind: number, number: number) =>
    `${String(kind).padStart(8, "0")}-0000-4000-8000-${String(number).padStart(12, "0")}`;
const AIR = uuid(1, 1);
const MOBY = uuid(1, 2);
const BIG = uuid(1, 3);
const rg = (number: number) => uuid(2, number);
/** A release-group id with letters. */
const TAGGED = "0383dadf-2a4e-4d10-a46a-e9e041da8eb3";

interface GroupSeed {
    id: string;
    artists?: [mbid: string, name: string][];
    title?: string;
    daysAgo?: number;
    type?: string;
}

const group = ({
    id,
    artists = [[AIR, "Air"]],
    title = `Release ${id.slice(-2)}`,
    daysAgo = 5,
    type = "Album",
}: GroupSeed) => ({
    id,
    title,
    "primary-type": type,
    "first-release-date": dateText(-daysAgo),
    "artist-credit": artists.map(([mbid, name], index) => ({
        name,
        joinphrase: index < artists.length - 1 ? " & " : "",
        artist: { id: mbid, name },
    })),
});

/** Let MusicBrainz answer with these release groups on one page. */
function answer(...groups: ReturnType<typeof group>[]) {
    mockSearch.mockResolvedValue({
        releaseGroups: groups,
        received: groups.length,
        total: groups.length,
        pageSize: 100,
    });
}

const store = async (...groups: ReturnType<typeof group>[]) => {
    answer(...groups);
    await refreshReleases([AIR, MOBY, BIG], NOW);
};

const seedListener = (id: string) =>
    prisma.user.create({ data: { id, username: id } });

const play = (userId: string, artistId: string, count = 1) =>
    prisma.play.createMany({
        data: Array.from({ length: count }, () => ({
            userId,
            trackId: `${artistId}-0`,
            playedAt: NOW,
            recordedArtist: artistId,
        })),
    });

const shelf = async (userId = "alice", now = NOW, limit = 20) =>
    (await listNewReleases(userId, limit, now)).releases.map(({ id }) => id);

/** The artists that steer a listener's releases, without the fallback. */
async function followedBy(userId: string) {
    const { seeds } = await loadTasteProfile(userId, NOW);
    const own = seeds.filter(({ origin }) => origin !== "library");
    const picked = seeds.filter(({ key }) => key.startsWith("rock"));
    return { weights: await loadArtistWeights([...own, ...picked]) };
}

const storedIds = async () =>
    (await prisma.recentRelease.findMany({ orderBy: { rgMbid: "asc" } })).map(
        ({ rgMbid }) => rgMbid,
    );

function testLookups() {
    it("stores what MusicBrainz lists and replaces it with the next answer", async () => {
        await store(group({ id: rg(1) }), group({ id: rg(2) }));
        expect(await storedIds()).toEqual([rg(1), rg(2)]);
        expect(mockSearch).toHaveBeenCalledWith(
            expect.objectContaining({
                artistMbids: [AIR, MOBY, BIG],
                from: dateText(-90),
                to: dateText(90),
                offset: 0,
            }),
        );
        await store(group({ id: rg(2), title: "Renamed" }));
        expect(await prisma.recentRelease.findMany()).toEqual([
            expect.objectContaining({ rgMbid: rg(2), title: "Renamed" }),
        ]);
    });

    it("keeps releases of artists outside the lookup", async () => {
        await store(group({ id: rg(1), artists: [[MOBY, "Moby"]] }));
        answer(group({ id: rg(2) }));
        await refreshReleases([AIR], NOW);
        expect(await storedIds()).toEqual([rg(1), rg(2)]);
    });

    it("reads further pages and keeps old rows when the answer is cut off", async () => {
        await store(group({ id: rg(1) }));
        mockSearch.mockReset();
        mockSearch.mockImplementation(async ({ offset }) => ({
            releaseGroups: [group({ id: rg(10 + offset) })],
            received: 1,
            total: 100,
            pageSize: 1,
        }));
        await refreshReleases([AIR], NOW);
        expect(mockSearch).toHaveBeenCalledTimes(5);
        expect(await storedIds()).toEqual(
            [1, 10, 11, 12, 13, 14].map((number) => rg(number)),
        );
    });

    it("asks for fewer artists when the answer is too long", async () => {
        const totals: Record<string, number> = { [AIR]: 9, [MOBY]: 1 };
        mockSearch.mockImplementation(async ({ artistMbids, offset }) => {
            const total = artistMbids.reduce(
                (sum: number, id: string) => sum + (totals[id] ?? 0),
                0,
            );
            return {
                releaseGroups: [
                    group({
                        id: rg(offset + (artistMbids[0] === AIR ? 1 : 20)),
                        artists: [[artistMbids[0], "Any"]],
                    }),
                ].slice(0, total),
                received: Math.min(1, total),
                total,
                pageSize: 1,
            };
        });
        await refreshReleases([AIR, MOBY, BIG], NOW);
        expect(await findDueArtists([AIR, MOBY, BIG], NOW)).toEqual([]);
        expect(await storedIds()).toEqual([1, 2, 3, 4, 5, 20].map(rg));
    });

    it("does not replace a newer answer with an older one", async () => {
        const both: GroupSeed["artists"] = [
            [AIR, "Air"],
            [MOBY, "Moby"],
        ];
        answer(group({ id: rg(1) }), group({ id: rg(2), artists: both }));
        await refreshReleases([AIR], NOW);
        answer(
            group({ id: rg(3) }),
            group({ id: rg(4), artists: [[MOBY, "Moby"]] }),
        );
        const earlier = new Date(NOW.getTime() - 60_000);
        await refreshReleases([AIR, MOBY], earlier);
        expect(await storedIds()).toEqual([1, 2, 4].map(rg));
        const checks = await prisma.releaseArtistCheck.findMany();
        expect(
            new Map(checks.map((row) => [row.artistMbid, row.checkedAt])),
        ).toEqual(
            new Map([
                [AIR, NOW],
                [MOBY, earlier],
            ]),
        );
    });

    it("keeps everything when a lookup fails", async () => {
        await store(group({ id: rg(1) }));
        mockSearch.mockRejectedValue(new Error("busy"));
        await expect(refreshReleases([AIR], inDays(1))).rejects.toThrow("busy");
        expect(await storedIds()).toEqual([rg(1)]);
        expect(await findDueArtists([AIR], NOW)).toEqual([]);
    });

    it("keeps a newer credit that an older answer does not know", async () => {
        answer(
            group({
                id: rg(1),
                artists: [
                    [AIR, "Air"],
                    [MOBY, "Moby"],
                ],
            }),
        );
        await refreshReleases([MOBY], NOW);
        answer(group({ id: rg(1) }), group({ id: rg(2) }));
        await refreshReleases([AIR], new Date(NOW.getTime() - 60_000));
        const rows = await prisma.recentRelease.findMany({
            orderBy: { rgMbid: "asc" },
        });
        expect(rows.map(({ artistMbids }) => artistMbids)).toEqual([
            [AIR, MOBY],
            [AIR],
        ]);
    });

    it("keeps a newer answer for a shared release", async () => {
        const both: GroupSeed["artists"] = [
            [AIR, "Air"],
            [MOBY, "Moby"],
        ];
        answer(group({ id: rg(1), artists: both, title: "New title" }));
        await refreshReleases([MOBY], NOW);
        answer(group({ id: rg(1), artists: both, title: "Old title" }));
        const earlier = new Date(NOW.getTime() - 60_000);
        await refreshReleases([AIR], earlier);
        answer();
        await refreshReleases([AIR], earlier);
        expect(await prisma.recentRelease.findMany()).toEqual([
            expect.objectContaining({ title: "New title" }),
        ]);
    });

    it("lists new artists first and leaves out artists checked today", async () => {
        answer();
        await refreshReleases([AIR], inDays(-2));
        await refreshReleases([BIG], NOW);
        expect(await findDueArtists([AIR, MOBY, BIG, MOBY], NOW)).toEqual([
            MOBY,
            AIR,
        ]);
    });

    it("survives overlapping lookups", async () => {
        const shared: GroupSeed["artists"] = [
            [AIR, "Air"],
            [MOBY, "Moby"],
        ];
        answer(
            ...[1, 2, 3, 4].map((n) => group({ id: rg(n), artists: shared })),
        );
        await Promise.all([
            refreshReleases([AIR], NOW),
            refreshReleases([MOBY], NOW),
            refreshReleases([AIR, MOBY], NOW),
        ]);
        expect(await storedIds()).toEqual([1, 2, 3, 4].map(rg));
    });

    it("prunes old rows and keeps hidden releases", async () => {
        await store(group({ id: rg(1), daysAgo: 80 }), group({ id: rg(2) }));
        await setReleaseHidden("alice", rg(1), true);
        await setReleaseHidden("alice", rg(7), true);
        await setReleaseHidden("alice", rg(7), false);
        await shelf();
        await pruneReleases(inDays(20));
        expect(await storedIds()).toEqual([rg(2)]);
        expect(await prisma.releaseArtistCheck.count()).toBe(3);
        await pruneReleases(inDays(120));
        expect(await storedIds()).toEqual([]);
        expect(await prisma.releaseArtistCheck.count()).toBe(0);
        expect(await prisma.listenerRelease.findMany()).toEqual([
            expect.objectContaining({ rgMbid: rg(1), shownOn: null }),
        ]);
    });
}

function testShelf() {
    it("shows releases of played artists, newest first", async () => {
        await store(
            group({ id: rg(1), daysAgo: 30, type: "EP" }),
            group({ id: rg(2), daysAgo: 0 }),
            group({ id: rg(3), artists: [[MOBY, "Moby"]] }),
            group({ id: rg(4), daysAgo: -3 }),
        );
        mockPeek.mockResolvedValue([undefined, "https://covers.test/1.jpg"]);
        expect(await listNewReleases("alice", 20, NOW)).toEqual({
            isPending: false,
            releases: [
                expect.objectContaining({
                    id: rg(2),
                    coverUrl: null,
                    coverPending: true,
                    canDownload: true,
                }),
                {
                    id: rg(1),
                    title: "Release 01",
                    artistName: "Air",
                    artistCredit: "Air",
                    artistMbid: AIR,
                    albumMbid: rg(1),
                    type: "EP",
                    releaseDate: dateText(-30),
                    coverUrl: "https://covers.test/1.jpg",
                    coverPending: false,
                    source: "musicbrainz",
                    status: "released",
                    inLibrary: false,
                    canDownload: true,
                },
            ],
        });
        expect(mockAdd).not.toHaveBeenCalled();
    });

    it("asks the worker on a first visit and says so", async () => {
        expect(await listNewReleases("alice", 20, NOW)).toEqual({
            releases: [],
            isPending: true,
        });
        expect(mockAdd).toHaveBeenCalledWith(
            "release-lookup",
            { userId: "alice" },
            expect.objectContaining({ jobId: "release-lookup:visit:alice" }),
        );
        // An open page asks again soon. The worker gets one job.
        await listNewReleases("alice", 20, NOW);
        expect(mockAdd).toHaveBeenCalledTimes(1);
        mockRedis.clear();
        mockAdd.mockRejectedValue(new Error("redis down"));
        expect((await listNewReleases("alice", 20, NOW)).isPending).toBe(true);
        // A queue that never answers must not hold up the page either.
        mockRedis.clear();
        mockAdd.mockReturnValue(new Promise(() => undefined));
        expect((await listNewReleases("alice", 20, NOW)).isPending).toBe(true);
    });

    it("says that more can follow while an artist is new", async () => {
        await play("alice", "moby");
        answer(group({ id: rg(1) }));
        await refreshReleases([AIR], NOW);
        const partial = await listNewReleases("alice", 20, NOW);
        expect(partial).toMatchObject({
            releases: [{ id: rg(1) }],
            isPending: true,
        });
        await refreshReleases([MOBY], NOW);
        expect((await listNewReleases("alice", 20, NOW)).isPending).toBe(false);
    });

    it("looks up old data again while it still shows it", async () => {
        await store(group({ id: rg(1) }));
        const later = await listNewReleases("alice", 20, inDays(3));
        expect(later).toMatchObject({ isPending: false });
        expect(later.releases).toHaveLength(1);
        expect(mockAdd).toHaveBeenCalledTimes(1);
    });

    it("leaves out what the library has under any id", async () => {
        await seedArtist({ id: "owned" });
        await prisma.album.update({
            where: { id: "owned" },
            // File tags can write the id in upper case.
            data: { rgMbid: TAGGED.toUpperCase() },
        });
        await prisma.album.create({
            data: {
                id: "tagless",
                rgMbid: "temp-1",
                artistId: "air",
                title: "Moon Safari (Deluxe Edition)",
                primaryType: "Album",
                tracks: {
                    create: {
                        title: "Song",
                        trackNo: 1,
                        duration: 1,
                        fileModified: NOW,
                        fileSize: 1,
                    },
                },
            },
        });
        // A catalog row without songs is not in the library.
        await prisma.album.create({
            data: {
                rgMbid: rg(3),
                artistId: "air",
                title: "Listed",
                primaryType: "Album",
                location: "CATALOG",
            },
        });
        await store(
            group({ id: TAGGED }),
            group({ id: rg(2), title: "Moon Safari" }),
            group({ id: rg(3), title: "Listed" }),
        );
        expect(await shelf()).toEqual([rg(3)]);
    });

    it("keeps an album whose title a library single shares", async () => {
        await prisma.album.create({
            data: {
                rgMbid: rg(1),
                artistId: "air",
                title: "Same",
                primaryType: "Single",
                tracks: {
                    create: {
                        title: "Same",
                        trackNo: 1,
                        duration: 1,
                        fileModified: NOW,
                        fileSize: 1,
                    },
                },
            },
        });
        await store(
            group({ id: rg(1), title: "Same", type: "Single" }),
            group({ id: rg(2), title: "Same" }),
        );
        expect(await shelf()).toEqual([rg(2)]);
        // The same holds for a single whose files carry no MusicBrainz id.
        await prisma.album.updateMany({
            where: { rgMbid: rg(1) },
            data: { rgMbid: "temp-single" },
        });
        expect(await shelf()).toEqual([rg(2)]);
        await store(group({ id: rg(3), title: "Same", type: "EP" }));
        expect(await shelf()).toEqual([rg(3)]);
    });

    it("recognizes a peer album with encoded ids and another artist name", async () => {
        await prisma.federationPeer.create({
            data: {
                id: "peer",
                name: "Peer",
                direction: "CONSUMER",
                createdById: "alice",
                outboundStatus: "ACTIVE",
            },
        });
        const encode = (id: string) =>
            `federation:peer:${Buffer.from(id).toString("base64url")}`;
        await seedArtist({
            id: "of-peer",
            name: "Spelled Otherwise",
            mbid: encode(AIR),
            location: "FEDERATED",
            peerId: "peer",
        });
        await prisma.album.update({
            where: { id: "of-peer" },
            data: { rgMbid: encode(rg(1)) },
        });
        try {
            await store(group({ id: rg(1) }), group({ id: rg(2) }));
            expect(await shelf()).toEqual([rg(2)]);
        } finally {
            await prisma.artist.delete({ where: { id: "of-peer" } });
            await prisma.federationPeer.delete({ where: { id: "peer" } });
        }
    });

    it("recognizes an untagged album of a renamed artist", async () => {
        await prisma.artist.create({
            data: {
                name: "Former Name",
                normalizedName: "former name",
                mbid: TAGGED.toUpperCase(),
                albums: {
                    create: {
                        rgMbid: "temp-renamed",
                        title: "Moon Safari",
                        primaryType: "Album",
                        tracks: {
                            create: {
                                title: "Song",
                                trackNo: 1,
                                duration: 1,
                                fileModified: NOW,
                                fileSize: 1,
                            },
                        },
                    },
                },
            },
        });
        await store(
            group({
                id: rg(1),
                title: "Moon Safari",
                artists: [
                    [TAGGED, "Current Name"],
                    [AIR, "Air"],
                ],
            }),
            group({ id: rg(2) }),
        );
        expect(await shelf()).toEqual([rg(2)]);
    });

    it("skips releases with a disliked artist", async () => {
        await applyTrackPreferenceSignalToTrackIds(
            prisma,
            "alice",
            ["moby-0"],
            "thumbs_down",
            NOW,
        );
        await store(
            group({ id: rg(1) }),
            group({
                id: rg(2),
                artists: [
                    [AIR, "Air"],
                    [MOBY, "Moby"],
                ],
            }),
        );
        expect(await shelf()).toEqual([rg(1)]);
    });

    it("follows a streamed artist through a stored artist of the same name", async () => {
        await seedListener("bob");
        await prisma.play.create({
            data: {
                user: { connect: { id: "bob" } },
                source: "TIDAL",
                playedAt: NOW,
                recordedArtist: "Moby",
                trackTidal: {
                    create: {
                        tidalId: 1,
                        title: "Song",
                        artist: "Moby",
                        album: "Album",
                        duration: 180,
                    },
                },
            },
        });
        await store(group({ id: rg(1), artists: [[MOBY, "Moby"]] }));
        expect(await shelf("bob")).toEqual([rg(1)]);
    });

    it("does not guess between stored artists of the same name", async () => {
        await seedListener("bob");
        const twin = uuid(1, 9);
        await seedArtist({ id: "moby-2", name: "Moby", mbid: twin });
        await prisma.play.create({
            data: {
                user: { connect: { id: "bob" } },
                source: "TIDAL",
                playedAt: NOW,
                recordedArtist: "Moby",
            },
        });
        await store(group({ id: rg(1), artists: [[twin, "Moby"]] }));
        await prisma.artist.updateMany({
            where: { id: { in: ["moby", "moby-2"] } },
            data: { totalTrackCount: 0 },
        });
        const { weights } = await followedBy("bob");
        expect([...weights.keys()]).toEqual([]);
    });

    it("follows the same artists of a picked genre all day", async () => {
        await seedListener("bob");
        const ids = Array.from({ length: 60 }, (_, index) => index);
        for (const id of ids) {
            await seedArtist({
                id: `rock-${id}`,
                mbid: uuid(3, id),
                lastfmTags: ["rock"],
            });
        }
        await saveListeningPreferences("bob", {
            artists: [],
            genres: ["rock"],
        });
        const [one, two] = await Promise.all([
            followedBy("bob"),
            followedBy("bob"),
        ]);
        const first = [...one.weights.keys()];
        expect([...two.weights.keys()].sort()).toEqual([...first].sort());
        expect(first.length).toBeGreaterThan(5);
        expect([...(await followedBy("bob")).weights.keys()].sort()).toEqual(
            [...first].sort(),
        );
        // A dislike counts at once, although the songs are kept for the day.
        const { seeds } = await loadTasteProfile("bob", NOW);
        const [{ artistId, key }] = seeds;
        await applyTrackPreferenceSignalToTrackIds(
            prisma,
            "bob",
            [`${artistId}-0`],
            "thumbs_down",
            NOW,
        );
        const after = await loadTasteProfile("bob", NOW);
        expect(after.seeds.map((seed) => seed.key)).not.toContain(key);
        expect(after.seeds).toHaveLength(seeds.length - 1);
    });

    it("falls back to the largest library artists", async () => {
        await store(group({ id: rg(1), artists: [[BIG, "Big"]] }));
        expect(await shelf()).toEqual([rg(1)]);
        // Old data of the listener's own artist changes nothing.
        expect(await listNewReleases("alice", 20, inDays(3))).toMatchObject({
            releases: [{ id: rg(1) }],
            isPending: false,
        });
        expect(mockAdd).toHaveBeenCalledTimes(1);
    });
}

function testHiding() {
    it("hides a release for one listener until it is brought back", async () => {
        await seedListener("bob");
        await play("bob", "air");
        await store(group({ id: rg(1) }));
        await setReleaseHidden("alice", rg(1), true);
        expect(await shelf()).toEqual([]);
        expect(await shelf("bob")).toEqual([rg(1)]);
        await setReleaseHidden("alice", rg(1), false);
        expect(await shelf()).toEqual([rg(1)]);
    });
}

function testRest() {
    const SONGS = Array.from({ length: 40 }, (_, index) => index + 1);
    async function seedMany() {
        const artists = SONGS.map((n) => uuid(1, 100 + n));
        for (const n of SONGS) {
            await seedArtist({ id: `many-${n}`, mbid: artists[n - 1] });
            await play("alice", `many-${n}`);
        }
        answer(
            ...SONGS.map((n) =>
                group({ id: rg(n), artists: [[artists[n - 1], `many-${n}`]] }),
            ),
        );
        for (const from of [0, 25]) {
            await refreshReleases(artists.slice(from, from + 25), NOW);
        }
        await refreshReleases([AIR], NOW);
    }

    it("keeps the shelf for a day and shows others the next day", async () => {
        await seedMany();
        const today = await shelf("alice", NOW, 10);
        expect(today).toHaveLength(10);
        expect(await shelf("alice", inDays(0.4), 10)).toEqual(today);
        const tomorrow = await shelf("alice", inDays(1), 10);
        expect(await shelf("alice", inDays(1), 10)).toEqual(tomorrow);
        const repeated = tomorrow.filter((id) => today.includes(id));
        expect(repeated.length).toBeLessThan(5);
    });

    it("starts a new run after the rest", async () => {
        await store(group({ id: rg(1) }));
        const shownOn = async () =>
            (await prisma.listenerRelease.findFirstOrThrow()).shownOn;
        await shelf();
        await shelf("alice", inDays(5));
        expect(await shownOn()).toEqual(new Date("2026-05-10T00:00:00Z"));
        await shelf("alice", inDays(21));
        expect(await shownOn()).toEqual(new Date("2026-05-31T00:00:00Z"));
    });
}

const calendarItem = (over: object = {}) => ({
    id: 7,
    title: "From Lidarr",
    artistName: "Big",
    artistMbid: BIG,
    albumMbid: rg(50),
    releaseDate: `${dateText(10)}T00:00:00Z`,
    monitored: true,
    grabbed: false,
    hasFile: false,
    coverUrl: "https://lidarr.test/c.jpg",
    ...over,
});
const RANGE = { daysBack: 90, daysAhead: 90 };

function testRadar() {
    it("lists followed releases without Lidarr", async () => {
        await store(
            group({ id: rg(1), daysAgo: 3 }),
            group({ id: rg(2), daysAgo: 60 }),
            group({ id: rg(3), daysAgo: -20 }),
        );
        const radar = await loadReleaseRadar("alice", RANGE, NOW);
        expect(radar.recent.map(({ id }) => id)).toEqual([rg(1), rg(2)]);
        expect(radar.upcoming).toEqual([
            expect.objectContaining({ id: rg(3), canDownload: false }),
        ]);
        expect(radar).toMatchObject({
            isPending: false,
            monitoredArtistCount: 0,
        });
        const short = { daysBack: 30, daysAhead: 10 };
        expect(await loadReleaseRadar("alice", short, NOW)).toMatchObject({
            recent: [{ id: rg(1) }],
            upcoming: [],
        });
    });

    it("shows library releases next to an announced one, like the shelf", async () => {
        await store(
            group({ id: rg(1), daysAgo: -10 }),
            group({ id: rg(2), artists: [[BIG, "Big"]] }),
        );
        const { recent, upcoming } = await loadReleaseRadar(
            "alice",
            RANGE,
            NOW,
        );
        expect(recent.map(({ id }) => id)).toEqual(await shelf());
        expect(recent.map(({ id }) => id)).toEqual([rg(2)]);
        expect(upcoming.map(({ id }) => id)).toEqual([rg(1)]);
    });

    it("joins the Lidarr calendar and honors hidden releases", async () => {
        mockMonitored.mockResolvedValue([{ id: 1, name: "Big", mbid: BIG }]);
        mockCalendar.mockResolvedValue([
            calendarItem(),
            calendarItem({ id: 8, albumMbid: rg(1), coverUrl: null }),
            calendarItem({ id: 9, albumMbid: rg(51) }),
        ]);
        mockPeek.mockResolvedValue(["https://covers.test/1.jpg"]);
        await store(group({ id: rg(1), daysAgo: -10, type: "EP" }));
        await setReleaseHidden("alice", rg(51), true);
        const { upcoming, monitoredArtistCount } = await loadReleaseRadar(
            "alice",
            RANGE,
            NOW,
        );
        expect(monitoredArtistCount).toBe(1);
        expect(upcoming).toEqual([
            expect.objectContaining({
                id: 7,
                type: null,
            }),
            expect.objectContaining({
                id: 8,
                type: "EP",
                coverUrl: "https://covers.test/1.jpg",
            }),
        ]);
    });

    it("leaves disliked artists out of the calendar", async () => {
        await applyTrackPreferenceSignalToTrackIds(
            prisma,
            "alice",
            ["moby-0"],
            "thumbs_down",
            NOW,
        );
        mockCalendar.mockResolvedValue([
            calendarItem(),
            calendarItem({ id: 8, albumMbid: rg(51), artistMbid: MOBY }),
            calendarItem({ id: 9, albumMbid: rg(52) }),
        ]);
        await store(
            group({
                id: rg(52),
                artists: [
                    [BIG, "Big"],
                    [MOBY, "Moby"],
                ],
            }),
        );
        mockMonitored.mockRejectedValue(new Error("slow"));
        const ids = async () =>
            (await loadReleaseRadar("alice", RANGE, NOW)).upcoming.map(
                ({ id }) => id,
            );
        expect(await ids()).toEqual([7]);
        const { discovery } = config.features;
        Object.assign(config.features, { discovery: false });
        try {
            expect(await ids()).toEqual([7]);
        } finally {
            Object.assign(config.features, { discovery });
        }
    });

    it("goes on when Lidarr fails and leaves the lookup out when discovery is off", async () => {
        mockCalendar.mockRejectedValue(new Error("down"));
        expect(await loadReleaseRadar("alice", RANGE, NOW)).toMatchObject({
            recent: [],
            isPending: true,
        });
        expect(mockAdd).toHaveBeenCalledTimes(1);
        const { discovery } = config.features;
        Object.assign(config.features, { discovery: false });
        try {
            const radar = await loadReleaseRadar("alice", RANGE, NOW);
            expect(radar.isPending).toBe(false);
            expect(mockAdd).toHaveBeenCalledTimes(1);
        } finally {
            Object.assign(config.features, { discovery });
        }
    });
}

function testWorker() {
    it("looks up due artists once and warms the covers of the shelf", async () => {
        answer(group({ id: rg(1) }), group({ id: rg(2), daysAgo: -5 }));
        const job = { data: { userId: "alice" } };
        expect(await processReleaseLookup(job, NOW)).toBe(3);
        expect(mockResolve.mock.calls).toEqual([
            [{ artistName: "Air", albumTitle: "Release 01", rgMbid: rg(1) }],
        ]);
        expect(await processReleaseLookup(job, NOW)).toBe(0);
        expect(mockSearch).toHaveBeenCalledTimes(1);
        expect(mockAdd).not.toHaveBeenCalled();
        // The worker prepares the shelf, but only a visit shows it.
        expect(await prisma.listenerRelease.count()).toBe(0);
    });

    it("stops at a failed lookup and tries again next time", async () => {
        mockSearch.mockRejectedValue(new Error("busy"));
        const job = { data: { userId: "alice" } };
        expect(await processReleaseLookup(job, NOW)).toBe(0);
        answer(group({ id: rg(1) }));
        expect(await processReleaseLookup(job, NOW)).toBe(3);
        expect(await shelf()).toEqual([rg(1)]);
    });

    it("queues one job per active listener", async () => {
        await seedListener("bob");
        expect(await queueReleaseLookups(NOW)).toBe(1);
        expect(mockAddBulk.mock.calls[0][0]).toEqual([
            expect.objectContaining({ data: { userId: "alice" } }),
        ]);
    });
}

suite("new releases", () => {
    let admin: Client | undefined;

    beforeAll(async () => {
        if (!url || !db) throw new Error("Missing disposable database");
        admin = await createScaleDatabase(url, db);
        await applyScaleMigrations(process.env.DATABASE_URL!);
    });
    beforeEach(async () => {
        jest.resetAllMocks();
        mockRedis.clear();
        mockPeek.mockImplementation(async (albums: unknown[]) =>
            albums.map(() => undefined),
        );
        mockResolve.mockResolvedValue(null);
        mockCalendar.mockResolvedValue([]);
        mockMonitored.mockResolvedValue([]);
        await clearTasteLibrary();
        await prisma.recentRelease.deleteMany();
        await prisma.releaseArtistCheck.deleteMany();
        await seedListener("alice");
        await seedArtist({ id: "air", name: "Air", mbid: AIR });
        await seedArtist({ id: "moby", name: "Moby", mbid: MOBY });
        await seedArtist({ id: "big", name: "Big", mbid: BIG, tracks: 5 });
        await play("alice", "air", 2);
    });
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && db) await dropScaleDatabase(admin, db);
    });

    describe("lookups", testLookups);
    describe("shelf", testShelf);
    describe("hiding", testHiding);
    describe("rest", testRest);
    describe("radar", testRadar);
    describe("worker", testWorker);
});
