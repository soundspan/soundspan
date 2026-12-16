import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import {
    getCachedPeerTranscode,
    identifyPeerTranscode,
    publishPeerTranscode,
} from "../src/services/federatedTranscodeCache";
import { config } from "../src/config";
import type { FederationEnvelope } from "../src/services/federationClient";
import type {
    AlbumEnvelope,
    ArtistEnvelope,
    TrackEnvelope,
} from "../src/workers/processors/federationSyncPage";
import {
    upsertFederationAlbumPage,
    upsertFederationArtistPage,
    upsertFederationTrackPage,
} from "../src/workers/processors/federationSyncPersistence";
import { processFederationSync } from "../src/workers/processors/federationSyncProcessor";
import { prisma } from "../src/utils/db";
import { createPrismaClient } from "../src/utils/prismaClientFactory";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

interface ProcessorClient {
    getManifest: jest.Mock;
    getCatalogItems: jest.Mock;
    getCatalogDelta: jest.Mock;
    getCatalogItem: jest.Mock;
    getPresence: jest.Mock;
}

const mockProcessorClients = new Map<string, ProcessorClient>();
const mockCreateFederationClient = jest.fn((peer: { id: string }) => {
    const client = mockProcessorClients.get(peer.id);
    if (!client) throw new Error(`Missing test client for ${peer.id}`);
    return client;
});

jest.mock("../src/services/federationClient", () => {
    class FederationCursorError extends Error {
        constructor(readonly currentEpoch: string) {
            super("federation cursor changed");
        }
    }
    class FederationHttpError extends Error {
        constructor(readonly status: number) {
            super(`federation HTTP ${status}`);
        }
    }
    return {
        createFederationClient: (peer: { id: string }) =>
            mockCreateFederationClient(peer),
        MAX_PAGE_ITEMS: 500,
        FederationEpochMismatchError: FederationCursorError,
        FederationStaleCursorError: FederationCursorError,
        FederationHttpError,
    };
});

jest.mock("../src/services/embeddingSpaces", () => {
    class NoActiveEmbeddingSpaceError extends Error {}
    return {
        getActiveSpace: jest.fn(async () => null),
        NoActiveEmbeddingSpaceError,
    };
});

let mockAfterRebindRead: (() => Promise<void>) | undefined;
let mockBeforeCacheRead: (() => Promise<void>) | undefined;
let mockAfterTrackRead: (() => Promise<void>) | undefined;

// Let a second connection commit immediately after a genuine candidate read.
jest.mock("../src/utils/db", () => {
    const original =
        jest.requireActual<typeof import("../src/utils/db")>("../src/utils/db");
    const prisma = original.prisma.$extends({
        query: {
            transcodedFile: {
                async findMany({ args, query }) {
                    const before = mockBeforeCacheRead;
                    mockBeforeCacheRead = undefined;
                    await before?.();
                    return query(args);
                },
            },
            track: {
                async findMany({ args, query }) {
                    const rows = await query(args);
                    if (args.where?.peerId && args.where.remoteId) {
                        const after = mockAfterTrackRead;
                        mockAfterTrackRead = undefined;
                        await after?.();
                    }
                    if (args.where?.origin === "FEDERATED") {
                        const after = mockAfterRebindRead;
                        mockAfterRebindRead = undefined;
                        await after?.();
                    }
                    return rows;
                },
            },
        },
    });
    return { ...original, prisma };
});

const integrationDatabaseUrl = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres =
    integrationDatabaseUrl && databaseName ? describe : describe.skip;

const peerId = "federation-apply-peer";
const processorEpoch = "processor-epoch";
const initialCursor = "2026-08-20T11:00:00.000Z";
const nextSince = "2026-08-20T14:00:00.000Z";

function processorClient(
    getCatalogDelta: ProcessorClient["getCatalogDelta"],
    getCatalogItem: ProcessorClient["getCatalogItem"] = jest.fn(),
): ProcessorClient {
    return {
        getManifest: jest.fn(async () => ({
            catalogEpoch: processorEpoch,
            mediaTypes: ["artist", "album", "track"],
            serverTime: nextSince,
        })),
        getCatalogItems: jest.fn(),
        getCatalogDelta,
        getCatalogItem,
        getPresence: jest.fn(async () => ({ users: [] })),
    };
}

function deltaPage(
    changes: readonly FederationEnvelope[],
    nextCursor: string | null = null,
) {
    return {
        kind: "ok" as const,
        changes,
        tombstones: [],
        nextCursor,
        nextSince,
        skippedInvalid: 0,
        skippedUnknownTombstones: 0,
    };
}

async function seedProcessorPeer(id: string): Promise<void> {
    await prisma.federationPeer.create({
        data: {
            id,
            name: id,
            direction: "CONSUMER",
            baseUrl: "https://peer.example",
            outboundToken: "test-token",
            scopes: ["library:read"],
            outboundStatus: "ACTIVE",
            lastSyncCursor: initialCursor,
            catalogEpoch: processorEpoch,
            createdById: "federation-apply-user",
        },
    });
}

function processorJob(id: string) {
    return { data: { peerId: id } } as Parameters<
        typeof processFederationSync
    >[0];
}

