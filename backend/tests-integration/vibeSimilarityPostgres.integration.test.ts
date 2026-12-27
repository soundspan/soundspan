import type { Client } from "pg";
import type { Prisma } from "@prisma/client";
import { getActiveSpace } from "../src/services/embeddingSpaces";
import { featureDetection } from "../src/services/featureDetection";
import { findSimilarTracks } from "../src/services/hybridSimilarity";
import { computeCalibration } from "../src/services/vibeCalibration";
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
const FIXED_TIME = new Date("2026-12-01T00:00:00.000Z");
const SOURCE = {
    energy: 0.8,
    valence: 0.7,
    bpm: 120,
    danceability: 0.6,
    acousticness: 0.2,
    instrumentalness: 0.1,
    key: "C",
    keyScale: "major",
};

type TrackSeed = { id: string } & Partial<Prisma.TrackCreateManyInput>;

const TRACKS: TrackSeed[] = [
    { id: "source", ...SOURCE },
    { id: "same", ...SOURCE },
    // The tempo score folds octaves, so half the tempo stays a close match.
    { id: "half-tempo", ...SOURCE, bpm: 60, energy: 0.75 },
    { id: "far", ...SOURCE, energy: 0.1, valence: 0.1, bpm: 95 },
    { id: "without-features" },
    { id: "removed", ...SOURCE, removedAt: FIXED_TIME },
];

function similarityModes(musicCNN: boolean, vibeEmbeddings: boolean): void {
    jest.spyOn(featureDetection, "getFeatures").mockResolvedValue({
        musicCNN,
        vibeEmbeddings,
        vibe: null as never,
    });
}

async function seedTracks(tracks: TrackSeed[]): Promise<void> {
    for (const [index, track] of tracks.entries()) {
        const { id } = track;
        await prisma.artist.create({
            data: { id, mbid: `mbid-${id}`, name: id },
        });
        await prisma.album.create({
            data: {
                id,
                rgMbid: `rg-${id}`,
                artistId: id,
                title: id,
                primaryType: "Album",
            },
        });
        await prisma.track.createMany({
            data: {
                albumId: id,
                title: id,
                trackNo: index + 1,
                duration: 180,
                fileModified: FIXED_TIME,
                fileSize: 1_000,
                ...track,
            },
        });
    }
}

async function seedVector(trackId: string, angle: number): Promise<void> {
    const { id: spaceId } = await getActiveSpace();
    const vector = `[${Math.cos(angle)},${Math.sin(angle)},${Array(510).fill(0).join(",")}]`;
    await prisma.$executeRaw`
        INSERT INTO track_embeddings (track_id, space_id, embedding)
        VALUES (${trackId}, ${spaceId}, ${vector}::vector)
    `;
}

describeWithPostgres("vibe similarity PostgreSQL behavior", () => {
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
        await seedTracks(TRACKS);
    });

    afterEach(() => jest.restoreAllMocks());

    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && databaseName) {
            await dropScaleDatabase(admin, databaseName);
        }
    });

    it("ranks tracks by audio features when there are no vectors", async () => {
        similarityModes(true, false);
        const similar = await findSimilarTracks("source", 10);
        expect(similar.map((track) => track.id)).toEqual([
            "same",
            "half-tempo",
            "far",
        ]);
        expect(similar[0].similarity).toBeCloseTo(1, 5);
        expect(similar[2].similarity).toBeLessThan(similar[1].similarity);
    });

    it("limits the features ranking and needs a visible source", async () => {
        similarityModes(true, false);
        const [closest, ...rest] = await findSimilarTracks("source", 1);
        expect(closest.id).toBe("same");
        expect(rest).toEqual([]);
        await expect(findSimilarTracks("removed", 10)).resolves.toEqual([]);
    });

    it("builds the calibration ladder from stored vectors", async () => {
        const ids = Array.from({ length: 12 }, (_unused, index) => `v${index}`);
        await seedTracks(ids.map((id) => ({ id })));
        for (const [index, id] of ids.entries()) {
            await seedVector(id, (index * Math.PI) / 22);
        }
        const { sampleSize, quantiles } = await computeCalibration();
        expect(sampleSize).toBe(12);
        // Neighbors are 1/22 of a half turn apart, and the ends a quarter turn.
        expect(quantiles[0]).toBeCloseTo(1 - Math.cos(Math.PI / 22), 4);
        expect(quantiles[100]).toBeCloseTo(1, 4);
    });
});
