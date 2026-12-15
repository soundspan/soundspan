import type { Client } from "pg";
import { prisma } from "../src/utils/db";
import { decrypt } from "../src/utils/encryption";
import { isV2Envelope } from "../src/utils/encryptedColumns";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

const mockPost = jest.fn();
jest.mock("axios", () => ({ create: () => ({ post: mockPost }) }));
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

describeWithPostgres("TIDAL admin refresh", () => {
    let admin: Client | undefined;
    beforeAll(async () => {
        const url = process.env.DATABASE_URL;
        if (!integrationUrl || !databaseName || !url) {
            throw new Error("PostgreSQL integration environment is missing");
        }
        admin = await createScaleDatabase(integrationUrl, databaseName);
        await applyScaleMigrations(url);
        await prisma.systemSettings.upsert({
            where: { id: "default" },
            create: { id: "default" },
            update: {},
        });
    });
    beforeEach(async () => {
        mockPost.mockReset();
        await tidalService.saveTokens(original);
    });
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && databaseName) await dropScaleDatabase(admin, databaseName);
    });
    describe("credential changes", testRefreshOrdering);
    describe("refresh contention", testRefreshContention);
    describe("concurrent searches", testConcurrentSearches);
});