const artist = {
    id: "remote-artist",
    mediaType: "artist",
    updatedAt: "2026-08-20T12:00:00.000Z",
    attributes: {
        name: "Remote Artist",
        mbid: "remote-artist-mbid",
        normalizedName: "remote artist",
    },
} satisfies ArtistEnvelope;

const album = {
    id: "remote-album",
    mediaType: "album",
    updatedAt: "2026-08-20T12:01:00.000Z",
    parentRef: artist.id,
    attributes: {
        title: "Remote Album",
        rgMbid: "remote-album-rg-mbid",
        year: 2026,
        primaryType: "Album",
    },
} satisfies AlbumEnvelope;

const track = {
    id: "remote-track",
    mediaType: "track",
    updatedAt: "2026-08-20T12:02:00.000Z",
    parentRef: album.id,
    attributes: {
        title: "Remote Track",
        discNo: 1,
        trackNo: 2,
        duration: 183,
        mime: "audio/flac",
        fileSize: 1024,
        recordingMbid: "remote-recording-mbid",
        isrc: "USAAA2600001",
        audioHash: "sha256:remote",
        bpm: 123.5,
        energy: 0.75,
        loudnessLufs: -14.2,
        moodTags: ["focused"],
        essentiaGenres: ["electronic"],
        lastfmTags: ["synthwave"],
    },
} satisfies TrackEnvelope;

function trackEnvelope(
    id: string,
    parentRef: string,
    audioHash: string,
    fileSize = 1_024,
): TrackEnvelope {
    return {
        ...track,
        id,
        parentRef,
        attributes: {
            ...track.attributes,
            title: id,
            trackNo: id.endsWith("2") ? 2 : 1,
            recordingMbid: `${id}-recording`,
            isrc: `${id}-isrc`,
            audioHash,
            fileSize,
        },
    };
}

async function seedLocalDedupTargets(): Promise<void> {
    await prisma.artist.create({
        data: {
            id: "dedup-local-artist",
            mbid: "dedup-local-artist-mbid",
            name: "Dedup Local Artist",
            normalizedName: "dedup local artist",
        },
    });
    await prisma.album.create({
        data: {
            id: "dedup-local-album",
            rgMbid: "dedup-local-album-mbid",
            artistId: "dedup-local-artist",
            title: "Dedup Local Album",
            primaryType: "Album",
            location: "LIBRARY",
        },
    });
    for (const suffix of ["a", "b"] as const) {
        await prisma.track.create({
            data: {
                id: `dedup-local-${suffix}`,
                albumId: "dedup-local-album",
                title: `Dedup Local ${suffix}`,
                trackNo: suffix === "a" ? 1 : 2,
                discNo: 1,
                duration: 180,
                fileModified: new Date("2026-08-20T10:00:00.000Z"),
                fileSize: 1_024,
                audioHash: `dedup-hash-${suffix}`,
            },
        });
    }
}

async function seedRemoteDedupFixture(peerIdValue: string): Promise<void> {
    const remoteArtistId = `${peerIdValue}-artist-row`;
    const remoteAlbumId = `${peerIdValue}-album-row`;
    await prisma.artist.create({
        data: {
            id: remoteArtistId,
            peerId: peerIdValue,
            remoteId: "dedup-remote-artist",
            mbid: `${peerIdValue}-artist-mbid`,
            name: "Remote Dedup Artist",
            normalizedName: "remote dedup artist",
        },
    });
    await prisma.album.create({
        data: {
            id: remoteAlbumId,
            peerId: peerIdValue,
            remoteId: "dedup-remote-album",
            artistId: remoteArtistId,
            rgMbid: `${peerIdValue}-album-mbid`,
            title: "Remote Dedup Album",
            primaryType: "Album",
            location: "FEDERATED",
        },
    });
    for (const suffix of ["1", "2"] as const) {
        await prisma.track.create({
            data: {
                id: `${peerIdValue}-track-${suffix}`,
                peerId: peerIdValue,
                remoteId: `dedup-remote-track-${suffix}`,
                albumId: remoteAlbumId,
                title: `Remote Dedup Track ${suffix}`,
                trackNo: Number(suffix),
                discNo: 1,
                duration: 180,
                fileModified: new Date("2026-08-20T10:00:00.000Z"),
                fileSize: 1_024,
                origin: "FEDERATED",
                audioHash: "dedup-hash-a",
                dedupOfTrackId: "dedup-local-a",
            },
        });
    }
}

async function seedPeerParentHierarchy(
    peerIdValue: string,
    prefix = "poison",
): Promise<void> {
    await prisma.artist.create({
        data: {
            id: `${prefix}-parent-artist-row`,
            peerId: peerIdValue,
            remoteId: `${prefix}-parent-artist`,
            mbid: `${prefix}-parent-artist-mbid`,
            name: `${prefix} parent artist`,
            normalizedName: `${prefix} parent artist`,
        },
    });
    await prisma.album.create({
        data: {
            id: `${prefix}-parent-album-row`,
            peerId: peerIdValue,
            remoteId: `${prefix}-parent-album`,
            artistId: `${prefix}-parent-artist-row`,
            rgMbid: `${prefix}-parent-album-mbid`,
            title: `${prefix} parent album`,
            primaryType: "Album",
            location: "FEDERATED",
        },
    });
}

