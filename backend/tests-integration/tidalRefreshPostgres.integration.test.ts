import type { Client } from "pg";
import express from "express";
import request from "supertest";
import { prisma } from "../src/utils/db";
import { decrypt, encrypt } from "../src/utils/encryption";
import { isV2Envelope } from "../src/utils/encryptedColumns";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

const mockPost = jest.fn();
const mockGet = jest.fn();
jest.mock("axios", () => ({
    create: () => ({ post: mockPost, get: mockGet }),
}));
jest.mock("../src/utils/logger", () => {
    const log = {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    };
    return { logger: { ...log, child: () => log } };
});
jest.mock("../src/utils/systemSettings", () => ({
    getSystemSettings: jest.fn(),
}));

import { tidalService } from "../src/services/tidal";
import { tidalStreamingService } from "../src/services/tidalStreaming";
import { tidalBrowse, _resetTidalBrowseCache } from "../src/routes/browseTidal";

const integrationUrl = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres =
    integrationUrl && databaseName ? describe : describe.skip;

const original = {
    accessToken: "original-access",
    refreshToken: "original-refresh",
    userId: "first",
    countryCode: "US",
};
const replacement = {
    accessToken: "replacement-access",
    refreshToken: "replacement-refresh",
    userId: "second",
    countryCode: "CA",
};
const reply = {
    data: { access_token: "updated", user_id: "first", country_code: "US" },
};

function stored() {
    return prisma.systemSettings.findUniqueOrThrow({
        where: { id: "default" },
    });
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((complete) => {
        resolve = complete;
    });
    return { resolve, promise };
}

function testRefreshOrdering() {
    it("cannot replace a sign-in completed during refresh", async () => {
        mockPost.mockImplementationOnce(async () => {
            await tidalService.saveTokens(replacement);
            return reply;
        });
        const refreshed = await tidalService.refreshAccessToken();
        const row = await stored();
        expect(row.tidalUserId).toBe(replacement.userId);
        expect(row.tidalCountryCode).toBe(replacement.countryCode);
        expect(decrypt(row.tidalAccessToken ?? "")).toBe(
            replacement.accessToken,
        );
        expect(decrypt(row.tidalRefreshToken ?? "")).toBe(
            replacement.refreshToken,
        );
        expect(refreshed).toBe(false);
    });

    it("keeps the first commit when two refreshes start from one credential pair", async () => {
        const pending = deferred<typeof reply>();
        const started = deferred<void>();
        mockPost.mockImplementationOnce(() => {
            started.resolve();
            return pending.promise;
        });
        const delayed = tidalService.refreshAccessToken();
        try {
            await started.promise;
            mockPost.mockResolvedValueOnce(reply);
            expect(await tidalService.refreshAccessToken()).toBe(true);
        } finally {
            pending.resolve({ data: { ...reply.data, access_token: "stale" } });
        }
        expect(await delayed).toBe(false);
        const row = await stored();
        expect(decrypt(row.tidalAccessToken ?? "")).toBe("updated");
        expect(decrypt(row.tidalRefreshToken ?? "")).toBe(
            original.refreshToken,
        );
    });

    it("does not write an invalid sidecar reply", async () => {
        const before = await stored();
        mockPost.mockResolvedValueOnce({
            data: { ...reply.data, access_token: "" },
        });
        expect(await tidalService.refreshAccessToken()).toBe(false);
        expect(await stored()).toEqual(before);
    });

    it("rejects a refresh that changes the provider account", async () => {
        const before = await stored();
        mockPost.mockResolvedValueOnce({
            data: { ...reply.data, user_id: "second" },
        });
        expect(await tidalService.refreshAccessToken()).toBe(false);
        expect(await stored()).toEqual(before);
    });
}

const expired = { response: { status: 401 } };
const catalog = { tracks: [], albums: [], artists: [] };

