import type { Request, Response } from "express";
import type { Client } from "pg";
import { handleAlchemy } from "../src/routes/vibeAlchemy";
import { invalidateActiveSpaceCache } from "../src/services/embeddingSpaces";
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
const SPACE_ID = "space-vibe-alchemy";
const OTHER_SPACE_ID = "space-vibe-alchemy-other";
const ARTIST_ID = "vibe-alchemy-artist";
const ALBUM_ID = "vibe-alchemy-album";
const PEER_ID = "vibe-alchemy-peer";
const SEEDED_AT = new Date("2026-09-18T00:00:00.000Z");

/** Axis 0 is the wanted atmosphere, axis 1 the unwanted sound. */
const LOCAL_VECTORS: Record<string, readonly number[]> = {
    "seed-follow": [0.8, 0.6, 0],
    "seed-avoid": [0.1, 0.99, 0],
    "near-negative": [0.75, 0.65, 0.05],
    "useful-match": [0.9, 0.15, 0.3],
    "off-topic": [0.2, 0, 0.97],
};
/** Tracks that would rank first if the visibility rules let them through. */
const HIDDEN_VECTORS: Record<string, readonly number[]> = {
    "removed-match": [0.9, 0.1, 0.1],
    "deduped-match": [0.9, 0.1, 0.12],
};

interface AlchemyResponse {
    status: number;
    body: {
        error?: string;
        missingTrackIds?: string[];
        tracks: Array<{ id: string; distance: number; similarity: number }>;
    };
}

function vectorLiteral(head: readonly number[]): string {
    return `[${[...head, ...Array(512 - head.length).fill(0)].join(",")}]`;
}

async function blend(body: unknown): Promise<AlchemyResponse> {
    const captured = { status: 200, body: { tracks: [] } } as AlchemyResponse;
    const res = {
        status(code: number) {
            captured.status = code;
            return res;
        },
        json(payload: AlchemyResponse["body"]) {
            captured.body = payload;
            return res;
        },
    };
    await handleAlchemy({ body } as Request, res as unknown as Response);
    return captured;
}

async function blendAway(lessWeight: number): Promise<string[]> {
    const { status, body } = await blend({
        trackIds: ["seed-follow", "seed-avoid"],
        directions: ["more", "less"],
        weights: [1, lessWeight],
    });
    expect(status).toBe(200);
    return body.tracks.map((track) => track.id);
}

async function seedAlbum(): Promise<void> {
    await prisma.artist.create({
        data: { id: ARTIST_ID, mbid: `${ARTIST_ID}-mbid`, name: "Artist" },
    });
    await prisma.album.create({
        data: {
            id: ALBUM_ID,
            rgMbid: `${ALBUM_ID}-mbid`,
            artistId: ARTIST_ID,
            title: "Album",
            primaryType: "Album",
        },
    });
}

function trackRow(id: string, trackNo: number) {
    return {
        id,
        albumId: ALBUM_ID,
        title: id,
        trackNo,
        duration: 180,
        fileModified: SEEDED_AT,
        fileSize: 1_000,
    };
}

async function seedTracks(): Promise<void> {
    await prisma.track.createMany({
        data: Object.keys(LOCAL_VECTORS).map((id, i) => trackRow(id, i + 1)),
    });
    await prisma.track.create({
        data: { ...trackRow("removed-match", 10), removedAt: SEEDED_AT },
    });
}

async function seedSpaces(): Promise<void> {
    await prisma.embeddingSpace.updateMany({
        where: { status: "active" },
        data: { status: "retired", retiredAt: SEEDED_AT },
    });
    for (const [id, status] of [
        [SPACE_ID, "active"],
        [OTHER_SPACE_ID, "migrating"],
    ] as const) {
        await prisma.embeddingSpace.create({
            data: {
                id,
                family: id,
                checkpointHash: `${id}-hash`,
                dim: 512,
                preprocessing: {},
                status,
                hadVectors: true,
            },
        });
    }
}

async function insertVector(
    trackId: string,
    spaceId: string,
    head: readonly number[],
): Promise<void> {
    await prisma.$executeRaw`
        INSERT INTO track_embeddings (track_id, space_id, embedding)
        VALUES (${trackId}, ${spaceId}, ${vectorLiteral(head)}::vector)
    `;
}

async function seedEmbeddings(): Promise<void> {
    for (const [id, head] of Object.entries({
        ...LOCAL_VECTORS,
        ...HIDDEN_VECTORS,
    })) {
        await insertVector(id, SPACE_ID, head);
    }
    // In the other space the useful match sits on the unwanted sound.
    await insertVector("useful-match", OTHER_SPACE_ID, [0, 1, 0]);
}

async function seedDedupHiddenTrack(): Promise<void> {
    const owner = await prisma.user.create({
        data: { username: "vibe-alchemy-owner" },
    });
    await prisma.federationPeer.create({
        data: {
            id: PEER_ID,
            name: "Peer",
            direction: "CONSUMER",
            createdById: owner.id,
        },
    });
    await prisma.track.create({
        data: {
            ...trackRow("deduped-match", 11),
            origin: "FEDERATED",
            peerId: PEER_ID,
            remoteId: "remote-deduped-match",
            dedupOfTrackId: "seed-follow",
        },
    });
}

describeWithPostgres("vibe alchemy PostgreSQL correctness", () => {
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
        await seedAlbum();
        await seedTracks();
        await seedDedupHiddenTrack();
        await seedSpaces();
        await seedEmbeddings();
        invalidateActiveSpaceCache();
    });

    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && databaseName) {
            await dropScaleDatabase(admin, databaseName);
        }
    });

    it("demotes the near-negative track once the less seed gains weight", async () => {
        expect(await blendAway(0)).toEqual([
            "near-negative",
            "useful-match",
            "off-topic",
        ]);
        expect(await blendAway(2)).toEqual([
            "useful-match",
            "near-negative",
            "off-topic",
        ]);
    });

    it("returns finite scores and never a seed, a removed track or a hidden duplicate", async () => {
        const { body } = await blend({
            trackIds: ["seed-follow", "seed-avoid"],
            directions: ["more", "less"],
        });

        expect(body.tracks.map((track) => track.id).sort()).toEqual([
            "near-negative",
            "off-topic",
            "useful-match",
        ]);
        for (const track of body.tracks) {
            expect(Number.isFinite(track.distance)).toBe(true);
            expect(Number.isFinite(track.similarity)).toBe(true);
        }
    });

    it("does not accept a hidden track as a seed", async () => {
        const { status, body } = await blend({
            trackIds: ["seed-follow", "removed-match", "deduped-match"],
            directions: ["more", "less", "less"],
        });

        expect(status).toBe(404);
        expect(body.missingTrackIds).toEqual([
            "removed-match",
            "deduped-match",
        ]);
    });

    it("keeps the positive-only contract for duplicate ids", async () => {
        const { status, body } = await blend({
            trackIds: ["seed-follow", "seed-follow"],
        });

        expect(status).toBe(200);
        expect(body.tracks[0]?.id).toBe("near-negative");
        expect(body.tracks.map((track) => track.id)).not.toContain(
            "seed-follow",
        );
    });
});