function poisonPageFixture() {
    const pageArtist = {
        ...artist,
        id: "poison-page-artist",
        attributes: {
            ...artist.attributes,
            mbid: "poison-page-artist-mbid",
        },
    } satisfies ArtistEnvelope;
    const validTrack = trackEnvelope(
        "poison-track-1",
        "poison-parent-album",
        "poison-hash-1",
    );
    const poisonTrack = trackEnvelope(
        "poison-track-2",
        "poison-parent-album",
        "poison-hash-2",
        4_294_967_297,
    );
    // Deliberately bypass HTTP validation to force an integer column failure.
    const invalid = {
        ...poisonTrack,
        attributes: { ...poisonTrack.attributes, duration: 2 ** 31 },
    };
    return { pageArtist, validTrack, poisonTrack: invalid };
}

async function expectPeerCursor(
    peerIdValue: string,
    expected: string,
): Promise<void> {
    await expect(
        prisma.federationPeer.findUnique({
            where: { id: peerIdValue },
            select: { lastSyncCursor: true },
        }),
    ).resolves.toEqual({ lastSyncCursor: expected });
}

function missingParentFixture() {
    const recoveredArtist = {
        ...artist,
        id: "recovered-artist",
        attributes: { ...artist.attributes, mbid: "recovered-artist-mbid" },
    } satisfies ArtistEnvelope;
    const recoveredAlbum = {
        ...album,
        id: "recovered-album",
        parentRef: recoveredArtist.id,
        attributes: { ...album.attributes, rgMbid: "recovered-album-mbid" },
    } satisfies AlbumEnvelope;
    const recoveredTrack = trackEnvelope(
        "recovered-track",
        recoveredAlbum.id,
        "recovered-track-hash",
    );
    return { recoveredArtist, recoveredAlbum, recoveredTrack };
}

async function expectRecoveredHierarchy(
    peerIdValue: string,
    remoteIds: readonly string[],
): Promise<void> {
    const [artistId, albumId, trackId] = remoteIds;
    const unique = (remoteId: string) => ({
        peerId_remoteId: { peerId: peerIdValue, remoteId },
    });
    await expect(
        prisma.artist.findUnique({
            where: unique(artistId),
            select: { id: true },
        }),
    ).resolves.not.toBeNull();
    await expect(
        prisma.album.findUnique({
            where: unique(albumId),
            select: { id: true },
        }),
    ).resolves.not.toBeNull();
    await expect(
        prisma.track.findUnique({
            where: unique(trackId),
            select: { id: true },
        }),
    ).resolves.not.toBeNull();
}

async function seedCandidatePage(id: string) {
    await seedProcessorPeer(id);
    await seedPeerParentHierarchy(id, "rebind");
    const data = Array.from({ length: 501 }, (_, index) => ({
        id: "candidate-" + String(index).padStart(3, "0"),
        albumId: "rebind-parent-album-row",
        peerId: id,
        remoteId: "old-" + index,
        origin: "FEDERATED" as const,
        title: "Old " + index,
        discNo: 1,
        trackNo: index === 500 ? 2 : 10,
        duration: 180,
        fileSize: 1024,
        fileModified: new Date(initialCursor),
        audioHash: index === 500 ? null : "same-first",
        displayTitle: "Personal " + index,
    }));
    await prisma.track.createMany({
        data: [
            ...data,
            ...["a-first", "candidate-499z"].map((key) => ({
                ...data[0],
                id: key,
                remoteId: key,
                discNo: 2,
                audioHash: null,
            })),
            {
                ...data[0],
                id: "absent",
                remoteId: "gone",
                removedAt: new Date(initialCursor),
            },
            {
                ...data[0],
                id: "another-disc",
                remoteId: "untouched",
                audioHash: null,
                discNo: 2,
                trackNo: 2,
            },
        ],
    });
}

async function checkReboundTrack(id: string, remoteId: string, index: number) {
    const row = await prisma.track.findUniqueOrThrow({
        where: { peerId_remoteId: { peerId: id, remoteId } },
        select: { id: true, displayTitle: true },
    });
    expect(row).toEqual({
        id: "candidate-" + String(index).padStart(3, "0"),
        displayTitle: "Personal " + index,
    });
}

function measuredFeatures(index: number, version: number) {
    if (version === 1)
        return { bpm: index, beatsCount: index, key: "C", danceabilityMl: 0.5 };
    if (index % 2 === 0)
        return {
            bpm: undefined,
            beatsCount: null,
            key: "G",
            danceabilityMl: undefined,
        };
    return { bpm: null, beatsCount: 0, key: undefined, danceabilityMl: 0 };
}

