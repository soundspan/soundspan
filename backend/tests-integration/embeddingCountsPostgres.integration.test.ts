import type { Client } from "pg";
import type { Prisma } from "@prisma/client";
import { invalidateActiveSpaceCache } from "../src/services/embeddingSpaces";
import { featureDetection } from "../src/services/featureDetection";
import {
    countEmbeddedBrowsableTracks,
    countEmbeddedBrowsableTracksInSpace,
    countEmbeddedLocalTracks,
} from "../src/services/trackEmbeddings";
import { prisma } from "../src/utils/db";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

const integrationDatabaseUrl = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres =
    integrationDatabaseUrl && databaseName ? describe : describe.skip;
const ACTIVE_SPACE = "space-counts-active";
const OTHER_SPACE = "space-counts-other";
const FIXED_TIME = new Date("2026-12-01T00:00:00.000Z");
const VECTOR = `[1,${Array(511).fill(0).join(",")}]`;

type TrackSeed = { id: string } & Partial<Prisma.TrackCreateManyInput>;

/** Every visibility state that a count must keep or drop. */
const TRACKS: TrackSeed[] = [
    { id: "local", filePath: "local.flac" },
    { id: "local-other-space", filePath: "other-space.flac" },
    { id: "local-without-vector", filePath: "without-vector.flac" },
    { id: "local-without-file" },
    {
        id: "local-removed",
        filePath: "removed.flac",
        removedAt: FIXED_TIME,
    },
    { id: "peer", origin: "FEDERATED", peerId: "peer-hides" },
    {
        id: "peer-hidden-copy",
        origin: "FEDERATED",
        peerId: "peer-hides",
        dedupOfTrackId: "local",
    },
    {
        id: "peer-shown-copy",
        origin: "FEDERATED",
        peerId: "peer-shows",
        dedupOfTrackId: "local",
    },
    {
        id: "peer-copy-of-removed",
        origin: "FEDERATED",
        peerId: "peer-hides",
        dedupOfTrackId: "local-removed",
    },
    {
        id: "peer-removed",
        origin: "FEDERATED",
        peerId: "peer-hides",
        removedAt: FIXED_TIME,
    },
];
const OTHER_SPACE_TRACKS = ["local-other-space", "peer"];
const ACTIVE_SPACE_TRACKS = TRACKS.map(({ id }) => id).filter(
    (id) => id !== "local-other-space" && id !== "local-without-vector",
);

async function seedPeers(): Promise<void> {
    await prisma.user.create({ data: { id: "admin", username: "admin" } });
    await prisma.federationPeer.createMany({
        data: [
            { id: "peer-hides", showDedupedCopies: false },
            { id: "peer-shows", showDedupedCopies: true },
        ].map((peer) => ({
            ...peer,
            name: peer.id,
            direction: "CONSUMER" as const,
            scopes: [],
            createdById: "admin",
        })),
    });
}

async function seedTracks(): Promise<void> {
    await prisma.artist.create({
        data: { id: "artist", mbid: "artist-mbid", name: "Artist" },
    });
    await prisma.album.create({
        data: {
            id: "album",
            rgMbid: "album-mbid",
            artistId: "artist",
            title: "Album",
            primaryType: "Album",
        },
    });
    // One row at a time: a copy refers to a track that must exist first.
    for (const [index, track] of TRACKS.entries()) {
        await prisma.track.create({
            data: {
                albumId: "album",
                title: track.id,
                trackNo: index + 1,
                duration: 180,
                fileModified: FIXED_TIME,
                fileSize: 1_000,
                ...track,
            },
        });
    }
}

async function seedEmbeddings(): Promise<void> {
    await prisma.embeddingSpace.updateMany({
        where: { status: "active" },
        data: { status: "retired", retiredAt: FIXED_TIME },
    });
    await prisma.embeddingSpace.createMany({
        data: [
            { id: ACTIVE_SPACE, status: "active" as const },
            { id: OTHER_SPACE, status: "migrating" as const },
        ].map((space) => ({
            ...space,
            family: space.id,
            checkpointHash: space.id,
            dim: 512,
            preprocessing: {},
        })),
    });
    for (const [spaceId, trackIds] of [
        [ACTIVE_SPACE, ACTIVE_SPACE_TRACKS],
        [OTHER_SPACE, OTHER_SPACE_TRACKS],
    ] as const) {
        await prisma.$executeRaw`
            INSERT INTO track_embeddings (track_id, space_id, embedding)
            SELECT id, ${spaceId}, ${VECTOR}::vector
            FROM unnest(${[...trackIds]}::text[]) AS seed(id)
        `;
    }
}

describeWithPostgres("embedding count PostgreSQL behavior", () => {
    let admin: Client | undefined;

    beforeAll(async () => {
        if (!integrationDatabaseUrl || !databaseName) {
            throw new Error("PostgreSQL integration environment is missing");
        }
        admin = await createScaleDatabase(integrationDatabaseUrl, databaseName);
        const runtimeDatabaseUrl = process.env.DATABASE_URL;
        if (!runtimeDatabaseUrl) {
            throw new Error("Integration database URL was not initialized");
        }
        await applyScaleMigrations(runtimeDatabaseUrl);
        await seedPeers();
        await seedTracks();
        await seedEmbeddings();
        invalidateActiveSpaceCache();
    });

    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && databaseName) {
            await dropScaleDatabase(admin, databaseName);
        }
    });

    it("counts one space over the tracks that a listener can browse", async () => {
        // local, local-without-file, peer, peer-shown-copy, peer-copy-of-removed
        await expect(countEmbeddedBrowsableTracks()).resolves.toBe(5);
        await expect(
            countEmbeddedBrowsableTracksInSpace(OTHER_SPACE),
        ).resolves.toBe(2);
        await expect(
            countEmbeddedBrowsableTracksInSpace("space-unknown"),
        ).resolves.toBe(0);
    });

    it("counts only local tracks that still exist for analysis status", async () => {
        // local, local-without-file
        await expect(countEmbeddedLocalTracks()).resolves.toBe(2);
    });

    it("reports enrichment totals over local files and the active space", async () => {
        jest.spyOn(featureDetection, "getFeatures").mockResolvedValue({
            musicCNN: false,
            vibeEmbeddings: false,
            vibe: null as never,
        });
        // Loading the worker opens Redis clients, so only this test loads it.
        const { enrichmentStateService } =
            await import("../src/services/enrichmentState");
        try {
            const { getEnrichmentProgress } =
                await import("../src/workers/unifiedEnrichment");
            const { clapEmbeddings } = await getEnrichmentProgress();
            // Total: local, local-other-space, local-without-vector.
            expect(clapEmbeddings).toMatchObject({ total: 3, completed: 2 });
        } finally {
            await enrichmentStateService.disconnect();
        }
    });
});
