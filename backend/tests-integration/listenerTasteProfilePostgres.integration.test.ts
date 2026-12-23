import express from "express";
import type { Client } from "pg";
import request from "supertest";
import { prisma } from "../src/utils/db";
import {
    clearTasteLibrary,
    seedTasteArtist as seedArtist,
} from "./listenerTasteLibrary";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

const mockPass = (_req: unknown, _res: unknown, next: () => void) => next();
jest.mock("../src/middleware/auth", () => ({
    ...jest.requireActual("../src/middleware/auth"),
    requireAuth: mockPass,
    requireAdmin: mockPass,
}));
jest.mock("../src/middleware/rateLimiter", () => ({
    adminSurfaceLimiter: mockPass,
    authLimiter: mockPass,
}));
jest.mock("../src/utils/redis", () => ({
    redisClient: {
        get: async () => null,
        set: async () => "OK",
        setEx: async () => "OK",
    },
}));
jest.mock("../src/services/backup/restoreLock", () => ({
    isRestoreLockHeld: async () => false,
}));
jest.mock("../src/services/backup/restoreUploads", () => ({
    hasActiveRestoreUploadForRegistration: async () => false,
    sweepRestoreStaging: async () => undefined,
}));

import registerAdminUserInviteRoutes from "../src/routes/auth/adminUserInvites";
import onboarding from "../src/routes/onboarding";
import {
    getListeningPreferences,
    resetListeningPreferences,
    saveListeningPreferences,
    skipListeningPreferences,
    UnavailableChoicesError,
} from "../src/services/listenerTaste/listeningPreferences";
import { loadTasteHints } from "../src/services/listenerTaste/tasteHints";
import { provisionOidcUser } from "../src/services/oidcAccountResolution";

const url = process.env.INTEGRATION_DATABASE_URL;
const db = process.env.VIBE_INTEGRATION_DATABASE;
const suite = url && db ? describe : describe.skip;
const password = "integration-only";

const app = express();
app.use(express.json());
const authRouter = express.Router();
registerAdminUserInviteRoutes(authRouter);
app.use("/auth", authRouter);
app.use("/onboarding", onboarding);

const statusOf = async (username: string) => {
    const user = await prisma.user.findUniqueOrThrow({
        where: { username },
        include: { tasteProfile: true },
    });
    return user.tasteProfile?.status ?? null;
};
const seedListener = (id: string, pending = true) =>
    prisma.user.create({
        data: {
            id,
            username: id,
            ...(pending ? { tasteProfile: { create: {} } } : {}),
        },
    });
const pickArtists = (...ids: string[]) => ({
    artists: ids.map((artistId) => ({ artistId })),
    genres: [],
});

function testAccountCreation() {
    it("creates a pending profile on every account-creation path", async () => {
        const first = await request(app)
            .post("/onboarding/register")
            .send({ username: "first", password });
        const local = await request(app)
            .post("/auth/create-user")
            .send({ username: "local", password });
        const admin = await prisma.user.findUniqueOrThrow({
            where: { username: "first" },
        });
        await prisma.inviteCode.create({
            data: { code: "INVITE", createdBy: admin.id },
        });
        const invited = await request(app).post("/auth/register").send({
            inviteCode: "INVITE",
            username: "invited",
            displayName: "Invited",
            password,
            confirmPassword: password,
            email: "invited@example.test",
        });
        await provisionOidcUser(
            {
                sub: "subject",
                email: null,
                emailVerified: false,
                name: null,
                preferredUsername: "single_sign_on",
                groups: [],
            },
            "oidc:https://idp.example.test",
        );
        expect([first.status, local.status, invited.status]).toEqual([
            200, 200, 200,
        ]);
        for (const name of ["first", "local", "invited", "single_sign_on"]) {
            expect([name, await statusOf(name)]).toEqual([name, "PENDING"]);
        }
    });

    it("never prompts a listener without a profile, and lets them opt in", async () => {
        await seedListener("existing", false);
        await seedArtist({ id: "a" });
        await skipListeningPreferences("existing");
        expect((await getListeningPreferences("existing")).status).toBeNull();
        const saved = await saveListeningPreferences(
            "existing",
            pickArtists("a"),
        );
        expect(saved.status).toBe("COMPLETED");
    });
}