function measuredRows(id: string, version: number) {
    return Array.from({ length: 500 }, (_, index) => {
        const key = id + "-" + index;
        const title = key + "-v" + version;
        const person = {
            ...artist,
            id: "a-" + key,
            attributes: {
                ...artist.attributes,
                name: title,
                mbid: "mb-" + key,
            },
        };
        const release = {
            ...album,
            id: "b-" + key,
            parentRef: person.id,
            attributes: { ...album.attributes, title, rgMbid: "rg-" + key },
        };
        const song = {
            ...track,
            id: "t-" + key,
            parentRef: release.id,
            attributes: {
                ...track.attributes,
                ...measuredFeatures(index, version),
                fileSize: version === 1 ? 2 ** 31 - 1 : 4_294_967_297 + index,
                title,
                audioHash: "hash-" + title,
            },
        };
        return { person, release, song };
    });
}

async function writeMeasuredPages(id: string, version: number) {
    const client = createPrismaClient({
        connectionLimit: 1,
        log: [{ emit: "event", level: "query" }],
    });
    let count = 0;
    client.$on("query", () => {
        count += 1;
    });
    const rows = measuredRows(id, version);
    try {
        return await client.$transaction(async (tx) => {
            const baseline = count;
            const people = await upsertFederationArtistPage(
                tx,
                id,
                rows.map(({ person }) => ({
                    item: person,
                    mbid: person.attributes.mbid,
                })),
            );
            expect(count - baseline).toBe(1);
            const albums = await upsertFederationAlbumPage(
                tx,
                id,
                rows.map(({ release }, i) => ({
                    item: release,
                    rgMbid: release.attributes.rgMbid,
                    artistId: people[i].id,
                })),
            );
            expect(count - baseline).toBe(2);
            const tracks = await upsertFederationTrackPage(
                tx,
                id,
                rows.map(({ song }, i) => ({
                    item: song,
                    album: albums[i],
                    existing: null,
                })),
            );
            expect(count - baseline).toBe(3);
            return { people, albums, tracks };
        });
    } finally {
        await client.$disconnect();
    }
}

function competingTrack(peerId: string) {
    return {
        id: peerId + "-local",
        peerId,
        remoteId: peerId + "-track",
        albumId: peerId + "-parent-album-row",
        title: "Earlier recording",
        trackNo: 99,
        discNo: 2,
        duration: 12,
        fileModified: new Date(initialCursor),
        fileSize: 1024,
        origin: "FEDERATED" as const,
        audioHash: "previous-hash",
    };
}

type SyncRace = "insert" | "update" | "fill";
const competingCachePath = "peer-8eff267d-8900-49cb-8168-98f8c882d739.audio";

async function prepareCompetingSync(id: string, race: SyncRace) {
    const row = competingTrack(id);
    await seedProcessorPeer(id);
    await seedPeerParentHierarchy(id, id);
    if (race !== "insert")
        await prisma.track.create({
            data: race === "fill" ? row : { ...row, audioHash: "next-hash" },
        });
    const incoming = trackEnvelope(
        row.remoteId,
        id + "-parent-album",
        "next-hash",
    );
    mockProcessorClients.set(
        id,
        processorClient(jest.fn(async () => deltaPage([incoming]))),
    );
    mockAfterTrackRead = async () => {
        if (race !== "fill")
            await prisma.track.upsert({
                where: { id: row.id },
                create: row,
                update: { audioHash: row.audioHash },
            });
        await prisma.transcodedFile.create({
            data: {
                trackId: row.id,
                quality: "low",
                cacheSize: 3,
                cachePath: competingCachePath,
                sourceModified: row.fileModified,
            },
        });
    };
    return () => prisma.transcodedFile.count({ where: { trackId: row.id } });
}

async function withLateFill(
    id: string,
    check: (
        location: Parameters<typeof getCachedPeerTranscode>[0],
        count: () => Promise<number>,
    ) => Promise<void>,
) {
    const count = await prepareCompetingSync(id, "fill");
    const root = await mkdtemp(join(tmpdir(), "soundspan-late-peer-"));
    const prop = jest.replaceProperty(config.music, "transcodeCachePath", root);
    try {
        const { id: trackId, remoteId } = competingTrack(id);
        await check(
            { root, trackId, peerId: id, remoteId, quality: "low" },
            count,
        );
    } finally {
        mockBeforeCacheRead = undefined;
        mockAfterTrackRead = undefined;
        prop.restore();
        await rm(root, { recursive: true, force: true });
    }
}

function onSecondCacheRead(action: () => Promise<void>): void {
    mockBeforeCacheRead = async () => {
        mockBeforeCacheRead = action;
    };
}

async function applyWithoutHints(id: string) {
    return prisma.$transaction(async (transaction) => {
        const [artistRow] = await upsertFederationArtistPage(transaction, id, [
            {
                item: artist,
                mbid: id + "-artist-mbid",
            },
        ]);
        const [albumRow] = await upsertFederationAlbumPage(transaction, id, [
            {
                item: album,
                artistId: artistRow.id,
                rgMbid: id + "-album-mbid",
            },
        ]);
        const [trackRow] = await upsertFederationTrackPage(transaction, id, [
            {
                item: track,
                album: albumRow,
                existing: null,
            },
        ]);
        return { artistRow, albumRow, trackRow };
    });
}