function testRefreshContention() {
    it("preserves the upgrade of a legacy refresh credential on a successful refresh", async () => {
        await prisma.systemSettings.update({
            where: { id: "default" },
            data: { tidalRefreshToken: original.refreshToken },
        });
        mockPost.mockResolvedValueOnce(reply);
        expect(await tidalService.refreshAccessToken()).toBe(true);
        const row = await stored();
        expect(isV2Envelope(row.tidalRefreshToken)).toBe(true);
        expect(decrypt(row.tidalRefreshToken ?? "")).toBe(
            original.refreshToken,
        );
    });

    it("does not revert a country edit made while a refresh runs", async () => {
        mockPost.mockImplementationOnce(async () => {
            await prisma.systemSettings.update({
                where: { id: "default" },
                data: { tidalCountryCode: "CA" },
            });
            return reply;
        });
        expect(await tidalService.refreshAccessToken()).toBe(false);
        expect((await stored()).tidalCountryCode).toBe("CA");
    });

    it("reuses a successful refresh committed before the first search reports a 401", async () => {
        mockPost.mockImplementationOnce(async () => {
            mockPost.mockResolvedValueOnce(reply);
            expect(await tidalService.refreshAccessToken()).toBe(true);
            mockPost.mockResolvedValueOnce({ data: catalog });
            throw expired;
        });
        await expect(tidalService.search("album")).resolves.toEqual(catalog);
        expect(mockPost.mock.calls.map(([path]) => path)).toEqual([
            "/search",
            "/auth/refresh",
            "/search",
        ]);
    });

    it("rejects replay after a new login with the same account", async () => {
        mockPost.mockImplementationOnce(async () => {
            await tidalService.saveTokens({
                ...original,
                accessToken: "signed-in-again",
            });
            mockPost.mockResolvedValueOnce({ data: catalog });
            throw expired;
        });
        await expect(tidalService.search("album")).rejects.toBe(expired);
        expect(mockPost).toHaveBeenCalledTimes(1);
    });
}

function testConcurrentSearches() {
    it("can retry with its own freshly encrypted legacy credential", async () => {
        await prisma.systemSettings.update({
            where: { id: "default" },
            data: { tidalRefreshToken: original.refreshToken },
        });
        mockPost
            .mockRejectedValueOnce(expired)
            .mockResolvedValueOnce(reply)
            .mockResolvedValueOnce({ data: catalog });
        await expect(tidalService.search("album")).resolves.toEqual(catalog);
        expect(mockPost).toHaveBeenCalledTimes(3);
        const row = await stored();
        expect(isV2Envelope(row.tidalRefreshToken)).toBe(true);
        expect(decrypt(row.tidalRefreshToken ?? "")).toBe(
            original.refreshToken,
        );
    });

    it("lets both searches use the winning refresh without committing the stale one", async () => {
        const waiting = deferred<typeof reply>();
        const started = deferred<void>();
        mockPost.mockRejectedValueOnce(expired).mockImplementationOnce(() => {
            started.resolve();
            return waiting.promise;
        });
        const first = tidalService.search("first");
        try {
            await started.promise;
            mockPost
                .mockRejectedValueOnce(expired)
                .mockResolvedValueOnce(reply)
                .mockResolvedValueOnce({ data: catalog })
                .mockResolvedValueOnce({ data: catalog });
            await expect(tidalService.search("second")).resolves.toEqual(
                catalog,
            );
        } finally {
            waiting.resolve({ data: { ...reply.data, access_token: "stale" } });
        }
        await expect(first).resolves.toEqual(catalog);
        expect(mockPost).toHaveBeenCalledTimes(6);
        expect(mockPost).toHaveBeenLastCalledWith(
            "/search",
            { query: "first" },
            {
                headers: expect.objectContaining({
                    Authorization: "Bearer updated",
                }),
            },
        );
        const row = await stored();
        expect(decrypt(row.tidalAccessToken ?? "")).toBe("updated");
    });
}

const userId = "listener";
const savedSession = JSON.stringify({
    access_token: "original",
    refresh_token: "saved",
    tidal_user_id: "42",
    country_code: "US",
    username: "listener",
});
const restored = {
    data: {
        success: true,
        refreshed: true,
        access_token: "renewed",
        user_id: "42",
        country_code: "CA",
    },
};

async function setSession(tidalOAuthJson: string | null) {
    await prisma.userSettings.upsert({
        where: { userId },
        create: { userId, tidalOAuthJson },
        update: { tidalOAuthJson },
    });
}

async function getSession() {
    const row = await prisma.userSettings.findUniqueOrThrow({
        where: { userId },
        select: { tidalOAuthJson: true },
    });
    return row.tidalOAuthJson;
}

function testListenerWrites() {
    it.each(["clear", "replacement", "identical sign-in"])(
        "a late listener refresh cannot undo the %s",
        async (change) => {
            const before = encrypt(savedSession);
            await setSession(before);
            const next =
                change === "clear"
                    ? null
                    : encrypt(
                          change === "replacement"
                              ? savedSession.replace("42", "77")
                              : savedSession,
                      );
            mockPost.mockImplementationOnce(async () => {
                await setSession(next);
                return restored;
            });
            const result = await tidalStreamingService.restoreOAuth(
                userId,
                before,
            );
            expect(mockPost).toHaveBeenCalledTimes(1);
            expect(result).toBe(false);
            expect(await getSession()).toBe(next);
        },
    );

    it("only one renewal can update the same listener credentials", async () => {
        const before = encrypt(savedSession);
        await setSession(before);
        mockPost.mockResolvedValue(restored);
        const renew = () => tidalStreamingService.restoreOAuth(userId, before);
        expect((await Promise.all([renew(), renew()])).sort()).toEqual([
            false,
            true,
        ]);
        expect(JSON.parse(decrypt((await getSession()) ?? ""))).toMatchObject({
            access_token: "renewed",
            username: "listener",
            country_code: "CA",
        });
    });
}