function testStatusTransitions() {
    it("skips only a pending setup and resets a completed one", async () => {
        await seedListener("alice");
        await seedArtist({ id: "a" });
        await skipListeningPreferences("alice");
        expect(await statusOf("alice")).toBe("SKIPPED");
        await saveListeningPreferences("alice", pickArtists("a"));
        await skipListeningPreferences("alice");
        expect(await statusOf("alice")).toBe("COMPLETED");
        await resetListeningPreferences("alice");
        expect(await getListeningPreferences("alice")).toEqual({
            status: "SKIPPED",
            artists: [],
            genres: [],
        });
    });

    it("saves nothing when one new choice is unavailable", async () => {
        await seedListener("alice");
        await seedArtist({ id: "a" });
        await expect(
            saveListeningPreferences("alice", pickArtists("a", "missing")),
        ).rejects.toBeInstanceOf(UnavailableChoicesError);
        expect(await getListeningPreferences("alice")).toMatchObject({
            status: "PENDING",
            artists: [],
        });
    });

    it("keeps two listeners apart", async () => {
        await seedListener("alice");
        await seedListener("bob");
        await seedArtist({ id: "a" });
        await seedArtist({ id: "b" });
        const alice = await saveListeningPreferences("alice", pickArtists("a"));
        await saveListeningPreferences("bob", pickArtists("b"));
        await expect(
            saveListeningPreferences("bob", {
                artists: [{ preferenceId: alice.artists[0].preferenceId }],
                genres: [],
            }),
        ).rejects.toBeInstanceOf(UnavailableChoicesError);
        await resetListeningPreferences("bob");
        expect((await loadTasteHints("alice")).artistIds).toEqual(["a"]);
        expect((await loadTasteHints("bob")).artistIds).toEqual([]);
    });

    it("never reads a mix of two sets during a concurrent replace", async () => {
        await seedListener("alice");
        await seedArtist({ id: "a", genres: ["dub"] });
        await seedArtist({ id: "b", genres: ["ska"] });
        const sets = [
            { ...pickArtists("a"), genres: ["dub"] },
            { ...pickArtists("b"), genres: ["ska"] },
        ];
        await saveListeningPreferences("alice", sets[0]);
        const seen = new Set<string>();
        let writing = true;
        const write = async () => {
            for (let round = 1; round <= 40; round += 1) {
                await saveListeningPreferences("alice", sets[round % 2]);
            }
            writing = false;
        };
        const read = async () => {
            while (writing) {
                const { artists, genres } =
                    await getListeningPreferences("alice");
                const ids = artists.map((artist) => artist.artistId);
                const names = genres.map((genre) => genre.genre);
                seen.add([...ids, ...names].join());
                const hints = await loadTasteHints("alice");
                seen.add([...hints.artistIds, ...hints.genres].join());
            }
        };
        await Promise.all([
            write().finally(() => {
                writing = false;
            }),
            read(),
            read(),
        ]);
        expect([...seen].sort()).toEqual(["a,dub", "b,ska"]);
    });

    it("keeps one complete set after concurrent saves", async () => {
        await seedListener("alice");
        for (const id of ["a", "b", "c"]) await seedArtist({ id });
        const sets = [
            ["a", "b"],
            ["b", "c"],
            ["c", "a"],
        ];
        await Promise.all(
            sets.map((ids) =>
                saveListeningPreferences("alice", pickArtists(...ids)),
            ),
        );
        expect(sets).toContainEqual((await loadTasteHints("alice")).artistIds);
    });
}

function testArtistLifecycle() {
    const savedArtist = async () =>
        (await getListeningPreferences("alice")).artists[0];

    it("deletes choices with the listener", async () => {
        await seedListener("alice");
        await seedArtist({ id: "a", genres: ["Dub"] });
        await saveListeningPreferences("alice", {
            ...pickArtists("a"),
            genres: ["dub"],
        });
        await prisma.user.delete({ where: { id: "alice" } });
        expect(await prisma.listenerTasteProfile.count()).toBe(0);
        expect(await prisma.listenerArtistPreference.count()).toBe(0);
        expect(await prisma.listenerGenrePreference.count()).toBe(0);
    });

    it("keeps a removed artist as unavailable, then finds it again by MBID", async () => {
        await seedListener("alice");
        await seedArtist({ id: "old", name: "Old Name", mbid: "stable" });
        await saveListeningPreferences("alice", pickArtists("old"));
        await prisma.artist.delete({ where: { id: "old" } });
        const removed = await savedArtist();
        expect(removed).toMatchObject({
            artistId: null,
            name: "Old Name",
            available: false,
        });
        const kept = await saveListeningPreferences("alice", {
            artists: [{ preferenceId: removed.preferenceId }],
            genres: [],
        });
        expect(kept.artists).toEqual([removed]);
        await seedArtist({ id: "new", name: "New Name", mbid: "stable" });
        expect(await savedArtist()).toMatchObject({
            artistId: "new",
            name: "New Name",
            available: true,
        });
        expect((await loadTasteHints("alice")).artistIds).toEqual(["new"]);
    });

    it("finds a removed artist by one matching name and refuses two", async () => {
        await seedListener("alice");
        await seedArtist({ id: "old", name: "Same Name" });
        await saveListeningPreferences("alice", pickArtists("old"));
        await prisma.artist.delete({ where: { id: "old" } });
        await seedArtist({ id: "one", name: "Same Name" });
        expect(await savedArtist()).toMatchObject({ artistId: "one" });
        await seedArtist({ id: "two", name: "Same Name" });
        expect(await savedArtist()).toMatchObject({ available: false });
    });

    it("follows a rename because the id is unchanged", async () => {
        await seedListener("alice");
        await seedArtist({ id: "a", name: "Before" });
        await saveListeningPreferences("alice", pickArtists("a"));
        await prisma.artist.update({
            where: { id: "a" },
            data: { displayName: "After" },
        });
        expect(await savedArtist()).toMatchObject({
            artistId: "a",
            name: "After",
        });
    });
}

suite("listener taste profile", () => {
    let admin: Client | undefined;
    beforeAll(async () => {
        if (!url || !db) throw new Error("Missing disposable database");
        admin = await createScaleDatabase(url, db);
        await applyScaleMigrations(process.env.DATABASE_URL!);
    });
    beforeEach(clearTasteLibrary);
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && db) await dropScaleDatabase(admin, db);
    });
    describe("account creation", testAccountCreation);
    describe("status and storage", testStatusTransitions);
    describe("artist lifecycle", testArtistLifecycle);
});