async function actualRemoteAlbum(id: string) {
    const row = await prisma.album.findUniqueOrThrow({
        where: { peerId_remoteId: { peerId: id, remoteId: album.id } },
        select: { id: true, artistId: true, rgMbid: true },
    });
    return { ...row, remoteId: album.id };
}

describeWithPostgres(
    "federation catalog batch apply PostgreSQL behavior",
    () => {
        let admin: Client;

        beforeEach(() => {
            mockAfterRebindRead = undefined;
            mockAfterTrackRead = undefined;
            mockProcessorClients.clear();
            mockCreateFederationClient.mockClear();
        });

        beforeAll(async () => {
            admin = await createScaleDatabase(
                integrationDatabaseUrl!,
                databaseName!,
            );
            await applyScaleMigrations(process.env.DATABASE_URL!);
            await prisma.user.create({
                data: {
                    id: "federation-apply-user",
                    username: "federation-apply",
                },
            });
            await prisma.federationPeer.create({
                data: {
                    id: peerId,
                    name: "Batch peer",
                    direction: "CONSUMER",
                    scopes: ["library:read"],
                    createdById: "federation-apply-user",
                },
            });
        });

        afterAll(async () => {
            await prisma.$disconnect();
            if (admin && databaseName)
                await dropScaleDatabase(admin, databaseName);
        });

        it("uses one statement for each 500-row insert or fully changed page", async () => {
            const id = "federation-maximum-page";
            await seedProcessorPeer(id);
            const original = await writeMeasuredPages(id, 1);
            const changed = await writeMeasuredPages(id, 2);
            expect(changed.people).toEqual(original.people);
            expect(changed.albums).toEqual(original.albums);
            expect(changed.tracks.map((row) => row.id)).toEqual(
                original.tracks.map((row) => row.id),
            );
            const where = { peerId: id, title: { endsWith: "-v2" } };
            expect(
                await prisma.track.count({
                    where: {
                        ...where,
                        album: {
                            ...where,
                            artist: { peerId: id, name: { endsWith: "-v2" } },
                        },
                    },
                }),
            ).toBe(500);
            const songs = await prisma.track.findMany({
                where: { peerId: id },
                select: {
                    remoteId: true,
                    fileSize: true,
                    bpm: true,
                    beatsCount: true,
                    key: true,
                    danceabilityMl: true,
                },
                take: 500,
            });
            expect(songs).toHaveLength(500);
            for (const row of songs) {
                const index = Number(row.remoteId?.split("-").at(-1));
                expect(row.fileSize).toBe(4_294_967_297n + BigInt(index));
                expect(row).toMatchObject(
                    index % 2 === 0
                        ? {
                              bpm: index,
                              beatsCount: null,
                              key: "G",
                              danceabilityMl: 0.5,
                          }
                        : {
                              bpm: null,
                              beatsCount: 0,
                              key: "C",
                              danceabilityMl: 0,
                          },
                );
            }
        });

        it("rejects oversized pages before sending a statement", async () => {
            const id = "federation-too-many";
            await seedProcessorPeer(id);
            const input = Array.from({ length: 501 }, (_, index) => ({
                item: { ...artist, id: "a-" + index },
                mbid: id + "-" + index,
            }));
            await expect(
                prisma.$transaction((tx) =>
                    upsertFederationArtistPage(tx, id, input),
                ),
            ).rejects.toThrow("Federation page exceeded the item bound");
            expect(await prisma.artist.count({ where: { peerId: id } })).toBe(
                0,
            );
        });

        it.each<SyncRace>(["insert", "update", "fill"])(
            "retires competing cached audio after a successful page (%s)",
            async (race) => {
                const id = "cached-race-" + race;
                const cacheCount = await prepareCompetingSync(id, race);
                const dir = await mkdtemp(
                    join(tmpdir(), "soundspan-cached-peer-"),
                );
                const root = jest.replaceProperty(
                    config.music,
                    "transcodeCachePath",
                    dir,
                );
                const cachePath = join(dir, competingCachePath);
                try {
                    await writeFile(cachePath, "old");
                    if (race !== "fill") {
                        await expect(
                            processFederationSync(processorJob(id)),
                        ).rejects.toThrow();
                        expect(mockAfterTrackRead).toBeUndefined();
                        await expectPeerCursor(id, initialCursor);
                        expect(await cacheCount()).toBe(1);
                        expect(await readFile(cachePath, "utf8")).toBe("old");
                    }
                    await expect(
                        processFederationSync(processorJob(id)),
                    ).resolves.toMatchObject({ tracks: 1 });
                    await expectPeerCursor(id, nextSince);
                    expect(await cacheCount()).toBe(0);
                    await expect(readFile(cachePath)).rejects.toMatchObject({
                        code: "ENOENT",
                    });
                    expect(
                        await prisma.track.findUnique({
                            where: { id: id + "-local" },
                            select: { audioHash: true },
                        }),
                    ).toEqual({ audioHash: "next-hash" });
                } finally {
                    root.restore();
                    await rm(dir, { recursive: true, force: true });
                }
            },
        );

        it("leaves a current download intact during postcommit cleanup", async () => {
            const id = "fresh-after-commit";
            await withLateFill(id, async (location, count) => {
                mockAfterTrackRead = undefined;
                let path: string | undefined;
                onSecondCacheRead(async () => {
                    const input = await identifyPeerTranscode(location);
                    const file =
                        input.prefix +
                        "8eff267d-8900-49cb-8168-98f8c882d739.audio";
                    await writeFile(join(input.root, file), "new");
                    path = await publishPeerTranscode(
                        input,
                        file,
                        new Date(nextSince),
                    );
                });
                await expect(
                    processFederationSync(processorJob(id)),
                ).resolves.toMatchObject({ tracks: 1 });
                expect(path).toBeDefined();
                expect(await count()).toBe(1);
                await expect(getCachedPeerTranscode(location)).resolves.toBe(
                    path,
                );
            });
        });

        it("rejects stale audio after failed postcommit cleanup and replay", async () => {
            const id = "failed-postcommit-cleanup";
            await withLateFill(id, async (location, count) => {
                const path = join(location.root, competingCachePath);
                await writeFile(path, "old");
                onSecondCacheRead(async () => {
                    throw new Error("cache read unavailable");
                });
                await expect(
                    processFederationSync(processorJob(id)),
                ).rejects.toThrow("cache read unavailable");
                await expectPeerCursor(id, initialCursor);
                const saved = await prisma.track.findUniqueOrThrow({
                    where: { id: location.trackId },
                    select: { audioHash: true },
                });
                expect(saved.audioHash).toBe("next-hash");
                expect(await count()).toBe(1);
                await expect(
                    processFederationSync(processorJob(id)),
                ).resolves.toMatchObject({ tracks: 1 });
                await expectPeerCursor(id, nextSince);
                await expect(
                    getCachedPeerTranscode(location),
                ).resolves.toBeNull();
                expect(await count()).toBe(0);
                await expect(readFile(path)).rejects.toMatchObject({
                    code: "ENOENT",
                });
            });
        });

        it("returns the stored artist id when the preloaded artist was absent", async () => {
            const id = "federation-stale-artist";
            await seedProcessorPeer(id);
            const { artistRow } = await applyWithoutHints(id);
            const [persisted] = await prisma.$transaction((tx) =>
                upsertFederationArtistPage(tx, id, [
                    { item: artist, mbid: id + "-artist-mbid" },
                ]),
            );
            expect(persisted).toEqual(artistRow);
        });

        it("returns the stored album id after a competing insert", async () => {
            const id = "federation-stale-album";
            await seedProcessorPeer(id);
            const { artistRow, albumRow } = await applyWithoutHints(id);
            const [persisted] = await prisma.$transaction((tx) =>
                upsertFederationAlbumPage(tx, id, [
                    {
                        item: album,
                        artistId: artistRow.id,
                        rgMbid: id + "-album-mbid",
                    },
                ]),
            );
            expect(persisted).toEqual(albumRow);
        });

        it("keeps local identity, overrides and array order on a track replay without preload hints", async () => {
            const id = "federation-stale-track";
            await seedProcessorPeer(id);
            const { trackRow, albumRow } = await applyWithoutHints(id);
            const before = await prisma.track.update({
                where: { id: trackRow.id },
                data: {
                    displayTitle: "Local change",
                    dedupPinned: true,
                    updatedAt: new Date(initialCursor),
                },
            });
            const changed = {
                ...track,
                attributes: {
                    ...track.attributes,
                    bpm: undefined,
                    energy: null,
                    title: "Replacement",
                    moodTags: ["b", "a", "b"],
                    lastfmTags: undefined,
                },
            };
            const [persisted] = await prisma.$transaction((tx) =>
                upsertFederationTrackPage(tx, id, [
                    { item: changed, album: albumRow, existing: null },
                ]),
            );
            const after = await prisma.track.findUniqueOrThrow({
                where: { id: before.id },
            });
            expect(after).toMatchObject({
                title: "Replacement",
                displayTitle: "Local change",
                dedupPinned: true,
                bpm: 123.5,
                energy: null,
                moodTags: ["b", "a", "b"],
                lastfmTags: [],
                fileModified: before.fileModified,
            });
            expect(after.updatedAt.getTime()).toBeGreaterThan(
                before.updatedAt.getTime(),
            );
            expect(persisted).toEqual(trackRow);
        });

        it("rejects duplicate remote keys without publishing sibling changes", async () => {
            const id = "federation-duplicate-track";
            await seedProcessorPeer(id);
            await applyWithoutHints(id);
            const parent = await actualRemoteAlbum(id);
            const sibling = trackEnvelope("sibling", album.id, "sibling-hash");
            const rows = [sibling, track, track].map((item) => ({
                item,
                album: parent,
                existing: null,
            }));
            await expect(
                prisma.$transaction((tx) =>
                    upsertFederationTrackPage(tx, id, rows),
                ),
            ).rejects.toThrow();
            expect(await prisma.track.count({ where: { peerId: id } })).toBe(1);
        });

        it("keeps the earliest eligible row and finds later disc positions behind repeated keys", async () => {
            const id = "federation-rebind-page";
            await seedCandidatePage(id);
            mockAfterRebindRead = async () => {
                const changed = await prisma.track.updateMany({
                    where: {
                        peerId: id,
                        id: { in: ["a-first", "candidate-499z"] },
                    },
                    data: { audioHash: "unseen-hash" },
                });
                expect(changed.count).toBe(2);
            };
            const first = trackEnvelope(
                "new-1",
                "rebind-parent-album",
                "same-first",
            );
            const second = trackEnvelope(
                "new-2",
                "rebind-parent-album",
                "unseen-hash",
            );
            mockProcessorClients.set(
                id,
                processorClient(
                    jest.fn(async () => deltaPage([first, second])),
                ),
            );
            await expect(
                processFederationSync(processorJob(id)),
            ).resolves.toMatchObject({ tracks: 2 });
            expect(mockAfterRebindRead).toBeUndefined();
            await checkReboundTrack(id, first.id, 0);
            await checkReboundTrack(id, second.id, 500);
            expect(await prisma.track.count({ where: { peerId: id } })).toBe(
                505,
            );
            await expectPeerCursor(id, nextSince);
        });

        it("keeps the cursor after a concurrent change to a selected row and recovers on retry", async () => {
            const id = "federation-rebind-conflict";
            await seedProcessorPeer(id);
            await seedPeerParentHierarchy(id, "conflict");
            const target = await prisma.track.create({
                data: {
                    albumId: "conflict-parent-album-row",
                    peerId: id,
                    remoteId: "conflict-original",
                    title: "Before",
                    trackNo: 1,
                    discNo: 1,
                    duration: 180,
                    fileModified: new Date(initialCursor),
                    fileSize: 1024,
                    origin: "FEDERATED",
                    audioHash: "conflict-hash",
                },
            });
            const item = trackEnvelope(
                "conflict-1",
                "conflict-parent-album",
                "conflict-hash",
            );
            mockProcessorClients.set(
                id,
                processorClient(jest.fn(async () => deltaPage([item]))),
            );
            mockAfterRebindRead = async () => {
                await prisma.track.update({
                    where: { id: target.id },
                    data: { displayTitle: "Other writer" },
                });
            };
            await expect(
                processFederationSync(processorJob(id)),
            ).rejects.toThrow();
            await expectPeerCursor(id, initialCursor);
            const current = () =>
                prisma.track.findUniqueOrThrow({
                    where: { id: target.id },
                    select: { remoteId: true, displayTitle: true },
                });
            await expect(current()).resolves.toEqual({
                remoteId: "conflict-original",
                displayTitle: "Other writer",
            });
            await expect(
                processFederationSync(processorJob(id)),
            ).resolves.toMatchObject({ tracks: 1 });
            await expect(current()).resolves.toEqual({
                remoteId: item.id,
                displayTitle: "Other writer",
            });
            await expectPeerCursor(id, nextSince);
        });

        it("applies and replays one dependency-ordered page with sequential-equivalent state", async () => {
            const first = await prisma.$transaction(async (transaction) => {
                const [artistRow] = await upsertFederationArtistPage(
                    transaction,
                    peerId,
                    [{ item: artist, mbid: artist.attributes.mbid }],
                );
                const [albumRow] = await upsertFederationAlbumPage(
                    transaction,
                    peerId,
                    [
                        {
                            item: album,
                            artistId: artistRow.id,
                            rgMbid: album.attributes.rgMbid,
                        },
                    ],
                );
                const [trackRow] = await upsertFederationTrackPage(
                    transaction,
                    peerId,
                    [{ item: track, album: albumRow, existing: null }],
                );
                return { artistRow, albumRow, trackRow };
            });

            const replay = {
                ...track,
                updatedAt: "2026-08-20T13:02:00.000Z",
                attributes: {
                    ...track.attributes,
                    title: "Remote Track Updated",
                    bpm: undefined,
                    energy: null,
                },
            } satisfies TrackEnvelope;
            await prisma.$transaction(async (transaction) => {
                await upsertFederationArtistPage(transaction, peerId, [
                    {
                        item: artist,
                        mbid: artist.attributes.mbid,
                        existingId: first.artistRow.id,
                    },
                ]);
                await upsertFederationAlbumPage(transaction, peerId, [
                    {
                        item: album,
                        artistId: first.artistRow.id,
                        rgMbid: album.attributes.rgMbid,
                        existingId: first.albumRow.id,
                    },
                ]);
                await upsertFederationTrackPage(transaction, peerId, [
                    {
                        item: replay,
                        album: first.albumRow,
                        existing: first.trackRow,
                    },
                ]);
            });

            await expect(
                prisma.track.findUnique({
                    where: { id: first.trackRow.id },
                    select: {
                        title: true,
                        origin: true,
                        filePath: true,
                        removedAt: true,
                        bpm: true,
                        energy: true,
                        loudnessLufs: true,
                        moodTags: true,
                    },
                }),
            ).resolves.toEqual({
                title: "Remote Track Updated",
                origin: "FEDERATED",
                filePath: null,
                removedAt: null,
                bpm: 123.5,
                energy: null,
                loudnessLufs: -14.2,
                moodTags: ["focused"],
            });
            await expect(
                prisma.track.count({ where: { peerId, remoteId: track.id } }),
            ).resolves.toBe(1);
        });

        it("rolls back a poison-row page, retains the cursor, and succeeds after correction", async () => {
            const testPeerId = "federation-poison-peer";
            await seedProcessorPeer(testPeerId);
            await seedPeerParentHierarchy(testPeerId);
            const { pageArtist, validTrack, poisonTrack } = poisonPageFixture();
            const client = processorClient(
                jest.fn(async () =>
                    deltaPage([pageArtist, validTrack, poisonTrack]),
                ),
            );
            mockProcessorClients.set(testPeerId, client);

            await expect(
                processFederationSync(processorJob(testPeerId)),
            ).rejects.toThrow();
            await expect(
                prisma.artist.count({
                    where: { peerId: testPeerId, remoteId: pageArtist.id },
                }),
            ).resolves.toBe(0);
            await expect(
                prisma.track.count({ where: { peerId: testPeerId } }),
            ).resolves.toBe(0);
            await expectPeerCursor(testPeerId, initialCursor);

            const correctedTrack = trackEnvelope(
                poisonTrack.id,
                poisonTrack.parentRef,
                poisonTrack.attributes.audioHash ?? "poison-hash-2",
                poisonTrack.attributes.fileSize,
            );
            client.getCatalogDelta.mockResolvedValue(
                deltaPage([pageArtist, validTrack, correctedTrack]),
            );

            await expect(
                processFederationSync(processorJob(testPeerId)),
            ).resolves.toMatchObject({ artists: 1, tracks: 2 });
            await expect(
                prisma.track.count({ where: { peerId: testPeerId } }),
            ).resolves.toBe(2);
            await expectPeerCursor(testPeerId, nextSince);
        });

        it("matches sequential dedup retargeting when two changes apply in one page", async () => {
            const batchPeerId = "federation-dedup-batch-peer";
            const sequentialPeerId = "federation-dedup-sequential-peer";
            await seedLocalDedupTargets();
            for (const id of [batchPeerId, sequentialPeerId]) {
                await seedProcessorPeer(id);
                await seedRemoteDedupFixture(id);
            }
            const updates = ["1", "2"].map((suffix) =>
                trackEnvelope(
                    `dedup-remote-track-${suffix}`,
                    "dedup-remote-album",
                    "dedup-hash-b",
                ),
            );
            mockProcessorClients.set(
                batchPeerId,
                processorClient(jest.fn(async () => deltaPage(updates))),
            );
            mockProcessorClients.set(
                sequentialPeerId,
                processorClient(
                    jest.fn(async ({ cursor }: { cursor?: string }) =>
                        cursor === "dedup-page-2"
                            ? deltaPage([updates[1]])
                            : deltaPage([updates[0]], "dedup-page-2"),
                    ),
                ),
            );

            await processFederationSync(processorJob(batchPeerId));
            await processFederationSync(processorJob(sequentialPeerId));

            const stateFor = (id: string) =>
                prisma.track.findMany({
                    where: { peerId: id },
                    orderBy: { remoteId: "asc" },
                    select: {
                        remoteId: true,
                        audioHash: true,
                        dedupOfTrackId: true,
                    },
                });
            const batchState = await stateFor(batchPeerId);
            const sequentialState = await stateFor(sequentialPeerId);
            expect(batchState).toEqual(sequentialState);
            expect(batchState).toEqual([
                {
                    remoteId: "dedup-remote-track-1",
                    audioHash: "dedup-hash-b",
                    dedupOfTrackId: "dedup-local-b",
                },
                {
                    remoteId: "dedup-remote-track-2",
                    audioHash: "dedup-hash-b",
                    dedupOfTrackId: "dedup-local-b",
                },
            ]);
        });

        it("persists missing parents fetched at the HTTP boundary before applying the page", async () => {
            const testPeerId = "federation-parent-recovery-peer";
            await seedProcessorPeer(testPeerId);
            const { recoveredArtist, recoveredAlbum, recoveredTrack } =
                missingParentFixture();
            const getCatalogItem = jest.fn(
                async (mediaType: string, remoteId: string) => {
                    if (mediaType === "album" && remoteId === recoveredAlbum.id)
                        return recoveredAlbum;
                    if (
                        mediaType === "artist" &&
                        remoteId === recoveredArtist.id
                    ) {
                        return recoveredArtist;
                    }
                    throw new Error("unexpected parent request");
                },
            );
            const client = processorClient(
                jest.fn(async () => deltaPage([recoveredTrack])),
                getCatalogItem,
            );
            mockProcessorClients.set(testPeerId, client);

            await expect(
                processFederationSync(processorJob(testPeerId)),
            ).resolves.toMatchObject({ tracks: 1 });
            expect(getCatalogItem.mock.calls).toEqual([
                ["album", recoveredAlbum.id],
                ["artist", recoveredArtist.id],
            ]);
            await expectRecoveredHierarchy(testPeerId, [
                recoveredArtist.id,
                recoveredAlbum.id,
                recoveredTrack.id,
            ]);
        });
    },
);