function testLegacyListenerCredentials() {
    it.each([null, "replacement"])(
        "discards a superseded credential before restore %#",
        async (next) => {
            const observed = JSON.stringify({
                access_token: "original",
                refresh_token: "saved",
                user_id: "hint",
            });
            await setSession(next ? encrypt(savedSession) : null);
            mockPost.mockResolvedValueOnce({
                data: { success: true, user_id: "42" },
            });
            expect(
                await tidalStreamingService.restoreOAuth(userId, observed),
            ).toBe(false);
            expect(mockPost).not.toHaveBeenCalled();
        },
    );
    it("cannot recreate a disconnected session on a delayed legacy upgrade", async () => {
        await setSession(savedSession);
        mockPost.mockImplementationOnce(async () => {
            await setSession(null);
            return restored;
        });
        const result = await tidalStreamingService.restoreOAuth(
            userId,
            savedSession,
        );
        expect(await getSession()).toBeNull();
        expect(result).toBe(false);
    });

    it("rewrites accepted legacy JSON with authenticated encryption", async () => {
        await setSession(savedSession);
        mockPost.mockResolvedValueOnce(restored);
        expect(
            await tidalStreamingService.restoreOAuth(userId, savedSession),
        ).toBe(true);
        expect(isV2Envelope(await getSession())).toBe(true);
    });

    it("respects the fail-closed setting for plaintext rows", async () => {
        const previous = process.env.SETTINGS_DECRYPT_FAIL_CLOSED;
        process.env.SETTINGS_DECRYPT_FAIL_CLOSED = "true";
        try {
            await setSession(savedSession);
            mockPost.mockResolvedValueOnce(restored);
            expect(
                await tidalStreamingService.restoreOAuth(userId, savedSession),
            ).toBe(false);
            expect(mockPost).not.toHaveBeenCalled();
            expect(await getSession()).toBe(savedSession);
        } finally {
            if (previous === undefined)
                delete process.env.SETTINGS_DECRYPT_FAIL_CLOSED;
            else process.env.SETTINGS_DECRYPT_FAIL_CLOSED = previous;
        }
    });
}

const bindingHeader = "x-soundspan-tidal-binding";
const expectedBinding = "account.WyJsaXN0ZW5lciIsIjQyIl0";

function personalHome() {
    const app = express();
    app.use((req, _res, next) => {
        req.user = { id: userId, username: userId, role: "user" };
        next();
    });
    app.get("/home", tidalBrowse("home"));
    return () => request(app).get("/home");
}

function homeResponse(binding: string, title: string) {
    return {
        headers: { [bindingHeader]: binding },
        data: { shelves: [{ title, contents: [] }] },
    };
}

function testPersonalBrowse() {
    beforeEach(async () => {
        _resetTidalBrowseCache();
        await setSession(encrypt(savedSession));
        jest.spyOn(tidalStreamingService, "isEnabled").mockResolvedValue(true);
        jest.spyOn(tidalStreamingService, "isAvailable").mockResolvedValue(
            true,
        );
    });
    afterEach(() => jest.restoreAllMocks());
    describe("sidecar rejection", testRejectedBrowse);
    describe("cached reads", testCachedBrowse);
    describe("late replies", testLateBrowse);
}

function testRejectedBrowse() {
    it.each([
        [401, 403],
        [409, 409],
        [502, 500],
    ])(
        "handles a sidecar rejection with status %i",
        async (upstream, expected) => {
            const home = personalHome();
            mockGet
                .mockRejectedValueOnce({
                    response: {
                        status: upstream,
                        data: { detail: "private-marker" },
                    },
                })
                .mockResolvedValueOnce(
                    homeResponse(expectedBinding, "current"),
                );
            const rejected = await home();
            expect(rejected.status).toBe(expected);
            expect(rejected.text).not.toContain("private-marker");
            expect((await home()).status).toBe(200);
            expect(mockGet).toHaveBeenCalledTimes(2);
        },
    );
}

function testCachedBrowse() {
    it("requires the sidecar account to match the saved credential", async () => {
        const home = personalHome();
        mockGet
            .mockResolvedValueOnce(homeResponse("a".repeat(64), "previous"))
            .mockResolvedValueOnce(homeResponse(expectedBinding, "current"));
        const wrong = await home();
        expect(wrong.status).toBe(409);
        expect(wrong.body).toEqual({ error: "TIDAL session changed" });
        const current = await home();
        expect(current.status).toBe(200);
        expect(current.body).toEqual({
            shelves: [{ title: "current", contents: [] }],
            source: "tidal",
        });
        expect(current.headers[bindingHeader]).toBeUndefined();
        expect(current.text).not.toContain(expectedBinding);
        const hit = await home();
        expect(hit.body).toEqual(current.body);
        expect(mockGet).toHaveBeenCalledTimes(2);
        await setSession(encrypt(savedSession.replace("42", "77")));
        mockGet.mockResolvedValueOnce(homeResponse(expectedBinding, "current"));
        expect((await home()).status).toBe(409);
        await setSession(null);
        expect((await home()).status).toBe(403);
        expect(mockGet).toHaveBeenCalledTimes(3);
    });
}

