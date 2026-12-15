import type { Client } from "pg";
import { prisma } from "../src/utils/db";
import { selectLibraryRadioStationTracks } from "../src/services/libraryRadioStationSelection";
import {
    createRadioPlaylist,
    appendRadioPlaylist,
    regenerateRadioPlaylist,
} from "../src/services/radioPlaylistService";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

const mockPool = jest.fn();
jest.mock("../src/services/libraryRadioCache", () => ({
    loadRadioIdCandidatePool: (key: string, load: () => Promise<string[]>) =>
        mockPool(key, load),
}));
const url = process.env.INTEGRATION_DATABASE_URL;
const db = process.env.VIBE_INTEGRATION_DATABASE;
const suite = url && db ? describe : describe.skip;
const ids = ["a", "b", "c", "d", "e", "f"];
const users = ["alice", "bob", "newcomer"];

async function seedLibrary() {
    await prisma.user.createMany({
        data: users.map((id) => ({ id, username: id })),
    });
    await prisma.artist.createMany({
        data: ids.map((id) => ({ id, mbid: id, name: id })),
    });
    await prisma.album.createMany({
        data: ids.map((id) => ({
            id,
            rgMbid: id,
            title: id,
            artistId: id,
            primaryType: "Album",
        })),
    });
    await prisma.track.createMany({
        data: ids.map((id) => ({
            id,
            albumId: id,
            title: id,
            trackNo: 1,
            duration: 180,
            fileModified: new Date(0),
            fileSize: 1000,
        })),
    });
}
async function play(userId: string, tracks: string) {
    await prisma.play.createMany({
        data: [...tracks].map((trackId) => ({ userId, trackId })),
    });
}
async function station(
    userId: string,
    type: "discovery" | "favorites",
    limit = 3,
) {
    const result = await selectLibraryRadioStationTracks({
        userId,
        type,
        limit,
    });
    return result.tracks.map((t) => t.id).sort();
}

suite("per-listener radio history", () => {
    let admin: Client | undefined;
    beforeAll(async () => {
        if (!url || !db) throw new Error("Missing disposable database");
        admin = await createScaleDatabase(url, db);
        await applyScaleMigrations(process.env.DATABASE_URL!);
        await seedLibrary();
    });
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && db) await dropScaleDatabase(admin, db);
    });
    beforeEach(async () => {
        await prisma.play.deleteMany();
        await play("alice", "abc");
        await play("bob", "def");
        const cache = new Map<string, Promise<string[]>>();
        mockPool.mockImplementation(
            (key: string, load: () => Promise<string[]>) => {
                if (!cache.has(key)) cache.set(key, load());
                return cache.get(key);
            },
        );
    });
    it("keeps simultaneous and repeated selections independent even with a shared cache", async () => {
        for (const [first, second] of [
            ["alice", "bob"],
            ["bob", "alice"],
        ]) {
            const [a, b] = await Promise.all([
                station(first, "favorites"),
                station(second, "favorites"),
            ]);
            expect(a).toEqual(
                first === "alice" ? ids.slice(0, 3) : ids.slice(3),
            );
            expect(b).toEqual(
                second === "alice" ? ids.slice(0, 3) : ids.slice(3),
            );
            expect(await station(first, "discovery")).toEqual(b);
            expect(await station(second, "discovery")).toEqual(a);
        }
        expect(mockPool).not.toHaveBeenCalled();
    });
    it("uses a neutral fallback after history is cleared and during cache outages", async () => {
        mockPool.mockRejectedValue(new Error("unavailable"));
        expect(await station("newcomer", "favorites", 6)).toEqual(ids);
        expect(await station("alice", "favorites", 6)).toEqual(ids.slice(0, 3));
        await prisma.play.deleteMany({ where: { userId: "alice" } });
        expect(await station("alice", "favorites", 6)).toEqual(ids);
        expect(await station("alice", "discovery", 6)).toEqual(ids);
    });
    it("excludes another listener's plays from the least-played pool", async () => {
        await play("alice", "aabbcde");
        await play("bob", "ccccccddddeeee");
        const found = await station("alice", "discovery", 2);
        expect(found).toHaveLength(2);
        expect(found.every((id) => ["c", "d", "e", "f"].includes(id))).toBe(
            true,
        );
    });
    it("preserves saved playlists until append or regeneration uses fresh personal history", async () => {
        const filter = { type: "favorites" } as const;
        const saved = await createRadioPlaylist("alice", filter, 3);
        expect(saved.entries.map((t) => t.id).sort()).toEqual(["a", "b", "c"]);
        await prisma.play.deleteMany({ where: { userId: "alice" } });
        await play("alice", "d");
        const existing = await createRadioPlaylist("alice", filter, 3);
        expect(existing.entries.map((t) => t.id).sort()).toEqual([
            "a",
            "b",
            "c",
        ]);
        const added = await appendRadioPlaylist("alice", saved.playlistId, 1);
        expect(added.entries.map((t) => t.id)).toEqual(["d"]);
        const fresh = await regenerateRadioPlaylist("alice", saved.playlistId);
        expect(fresh.entries.map((t) => t.id)).toEqual(["d"]);
    });
});