function testLateBrowse() {
    it.each(["clear", "sign-in", "refresh"])(
        "rejects a result after an overlapping %s",
        async (change) => {
            const home = personalHome();
            mockGet.mockImplementationOnce(async () => {
                if (change === "refresh") {
                    const encrypted = await getSession();
                    if (!encrypted)
                        throw new Error("Expected an active session");
                    mockPost.mockResolvedValueOnce(restored);
                    expect(
                        await tidalStreamingService.restoreOAuth(
                            userId,
                            encrypted,
                        ),
                    ).toBe(true);
                } else {
                    await setSession(
                        change === "clear"
                            ? null
                            : encrypt(savedSession.replace("42", "77")),
                    );
                }
                return homeResponse(expectedBinding, "old");
            });
            expect((await home()).status).toBe(change === "clear" ? 403 : 409);
            await setSession(encrypt(savedSession));
            mockGet.mockResolvedValueOnce(
                homeResponse(expectedBinding, "signed-in"),
            );
            const retry = await home();
            expect(retry.status).toBe(200);
            expect(retry.body.shelves[0].title).toBe("signed-in");
            expect(mockGet).toHaveBeenCalledTimes(2);
        },
    );
}

function testSharedAccount() {
    async function shared() {
        const account = await tidalService.getSharedAccount();
        if (!account) throw new Error("Expected a shared account");
        return account;
    }
    const renewed = {
        access_token: "renewed",
        user_id: original.userId,
        country_code: "US",
    };

    it("stays off until an admin turns it on", async () => {
        expect((await stored()).tidalStreamingUseInstanceAccount).toBe(false);
    });

    it("completes an older row with one refresh before sharing it", async () => {
        await prisma.systemSettings.update({
            where: { id: "default" },
            data: {
                tidalRefreshToken: original.refreshToken,
                tidalUserId: null,
            },
        });
        mockPost.mockResolvedValueOnce(reply);
        const account = await shared();
        expect(account.userId).toBe(original.userId);
        expect(isV2Envelope(account.source.tidalRefreshToken)).toBe(true);
        expect(mockPost).toHaveBeenCalledTimes(1);
    });

    it("saves a renewed token and keeps the sign-in envelope", async () => {
        const account = await shared();
        await tidalService.saveSharedRefresh(account, renewed);
        const row = await stored();
        expect(decrypt(row.tidalAccessToken ?? "")).toBe("renewed");
        expect(row.tidalRefreshToken).toBe(account.source.tidalRefreshToken);
    });

    it.each([
        ["a download", () => tidalService.refreshAccessToken(), "updated"],
        [
            "an admin sign-in",
            () => tidalService.saveTokens(replacement),
            replacement.accessToken,
        ],
    ])(
        "does not overwrite a token that %s saved first",
        async (_writer, save, token) => {
            const account = await shared();
            mockPost.mockResolvedValueOnce(reply);
            await save();
            await tidalService.saveSharedRefresh(account, renewed);
            expect(decrypt((await stored()).tidalAccessToken ?? "")).toBe(
                token,
            );
        },
    );
}

describeWithPostgres("TIDAL refresh", () => {
    let admin: Client | undefined;
    beforeAll(async () => {
        const url = process.env.DATABASE_URL;
        if (!integrationUrl || !databaseName || !url) {
            throw new Error("PostgreSQL integration environment is missing");
        }
        admin = await createScaleDatabase(integrationUrl, databaseName);
        await applyScaleMigrations(url);
        await prisma.user.create({ data: { id: userId, username: userId } });
        await prisma.systemSettings.upsert({
            where: { id: "default" },
            create: { id: "default" },
            update: {},
        });
    });
    beforeEach(async () => {
        mockPost.mockReset();
        mockGet.mockReset();
        await tidalService.saveTokens(original);
    });
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && databaseName) await dropScaleDatabase(admin, databaseName);
    });
    describe("credential changes", testRefreshOrdering);
    describe("refresh contention", testRefreshContention);
    describe("concurrent searches", testConcurrentSearches);
    describe("listener credential writes", testListenerWrites);
    describe("legacy listener credentials", testLegacyListenerCredentials);
    describe("personal browse results", testPersonalBrowse);
    describe("shared account", testSharedAccount);
});
