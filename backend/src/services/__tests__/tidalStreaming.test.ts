const mockClient = {
    get: jest.fn(),
    post: jest.fn(),
};

const mockAxiosCreate = jest.fn(() => mockClient);
const mockAxiosGet = jest.fn();
const mockAxiosPost = jest.fn();

const mockPrisma = {
    systemSettings: {
        findUnique: jest.fn(),
    },
    userSettings: {
        findUnique: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
    },
};

const mockEncrypt = jest.fn((value: string) => `enc:${value}`);
const mockDecrypt = jest.fn((value: string) => value.replace(/^enc:/, ""));

const mockLogger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
};

const mockHttpAgent = jest
    .fn()
    .mockImplementation(() => ({ kind: "http-agent" }));
const mockHttpsAgent = jest
    .fn()
    .mockImplementation(() => ({ kind: "https-agent" }));

const ORIGINAL_ENV = { ...process.env };

// tidalStreaming.ts now reads config.internalApiSecret; mock config so the real
// module (which process.exit(1)s on missing env) never loads under jest.
const mockConfig: {
    internalApiSecret?: string;
    tidal?: { sidecarUrl: string };
    nodeEnv?: string;
} = {
    tidal: { sidecarUrl: "http://127.0.0.1:8585" },
    nodeEnv: "test",
};

jest.mock("../../config", () => ({ config: mockConfig }));

jest.mock("axios", () => ({
    __esModule: true,
    default: {
        create: mockAxiosCreate,
        get: mockAxiosGet,
        post: mockAxiosPost,
    },
    create: mockAxiosCreate,
    get: mockAxiosGet,
    post: mockAxiosPost,
}));

jest.mock("node:http", () => ({
    __esModule: true,
    default: {
        Agent: mockHttpAgent,
    },
}));

jest.mock("node:https", () => ({
    __esModule: true,
    default: {
        Agent: mockHttpsAgent,
    },
}));

jest.mock("../../utils/db", () => ({
    prisma: mockPrisma,
}));

jest.mock("../../utils/encryption", () => ({
    encrypt: mockEncrypt,
    decrypt: mockDecrypt,
}));

jest.mock("../../utils/logger", () => ({
    logger: { ...mockLogger, child: () => mockLogger },
}));

import { tidalStreamingService } from "../tidalStreaming";
import { BrowseCacheBusy } from "../browseResultCache";
import crypto from "node:crypto";
import { PassThrough } from "node:stream";

type MatchTrackInput = {
    artist: string;
    title: string;
    albumTitle?: string;
    duration?: number;
    isrc?: string;
};

type MatchCandidateInput = {
    title: string;
    artist: string;
    duration?: number;
    isrc?: string;
    album?: { title: string };
};

type RankedCandidate = {
    id: string;
    __score: number;
};

type TidalStreamingPrivate = {
    loadAvailability: { clear(): void };
    loadEnabled: { clear(): void };
    qualityCache: Map<string, { quality: string; expiresAt: number }>;
    isAvailable(): Promise<boolean>;
    isEnabled(): Promise<boolean>;
    getUserPreferredQuality(userId: string): Promise<string>;
    clearUserQualityCache(userId: string): void;
    textSimilarity(expected: string, candidate: string): number;
    durationSimilarity(expected?: number, candidate?: number): number | null;
    scoreCandidate(
        track: MatchTrackInput,
        candidate: MatchCandidateInput,
    ): number;
    selectBestCandidate(
        track: Pick<MatchTrackInput, "artist" | "title">,
        candidates: RankedCandidate[],
    ): RankedCandidate | null;
};

const privateService =
    tidalStreamingService as unknown as TidalStreamingPrivate;

function resetServiceState(service: TidalStreamingPrivate): void {
    service.loadAvailability.clear();
    service.loadEnabled.clear();
    service.qualityCache?.clear?.();
}

function loadIsolatedService(
    envOverrides: Record<string, string | undefined> = {},
) {
    const nextEnv: NodeJS.ProcessEnv = {
        ...ORIGINAL_ENV,
        ...envOverrides,
    };

    for (const [key, value] of Object.entries(envOverrides)) {
        if (value === undefined) {
            delete nextEnv[key];
        }
    }

    process.env = nextEnv;

    let isolatedService: TidalStreamingPrivate | undefined;
    jest.isolateModules(() => {
        isolatedService = require("../tidalStreaming")
            .tidalStreamingService as TidalStreamingPrivate;
    });

    process.env = { ...ORIGINAL_ENV };
    return isolatedService as TidalStreamingPrivate;
}

const accountRow = JSON.stringify({
    access_token: "fixture",
    refresh_token: "sample",
    tidal_user_id: "42",
});
const verifiedHeader = "x-soundspan-tidal-binding";
const listenerBinding = "account.WyJsaXN0ZW5lciIsIjQyIl0";
const userBinding = "account.WyJ1c2VyLTEiLCI0MiJd";

const browseData = { shelves: [{ title: "fixture", contents: [] }] };

async function requestedListener() {
    const context = await tidalStreamingService.getBrowseContext("listener");
    if (!context) throw new Error("Expected an active browse connection");
    return { userId: "listener", scope: context.scope };
}

function browseBindingTests() {
    const data = browseData;
    const settings = mockPrisma.userSettings.findUnique;
    it.each([
        undefined,
        "b".repeat(64),
        userBinding,
        ["invalid"],
        "account.",
        "account.WyJsaXN0ZW5lciIsIjQyIl0,duplicate",
    ])(
        "discards replies without a matching listener and account %#",
        async (header) => {
            settings.mockResolvedValue({
                userId: "listener",
                tidalOAuthJson: accountRow,
            });
            mockClient.get.mockResolvedValueOnce({
                data,
                headers: { [verifiedHeader]: header },
            });
            await expect(
                tidalStreamingService.getHomeShelves("listener", "HIGH"),
            ).rejects.toMatchObject({ status: 409 });
        },
    );
    it("rejects the previous provider after the same listener reconnects", async () => {
        const newRow = JSON.stringify({
            ...JSON.parse(accountRow),
            tidal_user_id: "43",
        });
        settings.mockResolvedValue({
            userId: "listener",
            tidalOAuthJson: newRow,
        });
        const listener = await requestedListener();
        mockClient.get.mockResolvedValueOnce({
            data,
            headers: { [verifiedHeader]: listenerBinding },
        });
        await expect(
            tidalStreamingService.getHomeShelves(listener, "HIGH"),
        ).rejects.toMatchObject({ status: 409 });
        expect(settings).toHaveBeenCalledTimes(4);
    });
    it.each([
        null,
        { userId: "listener", tidalOAuthJson: "invalid" },
        { userId: "listener", tidalOAuthJson: "" },
    ])("rejects absent or invalid current credentials %#", async (row) => {
        settings.mockResolvedValueOnce(row);
        mockClient.get.mockResolvedValueOnce({
            data,
            headers: { [verifiedHeader]: listenerBinding },
        });
        await expect(
            tidalStreamingService.getHomeShelves("listener", "HIGH"),
        ).rejects.toMatchObject({ status: 403 });
    });
}

function browseRefreshTests() {
    const data = browseData;
    const settings = mockPrisma.userSettings.findUnique;
    it("matches a literal UTF-8 account pair without admitting it to the cache key", async () => {
        const userId = "lístener";
        settings.mockResolvedValue({ userId, tidalOAuthJson: accountRow });
        const binding = "account.WyJsw61zdGVuZXIiLCI0MiJd";
        mockClient.get.mockResolvedValueOnce({
            data,
            headers: { [verifiedHeader]: binding },
        });
        const context = await tidalStreamingService.getBrowseContext(userId);
        if (!context) throw new Error("Expected a connection");
        expect(context.scope).toMatch(/^[a-f0-9]{64}$/);
        expect(JSON.stringify(context)).not.toContain(binding);
        const result = await tidalStreamingService.getHomeShelves(
            { userId, scope: context.scope },
            "HIGH",
        );
        expect(result).toEqual(data.shelves);
        expect(JSON.stringify(mockLogger.debug.mock.calls)).not.toContain(
            binding,
        );
    });
    it("signals a retryable conflict when a refresh supersedes an in-flight snapshot", async () => {
        settings
            .mockResolvedValueOnce({
                userId: "listener",
                tidalOAuthJson: accountRow,
            })
            .mockResolvedValueOnce({
                userId: "listener",
                tidalOAuthJson: accountRow,
            })
            .mockResolvedValue({
                userId: "listener",
                tidalOAuthJson: "enc:" + accountRow,
            });
        const listener = await requestedListener();
        mockClient.get.mockResolvedValueOnce({
            data,
            headers: { [verifiedHeader]: listenerBinding },
        });
        await expect(
            tidalStreamingService.getHomeShelves(listener, "HIGH"),
        ).rejects.toMatchObject({ status: 409 });
        expect(settings).toHaveBeenCalledTimes(4);
    });
}

const legacyRow = JSON.stringify({
    access_token: "example",
    refresh_token: "test",
    user_id: "hint",
});

function legacySnapshotTests() {
    const settings = mockPrisma.userSettings.findUnique;
    it.each([
        [null, 403],
        [accountRow, 409],
    ] as const)(
        "retires a pending legacy lookup on a session change %#",
        async (replacement, status) => {
            settings
                .mockResolvedValueOnce({
                    userId: "listener",
                    tidalOAuthJson: legacyRow,
                })
                .mockResolvedValue({
                    userId: "listener",
                    tidalOAuthJson: replacement,
                });
            await expect(
                tidalStreamingService.getBrowseContext("listener"),
            ).rejects.toMatchObject({ status });
        },
    );
    it.each([legacyRow, accountRow])(
        "checks the saved credential just before posting a restore %#",
        async (observed) => {
            settings.mockResolvedValue({
                userId: "listener",
                tidalOAuthJson: null,
            });
            mockClient.post.mockResolvedValue({
                data: { success: true, user_id: "42" },
            });
            expect(
                await tidalStreamingService.restoreOAuth("listener", observed),
            ).toBe(false);
            expect(mockClient.post).not.toHaveBeenCalled();
        },
    );
    it("binds the same encrypted legacy envelope to each listener separately", async () => {
        const envelope = [
            "v2",
            "a".repeat(32),
            "b".repeat(24),
            "c".repeat(32),
            "deadbeef",
        ].join(":");
        settings.mockImplementation(async ({ where }) => ({
            userId: where.userId,
            tidalOAuthJson: envelope,
        }));
        mockClient.post.mockResolvedValue({
            data: { success: true, user_id: "42" },
        });
        for (const id of ["first", "second"]) {
            mockDecrypt.mockReturnValueOnce(legacyRow);
            expect(await tidalStreamingService.restoreOAuth(id, envelope)).toBe(
                true,
            );
        }
        const revisions = mockClient.post.mock.calls.map(
            ([, body]) => body.legacy_revision,
        );
        expect(revisions).toEqual(
            Array(2).fill(expect.stringMatching(/^[a-f0-9]{64}$/)),
        );
        expect(new Set(revisions).size).toBe(2);
    });
}

function legacyCapacityTests() {
    it("bounds outstanding derivations and releases capacity", async () => {
        mockPrisma.userSettings.findUnique.mockResolvedValue({
            userId: "listener",
            tidalOAuthJson: legacyRow,
        });
        let release!: () => void;
        const barrier = new Promise<void>((resolve) => {
            release = resolve;
        });
        const work = jest
            .spyOn(crypto, "scrypt")
            .mockImplementation((_password, _salt, _length, _options, done) => {
                void barrier.then(() => done(null, Buffer.alloc(32, 1)));
            });
        const lookup = () => tidalStreamingService.getBrowseContext("listener");
        const results = Promise.allSettled(Array.from({ length: 9 }, lookup));
        try {
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(work).toHaveBeenCalledTimes(2);
        } finally {
            release();
            await results;
        }
        const settled = await results;
        expect(
            settled.filter((result) => result.status === "fulfilled"),
        ).toHaveLength(8);
        expect(settled[8]).toMatchObject({
            status: "rejected",
            reason: expect.any(BrowseCacheBusy),
        });
        expect(work).toHaveBeenCalledTimes(8);
        await expect(lookup()).resolves.toMatchObject({ quality: "HIGH" });
    });
}

function legacyBindingTests() {
    const data = browseData;
    const settings = mockPrisma.userSettings.findUnique;
    it("binds legacy credentials to the exact restore, ignoring the old id hint", async () => {
        const row = JSON.stringify({
            user_id: "42",
            access_token: "test",
            refresh_token: "example",
        });
        mockClient.post.mockResolvedValueOnce({
            data: { success: true, user_id: "43" },
        });
        settings.mockResolvedValue({ userId: "listener", tidalOAuthJson: row });
        await expect(
            tidalStreamingService.restoreOAuth("listener", row),
        ).resolves.toBe(true);
        const revision = mockClient.post.mock.calls[0][1].legacy_revision;
        expect(revision).toMatch(/^[0-9a-f]{64}$/);
        mockClient.get
            .mockResolvedValueOnce({
                data,
                headers: { [verifiedHeader]: listenerBinding },
            })
            .mockResolvedValue({
                data,
                headers: { [verifiedHeader]: revision },
            });
        await expect(
            tidalStreamingService.getHomeShelves("listener", "HIGH"),
        ).rejects.toMatchObject({ status: 409 });
        await expect(
            tidalStreamingService.getHomeShelves("listener", "HIGH"),
        ).resolves.toEqual(data.shelves);
        settings.mockResolvedValue({
            userId: "listener",
            tidalOAuthJson: "enc:" + row,
        });
        await expect(
            tidalStreamingService.getHomeShelves("listener", "HIGH"),
        ).rejects.toMatchObject({ status: 409 });
    });
}

describe("tidal streaming service", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockClient.get.mockReset();
        mockClient.post.mockReset();
        mockPrisma.systemSettings.findUnique.mockReset();
        mockPrisma.userSettings.findUnique.mockReset();
        mockPrisma.userSettings.update.mockReset();
        mockPrisma.userSettings.updateMany
            .mockReset()
            .mockResolvedValue({ count: 1 });
        mockConfig.internalApiSecret = undefined;
        mockConfig.tidal = { sidecarUrl: "http://127.0.0.1:8585" };
        mockConfig.nodeEnv = "test";
        resetServiceState(privateService);
        process.env = { ...ORIGINAL_ENV };
    });

    afterEach(() => {
        jest.restoreAllMocks();
        process.env = { ...ORIGINAL_ENV };
    });

    afterAll(() => {
        process.env = { ...ORIGINAL_ENV };
    });

    describe("availability and enablement", () => {
        it("creates the client with the configured sidecar URL and mocked agents", () => {
            mockConfig.tidal = { sidecarUrl: "http://sidecar.test:9000" };
            const isolatedService = loadIsolatedService();

            expect(isolatedService).toBeDefined();
            expect(mockHttpAgent).toHaveBeenCalledWith({
                keepAlive: true,
                maxSockets: 64,
                maxFreeSockets: 16,
            });
            expect(mockHttpsAgent).toHaveBeenCalledWith({
                keepAlive: true,
                maxSockets: 64,
                maxFreeSockets: 16,
            });
            expect(mockAxiosCreate).toHaveBeenCalledWith(
                expect.objectContaining({
                    maxRedirects: 0,
                    baseURL: "http://sidecar.test:9000",
                    timeout: 30000,
                    headers: { "Content-Type": "application/json" },
                }),
            );
        });

        it("attaches the x-internal-secret header when configured (F31)", () => {
            mockConfig.internalApiSecret = "sek-123";
            loadIsolatedService({
                NODE_ENV: "test",
                TIDAL_SIDECAR_URL: "http://sidecar.test:9000",
            });

            expect(mockAxiosCreate).toHaveBeenCalledWith(
                expect.objectContaining({
                    headers: expect.objectContaining({
                        "Content-Type": "application/json",
                        "x-internal-secret": "sek-123",
                    }),
                }),
            );
        });

        it("caches sidecar availability responses", async () => {
            mockClient.get.mockResolvedValueOnce({ data: { status: "ok" } });

            await expect(tidalStreamingService.isAvailable()).resolves.toBe(
                true,
            );
            await expect(tidalStreamingService.isAvailable()).resolves.toBe(
                true,
            );

            expect(mockClient.get).toHaveBeenCalledTimes(1);
            expect(mockClient.get).toHaveBeenCalledWith("/health", {
                timeout: 5000,
            });
        });

        it("reads system settings for enabled state and falls back safely", async () => {
            mockPrisma.systemSettings.findUnique.mockResolvedValueOnce({
                id: "default",
                tidalEnabled: true,
            });

            await expect(tidalStreamingService.isEnabled()).resolves.toBe(true);
            await expect(tidalStreamingService.isEnabled()).resolves.toBe(true);
            expect(mockPrisma.systemSettings.findUnique).toHaveBeenCalledTimes(
                1,
            );
            expect(mockPrisma.systemSettings.findUnique).toHaveBeenCalledWith({
                where: { id: "default" },
                select: { tidalEnabled: true },
            });

            privateService.loadEnabled.clear();
            mockPrisma.systemSettings.findUnique.mockRejectedValueOnce(
                new Error("db unavailable"),
            );

            await expect(tidalStreamingService.isEnabled()).resolves.toBe(
                false,
            );
        });
    });

    describe("per-user auth", () => {
        it("uses the validated v2 envelope revision without retaining a credential", async () => {
            const salt = "a".repeat(32),
                iv = "b".repeat(24);
            const observed = ["v2", salt, iv, "c".repeat(32), "deadbeef"].join(
                ":",
            );
            mockPrisma.userSettings.findUnique.mockResolvedValueOnce({
                userId: "listener",
                tidalOAuthJson: observed,
            });
            mockDecrypt.mockReturnValueOnce(accountRow);
            const current =
                await tidalStreamingService.getBrowseContext("listener");
            expect(current?.scope).toMatch(/^[a-f0-9]{64}$/);
            expect(current?.scope).not.toContain("deadbeef");
            expect(current?.scope).not.toContain("listener");
            expect(mockDecrypt).toHaveBeenCalledTimes(1);
            expect(mockPrisma.userSettings.findUnique).toHaveBeenCalledTimes(1);
            for (const replacement of [
                observed.replace(salt, "d".repeat(32)),
                observed.replace(iv, "d".repeat(24)),
            ]) {
                mockPrisma.userSettings.findUnique.mockResolvedValueOnce({
                    userId: "listener",
                    tidalOAuthJson: replacement,
                });
                mockDecrypt.mockReturnValueOnce(accountRow);
                const next =
                    await tidalStreamingService.getBrowseContext("listener");
                expect(next?.scope).toMatch(/^[a-f0-9]{64}$/);
                expect(next?.scope).not.toBe(current?.scope);
            }
        });
        it("never accepts a modified v2 envelope as a cache hit", async () => {
            const observed = [
                "v2",
                "a".repeat(32),
                "b".repeat(24),
                "c".repeat(32),
                "deadbeef",
            ].join(":");
            mockPrisma.userSettings.findUnique.mockResolvedValueOnce({
                userId: "listener",
                tidalOAuthJson: observed,
            });
            mockDecrypt.mockImplementationOnce(() => {
                throw new Error("private-marker");
            });
            expect(
                await tidalStreamingService.getBrowseContext("listener"),
            ).toBeNull();
            expect(JSON.stringify(mockLogger.warn.mock.calls)).not.toContain(
                "private-marker",
            );
        });
        it("ignores credentials returned for the wrong listener", async () => {
            mockPrisma.userSettings.findUnique.mockResolvedValueOnce({
                userId: "wrong",
                tidalOAuthJson: accountRow,
            });
            expect(
                await tidalStreamingService.getBrowseContext("listener"),
            ).toBeNull();
        });
        it("scopes browse results to the current account without exposing saved credentials", async () => {
            const settings = mockPrisma.userSettings.findUnique;
            const initial = {
                userId: "listener-a",
                tidalOAuthJson: accountRow,
                tidalStreamingQuality: "LOSSLESS",
            };
            settings.mockResolvedValue(initial);
            const first =
                await tidalStreamingService.getBrowseContext("listener-a");
            expect(settings).toHaveBeenCalledTimes(2);
            expect(settings).toHaveBeenCalledWith({
                where: { userId: "listener-a" },
                select: {
                    userId: true,
                    tidalOAuthJson: true,
                    tidalStreamingQuality: true,
                },
            });
            expect(first).toEqual({
                listener: "listener-a",
                scope: expect.any(String),
                quality: "LOSSLESS",
            });
            expect(JSON.stringify(first)).not.toMatch(/fixture|sample/);
            expect(
                await tidalStreamingService.getBrowseContext("listener-a"),
            ).toEqual(first);
            settings.mockResolvedValue({
                ...initial,
                userId: "listener-b",
            });
            expect(
                await tidalStreamingService.getBrowseContext("listener-b"),
            ).not.toEqual(first);
            settings.mockResolvedValue({
                ...initial,
                tidalOAuthJson: "enc:" + accountRow,
            });
            expect(
                await tidalStreamingService.getBrowseContext("listener-a"),
            ).not.toEqual(first);
            settings.mockResolvedValue({
                userId: "listener-a",
                tidalOAuthJson: accountRow,
            });
            expect(
                await tidalStreamingService.getBrowseContext("listener-a"),
            ).toMatchObject({ quality: "HIGH" });
            expect(mockDecrypt).toHaveBeenCalledTimes(5);
        });
        it.each([null, "", " ", 42])(
            "denies missing or invalid browse credentials",
            async (tidalOAuthJson) => {
                mockPrisma.userSettings.findUnique.mockResolvedValue({
                    userId: "listener",
                    tidalOAuthJson,
                });
                expect(
                    await tidalStreamingService.getBrowseContext("listener"),
                ).toBeNull();
            },
        );
        it("denies browsing without a settings row", async () => {
            mockPrisma.userSettings.findUnique.mockResolvedValueOnce(null);
            expect(
                await tidalStreamingService.getBrowseContext("listener"),
            ).toBeNull();
        });
        it.each([
            ["MAX", "HI_RES_LOSSLESS"],
            ["  low ", "LOW"],
            [42, "HIGH"],
            ["bad", "HIGH"],
        ])(
            "uses the same quality as the sidecar for %s",
            async (tidalStreamingQuality, quality) => {
                mockPrisma.userSettings.findUnique.mockResolvedValue({
                    tidalStreamingQuality,
                    userId: "listener",
                    tidalOAuthJson: accountRow,
                });
                expect(
                    await tidalStreamingService.getBrowseContext("listener"),
                ).toMatchObject({ quality });
            },
        );
        it("denies browsing when reading credentials fails", async () => {
            mockPrisma.userSettings.findUnique.mockRejectedValueOnce(
                new Error("private-marker"),
            );
            expect(
                await tidalStreamingService.getBrowseContext("listener"),
            ).toBeNull();
            expect(JSON.stringify(mockLogger.warn.mock.calls)).not.toContain(
                "private-marker",
            );
        });
        it("returns credential status for configured, unconfigured, and failed lookups", async () => {
            mockPrisma.userSettings.findUnique.mockResolvedValueOnce({
                userId: "user-1",
                tidalOAuthJson: "encrypted-oauth",
            });
            await expect(
                tidalStreamingService.getAuthStatus("user-1"),
            ).resolves.toEqual({
                authenticated: true,
                credentialsConfigured: true,
            });

            mockPrisma.userSettings.findUnique.mockResolvedValueOnce({
                userId: "user-2",
                tidalOAuthJson: null,
            });
            await expect(
                tidalStreamingService.getAuthStatus("user-2"),
            ).resolves.toEqual({
                authenticated: false,
                credentialsConfigured: false,
            });

            mockPrisma.userSettings.findUnique.mockRejectedValueOnce(
                new Error("status read failure"),
            );
            await expect(
                tidalStreamingService.getAuthStatus("user-3"),
            ).resolves.toEqual({
                authenticated: false,
                credentialsConfigured: false,
            });
        });

        it("checkSidecarAuthStatus queries the sidecar via the authenticated client (F31)", async () => {
            mockClient.get.mockResolvedValueOnce({
                data: {
                    authenticated: true,
                    user_id: "user/1",
                    tidal_user_id: "42",
                },
            });
            await expect(
                tidalStreamingService.checkSidecarAuthStatus(
                    "user/1",
                    original,
                ),
            ).resolves.toBe(true);
            // Uses the shared client (which carries x-internal-secret), not a
            // bare axios.get with a raw env URL.
            expect(mockClient.get).toHaveBeenCalledWith(
                "/user/auth/status?user_id=user%2F1",
                { timeout: 5000 },
            );
            expect(mockAxiosGet).not.toHaveBeenCalled();

            mockClient.get.mockResolvedValueOnce({
                data: { authenticated: false },
            });
            await expect(
                tidalStreamingService.checkSidecarAuthStatus(
                    "user-2",
                    original,
                ),
            ).resolves.toBe(false);
        });

        it.each([
            { authenticated: true },
            { authenticated: true, user_id: "u1" },
            { authenticated: true, user_id: "u1", tidal_user_id: "other" },
            { authenticated: true, user_id: "other", tidal_user_id: "42" },
            { authenticated: "true", user_id: "u1", tidal_user_id: "42" },
            { authenticated: true, user_id: "u1", tidal_user_id: ["42"] },
        ])(
            "rejects a session that does not confirm both identities %#",
            async (data) => {
                mockClient.get.mockResolvedValueOnce({ data });
                await expect(
                    tidalStreamingService.checkSidecarAuthStatus(
                        "u1",
                        original,
                    ),
                ).resolves.toBe(false);
            },
        );

        it("requires a fresh restore for a legacy account hint", async () => {
            mockClient.get.mockResolvedValueOnce({
                data: {
                    authenticated: true,
                    user_id: "u1",
                    tidal_user_id: "42",
                },
            });
            const legacy = JSON.stringify({
                access_token: "old",
                refresh_token: "fixture",
                user_id: "42",
            });
            await expect(
                tidalStreamingService.checkSidecarAuthStatus("u1", legacy),
            ).resolves.toBe(false);
            expect(mockClient.get).not.toHaveBeenCalled();
        });

        it("restores OAuth without persisting when the sidecar does not refresh", async () => {
            const oauthJson = JSON.stringify({
                access_token: "old-access",
                refresh_token: "old-refresh",
                user_id: "legacy-user",
            });
            mockClient.post.mockResolvedValueOnce({ data: { success: true } });
            mockPrisma.userSettings.findUnique.mockResolvedValue({
                userId: "user/1",
                tidalOAuthJson: oauthJson,
            });

            await expect(
                tidalStreamingService.restoreOAuth("user/1", oauthJson),
            ).resolves.toBe(true);

            expect(mockClient.post).toHaveBeenCalledWith(
                "/user/auth/restore?user_id=user%2F1",
                {
                    access_token: "old-access",
                    refresh_token: "old-refresh",
                    user_id: "legacy-user",
                    legacy_revision: expect.stringMatching(/^[0-9a-f]{64}$/),
                    country_code: "US",
                },
            );
            expect(mockPrisma.userSettings.update).not.toHaveBeenCalled();
            expect(mockPrisma.userSettings.updateMany).not.toHaveBeenCalled();
            expect(mockEncrypt).not.toHaveBeenCalled();
        });

        it("persists refreshed OAuth credentials returned by the sidecar", async () => {
            const oauthJson = JSON.stringify({
                access_token: "old-access",
                refresh_token: "old-refresh",
                user_id: "legacy-user",
                country_code: "US",
            });

            mockClient.post.mockResolvedValueOnce({
                data: {
                    success: true,
                    refreshed: true,
                    access_token: "new-access",
                    user_id: "tidal-999",
                    country_code: "CA",
                },
            });

            mockPrisma.userSettings.findUnique.mockResolvedValue({
                userId: "user-1",
                tidalOAuthJson: `enc:${oauthJson}`,
            });
            await expect(
                tidalStreamingService.restoreOAuth(
                    "user-1",
                    `enc:${oauthJson}`,
                ),
            ).resolves.toBe(true);

            expect(mockEncrypt).toHaveBeenCalledTimes(1);
            const persistedJson = mockEncrypt.mock.calls[0][0];
            expect(JSON.parse(persistedJson)).toEqual(
                expect.objectContaining({
                    access_token: "new-access",
                    refresh_token: "old-refresh",
                    user_id: "tidal-999",
                    tidal_user_id: "tidal-999",
                    country_code: "CA",
                }),
            );
            expect(mockPrisma.userSettings.updateMany).toHaveBeenCalledWith({
                where: { userId: "user-1", tidalOAuthJson: `enc:${oauthJson}` },
                data: { tidalOAuthJson: `enc:${persistedJson}` },
            });
            expect(mockLogger.info).toHaveBeenCalledWith(
                "Saved refreshed TIDAL credentials",
            );
        });

        it.each([
            {},
            { access_token: "a" },
            { access_token: "  ", refresh_token: "r" },
            { access_token: "a", refresh_token: [] },
            { access_token: "a", refresh_token: "r", tidal_user_id: {} },
        ])(
            "rejects malformed saved credentials %# before posting",
            async (value) => {
                mockClient.post.mockResolvedValueOnce({
                    data: { success: true },
                });
                expect(
                    await tidalStreamingService.restoreOAuth(
                        "u1",
                        JSON.stringify(value),
                    ),
                ).toBe(false);
                expect(mockClient.post).not.toHaveBeenCalled();
                expect(
                    mockPrisma.userSettings.updateMany,
                ).not.toHaveBeenCalled();
            },
        );

        const original = JSON.stringify({
            access_token: "old",
            refresh_token: "fixture",
            tidal_user_id: "42",
        });
        const refreshed = {
            success: true,
            refreshed: true,
            user_id: "42",
            country_code: "CA",
            access_token: "fresh",
        };
        it("binds a restore to its canonical account before sidecar installation", async () => {
            mockPrisma.userSettings.findUnique.mockResolvedValue({
                userId: "u1",
                tidalOAuthJson: original,
            });
            mockClient.post.mockResolvedValueOnce({
                data: { success: true, user_id: "42" },
            });
            await expect(
                tidalStreamingService.restoreOAuth("u1", original),
            ).resolves.toBe(true);
            expect(mockClient.post).toHaveBeenCalledWith(
                "/user/auth/restore?user_id=u1",
                {
                    access_token: "old",
                    refresh_token: "fixture",
                    user_id: "42",
                    expected_user_id: "42",
                    country_code: "US",
                },
            );
        });

        it.each([
            { ...refreshed, success: false },
            { ...refreshed, refreshed: "true" },
            { ...refreshed, access_token: "  " },
            { ...refreshed, country_code: {} },
            { ...refreshed, user_id: "different" },
            { success: true, refreshed: true },
            { success: true },
            { success: true, user_id: "different" },
        ])(
            "rejects an inconsistent restore reply %# without writing",
            async (data) => {
                mockPrisma.userSettings.findUnique.mockResolvedValue({
                    userId: "u1",
                    tidalOAuthJson: original,
                });
                mockClient.post.mockResolvedValueOnce({ data });
                expect(
                    await tidalStreamingService.restoreOAuth("u1", original),
                ).toBe(false);
                expect(mockClient.post).toHaveBeenCalledTimes(1);
                expect(mockEncrypt).not.toHaveBeenCalled();
                expect(mockPrisma.userSettings.update).not.toHaveBeenCalled();
                expect(
                    mockPrisma.userSettings.updateMany,
                ).not.toHaveBeenCalled();
            },
        );

        it("does not fall back to plaintext when decryption rejects it", async () => {
            mockDecrypt.mockImplementationOnce(() => {
                throw new Error("cipher-marker");
            });
            mockClient.post.mockResolvedValueOnce({ data: refreshed });
            expect(
                await tidalStreamingService.restoreOAuth("u1", original),
            ).toBe(false);
            expect(mockClient.post).not.toHaveBeenCalled();
            expect(mockLogger.error).toHaveBeenCalledWith(
                "TIDAL credential restore failed",
            );
        });

        it("reports a lost credential update without retrying the write", async () => {
            mockPrisma.userSettings.findUnique.mockResolvedValue({
                userId: "u1",
                tidalOAuthJson: original,
            });
            mockPrisma.userSettings.updateMany.mockResolvedValueOnce({
                count: 0,
            });
            mockClient.post.mockResolvedValueOnce({ data: refreshed });
            expect(
                await tidalStreamingService.restoreOAuth("u1", original),
            ).toBe(false);
            expect(mockPrisma.userSettings.updateMany).toHaveBeenCalledTimes(1);
            expect(mockPrisma.userSettings.update).not.toHaveBeenCalled();
            expect(mockLogger.info).not.toHaveBeenCalled();
        });

        it("returns false and logs when OAuth restoration fails", async () => {
            mockPrisma.userSettings.findUnique.mockResolvedValue({
                userId: "user-err",
                tidalOAuthJson: JSON.stringify({
                    access_token: "a",
                    refresh_token: "r",
                }),
            });
            mockClient.post.mockRejectedValueOnce({
                response: { data: { error: "invalid token" } },
                message: "bad token",
            });

            await expect(
                tidalStreamingService.restoreOAuth(
                    "user-err",
                    JSON.stringify({ access_token: "a", refresh_token: "r" }),
                ),
            ).resolves.toBe(false);

            expect(mockClient.post).toHaveBeenCalledTimes(1);
            expect(mockLogger.error).toHaveBeenCalledWith(
                "TIDAL credential restore failed",
            );
        });

        it.each([undefined, { success: false }, { success: 1 }])(
            "requires confirmed retirement before replacing a session",
            async (data) => {
                mockClient.post.mockResolvedValueOnce({ data });
                await expect(
                    tidalStreamingService.clearAuth("listener", {
                        requireConfirmation: true,
                    }),
                ).rejects.toThrow("TIDAL session clear failed");
            },
        );

        it("propagates a sanitized failed retirement to a replacement", async () => {
            mockClient.post.mockRejectedValueOnce(new Error("private-marker"));
            await expect(
                tidalStreamingService.clearAuth("listener", {
                    requireConfirmation: true,
                }),
            ).rejects.toThrow("TIDAL session clear failed");
            expect(JSON.stringify(mockLogger.warn.mock.calls)).not.toContain(
                "private-marker",
            );
        });

        it("clears sidecar auth and logs warnings on failure", async () => {
            mockClient.post.mockResolvedValueOnce({ data: { success: true } });
            await expect(
                tidalStreamingService.clearAuth("clear-user"),
            ).resolves.toBeUndefined();
            expect(mockClient.post).toHaveBeenCalledWith(
                "/user/auth/clear?user_id=clear-user",
            );

            mockClient.post.mockRejectedValueOnce({
                response: { data: "clear failed" },
                message: "clear failed",
            });
            await expect(
                tidalStreamingService.clearAuth("clear-user"),
            ).resolves.toBeUndefined();
            expect(mockLogger.warn).toHaveBeenCalledWith(
                "TIDAL session clear failed",
            );
        });
    });

    describe("listener device authentication", () => {
        const device = {
            device_code: "device",
            user_code: "listener",
            verification_uri: "link.tidal.com",
            verification_uri_complete: "https://link.tidal.com/ABCD",
            expires_in: 600,
            interval: 5,
        };
        const token = {
            access_token: "access",
            refresh_token: "refresh",
            user_id: "12",
            country_code: "US",
            token_type: "Bearer",
            expires_in: 3600,
        };

        it("returns only the device-code fields", async () => {
            mockClient.post.mockResolvedValueOnce({
                data: { ...device, access_token: "unexpected" },
            });
            await expect(
                tidalStreamingService.initiateDeviceAuth(),
            ).resolves.toEqual(device);
        });

        it.each([
            { verification_uri: "https://example.org/" },
            { verification_uri_complete: "http://link.tidal.com/code" },
            { verification_uri_complete: "https://name@link.tidal.com/code" },
            { interval: 0 },
            { expires_in: 2_147_484 },
            { user_code: " " },
        ])("rejects malformed device replies", async (changes) => {
            mockClient.post.mockResolvedValueOnce({
                data: { ...device, ...changes },
            });
            await expect(
                tidalStreamingService.initiateDeviceAuth(),
            ).rejects.toThrow("Invalid TIDAL device response");
        });

        it.each([
            { refresh_token: "" },
            { access_token: [] },
            { user_id: 0 },
            { country_code: " " },
            { username: { name: "listener" } },
        ])("rejects malformed token replies", async (changes) => {
            mockClient.post.mockResolvedValueOnce({
                data: { ...token, ...changes },
            });
            await expect(
                tidalStreamingService.pollDeviceAuth("code"),
            ).rejects.toMatchObject({
                name: "InvalidTidalTokenResponse",
                message: "Invalid TIDAL token response",
            });
        });

        it("normalizes numeric account ids and removes unexpected fields", async () => {
            mockClient.post.mockResolvedValueOnce({
                data: { ...token, user_id: 12, internal: "unexpected" },
            });
            await expect(
                tidalStreamingService.pollDeviceAuth("code"),
            ).resolves.toEqual(token);
        });

        it("only treats the pending status as pending", async () => {
            mockClient.post.mockRejectedValueOnce({
                response: { status: 403 },
            });
            await expect(
                tidalStreamingService.pollDeviceAuth("code"),
            ).rejects.toMatchObject({ response: { status: 403 } });
        });

        it.each([
            [428, "authorization_pending", null],
            [428, "slow_down", "slow_down"],
        ] as const)(
            "reads %s %s without forwarding descriptions",
            async (status, error, expected) => {
                mockClient.post.mockRejectedValueOnce({
                    response: {
                        status,
                        data: { error, error_description: "private-marker" },
                    },
                });
                await expect(
                    tidalStreamingService.pollDeviceAuth("code"),
                ).resolves.toBe(expected);
            },
        );

        it.each([
            [400, "authorization_failed"],
            [428, "expired_token"],
            [428, "access_denied"],
            [428, "private-marker"],
            [428, ["slow_down"]],
        ])(
            "stops after terminal or malformed sidecar replies",
            async (status, error) => {
                mockClient.post.mockRejectedValueOnce({
                    response: { status, data: { error } },
                });
                await expect(
                    tidalStreamingService.pollDeviceAuth("code"),
                ).rejects.toMatchObject({
                    name: "InvalidTidalTokenResponse",
                    message: "Invalid TIDAL token response",
                });
            },
        );
    });

    describe("sidecar API wrappers", () => {
        it("proxies device authentication and recognizes a pending code", async () => {
            const authPayload = {
                device_code: "dev-code",
                user_code: "user-code",
                verification_uri: "https://link.tidal.com",
                verification_uri_complete: "https://link.tidal.com/full",
                expires_in: 600,
                interval: 5,
            };
            mockClient.post.mockResolvedValueOnce({ data: authPayload });
            await expect(
                tidalStreamingService.initiateDeviceAuth(),
            ).resolves.toEqual(authPayload);

            const tokenPayload = {
                token_type: "Bearer",
                expires_in: 3600,
                access_token: "access",
                refresh_token: "refresh",
                user_id: "tidal-user",
                country_code: "US",
                username: "listener",
            };
            mockClient.post.mockResolvedValueOnce({ data: tokenPayload });
            await expect(
                tidalStreamingService.pollDeviceAuth("dev-code"),
            ).resolves.toEqual(tokenPayload);

            mockClient.post.mockRejectedValueOnce({
                response: { status: 428 },
            });
            await expect(
                tidalStreamingService.pollDeviceAuth("dev-code"),
            ).resolves.toBeNull();

            expect(mockClient.post).toHaveBeenNthCalledWith(1, "/auth/device");
            expect(mockClient.post).toHaveBeenNthCalledWith(2, "/auth/token", {
                device_code: "dev-code",
            });
            expect(mockClient.post).toHaveBeenNthCalledWith(3, "/auth/token", {
                device_code: "dev-code",
            });
        });

        it("encodes the listener id for individual and batch searches", async () => {
            const searchData = { tracks: [{ id: 1 }] };
            mockClient.post.mockResolvedValueOnce({ data: searchData });
            await expect(
                tidalStreamingService.search("user 1/alpha", "nujabes"),
            ).resolves.toEqual(searchData);

            const batchData = {
                results: [{ query: "artist track", results: [{ id: 11 }] }],
            };
            mockClient.post.mockResolvedValueOnce({ data: batchData });
            await expect(
                tidalStreamingService.searchBatch("user 1/alpha", [
                    { query: "artist track", limit: 5 },
                ]),
            ).resolves.toEqual(batchData);

            expect(mockClient.post).toHaveBeenNthCalledWith(
                1,
                "/user/search?user_id=user%201%2Falpha",
                { query: "nujabes" },
            );
            expect(mockClient.post).toHaveBeenNthCalledWith(
                2,
                "/user/search/batch?user_id=user%201%2Falpha",
                [{ query: "artist track", limit: 5 }],
            );
        });

        it.each([401, 503])(
            "releases a rejected %i audio body and preserves the status",
            async (status) => {
                const body = new PassThrough();
                const release = jest.spyOn(body, "destroy");
                const error = {
                    message: "private-marker",
                    response: { status, data: body },
                };
                mockClient.get.mockRejectedValueOnce(error);
                const result = tidalStreamingService.getStreamProxy(
                    "listener",
                    39,
                );
                await expect(result).rejects.toMatchObject({
                    response: { status },
                });
                await expect(result).rejects.not.toHaveProperty(
                    "message",
                    "private-marker",
                );
                await expect(result).rejects.not.toHaveProperty(
                    "response.data",
                );
                expect(body.destroyed).toBe(true);
                expect(release).toHaveBeenCalledTimes(1);
            },
        );
        describe("stream deadlines", () => {
            beforeEach(() => {
                jest.useFakeTimers();
            });
            afterEach(() => {
                jest.useRealTimers();
            });
            it.each(["info", "proxy"])(
                "distinguishes %s deadline from caller cancellation",
                async (kind) => {
                    const read = (signal?: AbortSignal) =>
                        kind === "info"
                            ? tidalStreamingService.getStreamInfo(
                                  "u",
                                  1,
                                  undefined,
                                  signal,
                              )
                            : tidalStreamingService.getStreamProxy(
                                  "u",
                                  1,
                                  undefined,
                                  undefined,
                                  signal,
                              );
                    mockClient.get.mockImplementation(
                        (_url, { signal }) =>
                            new Promise((_, reject) => {
                                signal?.addEventListener(
                                    "abort",
                                    () => reject({ code: "ERR_CANCELED" }),
                                    { once: true },
                                );
                            }),
                    );
                    const caller = new AbortController();
                    const canceled = read(caller.signal);
                    caller.abort();
                    await expect(canceled).rejects.toMatchObject({
                        name: "AbortError",
                    });
                    expect(jest.getTimerCount()).toBe(0);
                    const pending = read();
                    await jest.advanceTimersByTimeAsync(29999);
                    expect(
                        mockClient.get.mock.lastCall?.[1].signal?.aborted,
                    ).toBe(false);
                    const check = expect(pending).rejects.toMatchObject({
                        name: "TidalTransportError",
                    });
                    jest.advanceTimersByTime(1);
                    expect(
                        mockClient.get.mock.lastCall?.[1].signal.aborted,
                    ).toBe(true);
                    await check;
                    expect(jest.getTimerCount()).toBe(0);
                },
            );
            it("leaves an open body running past the header deadline", async () => {
                const data = new PassThrough();
                mockClient.get.mockImplementationOnce(
                    () =>
                        new Promise((resolve) =>
                            setTimeout(
                                () =>
                                    resolve({ data, headers: {}, status: 200 }),
                                1000,
                            ),
                        ),
                );
                const pending = tidalStreamingService.getStreamProxy("u", 1);
                await jest.advanceTimersByTimeAsync(1000);
                await pending;
                expect(jest.getTimerCount()).toBe(0);
                await jest.advanceTimersByTimeAsync(30001);
                expect(mockClient.get.mock.lastCall?.[1].signal?.aborted).toBe(
                    false,
                );
                data.destroy();
            });
        });

        it("warns once per failed match without private details", async () => {
            const error = Object.assign(new TypeError("private-marker"), {
                code: "ECONNREFUSED",
                response: { status: 503 },
            });
            mockClient.post
                .mockRejectedValueOnce(error)
                .mockRejectedValueOnce({ ...error, code: "private-marker" });
            await expect(
                tidalStreamingService.findMatchForTrack(
                    "private-marker",
                    "a",
                    "t",
                ),
            ).resolves.toBeNull();
            await expect(
                tidalStreamingService.findMatchesForAlbum("u", [
                    { artist: "a", title: "t" },
                ]),
            ).resolves.toEqual([null]);
            expect(mockLogger.warn).toHaveBeenCalledTimes(2);
            expect(mockLogger.warn).toHaveBeenCalledWith("Track match failed", {
                errorClass: "TypeError",
                code: "ECONNREFUSED",
                status: 503,
            });
            expect(JSON.stringify(mockLogger.warn.mock.calls)).not.toContain(
                "private-marker",
            );
        });

        it("passes stream cancellation to the transport", async () => {
            const caller = new AbortController();
            const signal = caller.signal;
            const data = new PassThrough();
            mockClient.get.mockResolvedValueOnce({
                data,
                headers: {},
                status: 200,
            });
            await tidalStreamingService.getStreamProxy(
                "listener",
                39,
                undefined,
                undefined,
                signal,
            );
            caller.abort();
            expect(mockClient.get.mock.lastCall?.[1]?.signal.aborted).toBe(
                true,
            );
            data.destroy();
        });

        it.each([0, -1, 1.1, Number.MAX_SAFE_INTEGER + 1, NaN])(
            "rejects invalid stream identifiers (%p) before either request",
            async (id) => {
                await expect(
                    tidalStreamingService.getStreamInfo("user-1", id),
                ).rejects.toThrow("Invalid TIDAL track ID");
                await expect(
                    tidalStreamingService.getStreamProxy("user-1", id),
                ).rejects.toThrow("Invalid TIDAL track ID");
                expect(mockClient.get).not.toHaveBeenCalled();
            },
        );

        const info = {
            trackId: 77,
            quality: "LOSSLESS",
            acodec: "flac",
            content_type: "audio/flac",
            bit_depth: 16,
            sample_rate: 44100,
        };

        it("keeps quality and listener values out of the stream information path", async () => {
            mockClient.get.mockResolvedValueOnce({
                data: { ...info, url: "private-marker", extra: true },
            });
            await expect(
                tidalStreamingService.getStreamInfo(
                    "listener 1",
                    77,
                    "HIGH & LOW",
                ),
            ).resolves.toEqual(info);
            const [url, options] = mockClient.get.mock.calls[0];
            expect(url).toBe("/user/stream-info/77");
            expect(options).toMatchObject({
                allowAbsoluteUrls: false,
                maxRedirects: 0,
                maxContentLength: 8 * 1024 * 1024,
                signal: expect.any(AbortSignal),
            });
            expect(options.params.toString()).toBe(
                "user_id=listener+1&quality=HIGH+%26+LOW",
            );
        });

        it.each([
            null,
            {},
            { ...info, trackId: 78 },
            { ...info, trackId: "77" },
            { ...info, quality: {} },
            { ...info, acodec: null },
            { ...info, content_type: 0 },
            { ...info, sample_rate: -1 },
            { ...info, bit_depth: "24" },
        ])("rejects invalid or mismatched stream metadata %#", async (data) => {
            mockClient.get.mockResolvedValueOnce({ data });
            await expect(
                tidalStreamingService.getStreamInfo("listener", 77),
            ).rejects.toThrow("Invalid TIDAL stream metadata");
            expect(mockClient.get).toHaveBeenCalledTimes(1);
        });

        it("preserves unknown and omitted lossless measurements", async () => {
            const minimal = {
                trackId: 77,
                quality: "HIGH",
                acodec: "aac",
                content_type: "audio/mp4",
            };
            for (const data of [
                minimal,
                { ...minimal, bit_depth: null, sample_rate: null },
            ]) {
                mockClient.get.mockResolvedValueOnce({ data });
                await expect(
                    tidalStreamingService.getStreamInfo("listener", 77),
                ).resolves.toEqual(data);
            }
        });

        it("aborts pending metadata without forwarding a late response", async () => {
            const controller = new AbortController();
            mockClient.get.mockImplementationOnce(async () => {
                controller.abort();
                return { data: info };
            });
            const read = () =>
                tidalStreamingService.getStreamInfo(
                    "listener",
                    77,
                    "LOW",
                    controller.signal,
                );
            await expect(read()).rejects.toThrow();
            expect(mockClient.get.mock.calls[0][1].signal.aborted).toBe(true);
            await expect(read()).rejects.toThrow();
            expect(mockClient.get).toHaveBeenCalledTimes(1);
        });

        it("retains a sanitized transport signal on stream failures", async () => {
            mockClient.get.mockRejectedValue({
                code: "ECONNREFUSED",
                config: "private",
            });
            for (const read of [
                () => tidalStreamingService.getStreamInfo("listener", 77),
                () => tidalStreamingService.getStreamProxy("listener", 77),
            ]) {
                const failure = await read().catch((error) => error);
                expect(failure).toMatchObject({ name: "TidalTransportError" });
                expect(failure).not.toHaveProperty("config");
            }
        });

        it("lets route callers handle failures before returning empty matches", async () => {
            const failed = jest.fn(async () => {
                throw new Error("offline");
            });
            mockClient.post.mockRejectedValue({ code: "ECONNREFUSED" });
            await expect(
                tidalStreamingService.findMatchForTrack(
                    "u",
                    "a",
                    "t",
                    undefined,
                    undefined,
                    undefined,
                    failed,
                ),
            ).rejects.toThrow("offline");
            await expect(
                tidalStreamingService.findMatchesForAlbum(
                    "u",
                    [{ artist: "a", title: "t" }],
                    failed,
                ),
            ).rejects.toThrow("offline");
            expect(failed).toHaveBeenCalledTimes(2);
        });

        it("keeps only the status from a failed metadata read", async () => {
            mockClient.get.mockRejectedValueOnce(
                Object.assign(new Error("fixture-detail"), {
                    response: {
                        status: 401,
                        data: { detail: "fixture-detail" },
                    },
                    config: { params: "fixture-detail" },
                }),
            );
            const read = tidalStreamingService.getStreamInfo("listener", 77);
            await expect(read).rejects.toThrow("TIDAL stream unavailable");
            await expect(read).rejects.toMatchObject({
                response: { status: 401 },
            });
            await expect(read).rejects.not.toHaveProperty("config");
            await expect(read).rejects.not.toHaveProperty("response.data");
        });

        it("forwards quality and byte range only to the configured stream endpoint", async () => {
            const response = {
                data: { stream: true },
                headers: { "content-type": "audio/flac" },
                status: 206,
            };
            mockClient.get.mockResolvedValueOnce(response);
            await expect(
                tidalStreamingService.getStreamProxy(
                    "user-1",
                    77,
                    "HI_RES_LOSSLESS",
                    "bytes=0-1023",
                ),
            ).resolves.toEqual(response);
            const [url, options] = mockClient.get.mock.calls[0];
            expect(url).toBe("/user/stream/77");
            expect(options).toMatchObject({
                allowAbsoluteUrls: false,
                maxRedirects: 0,
                responseType: "stream",
                headers: { Range: "bytes=0-1023" },
                timeout: 300000,
            });
            expect(options.params.toString()).toBe(
                "user_id=user-1&quality=HI_RES_LOSSLESS",
            );
        });

        it("returns track metadata and logs null on track lookup failure", async () => {
            const trackPayload = {
                id: 42,
                title: "Track Title",
                artist: "Track Artist",
                artists: ["Track Artist"],
                duration: 210,
                isrc: "USAAA2300001",
                explicit: false,
                album: {
                    id: 9,
                    title: "Album Title",
                },
            };
            mockClient.get.mockResolvedValueOnce({ data: trackPayload });

            await expect(
                tidalStreamingService.getTrack("user/1", 42),
            ).resolves.toEqual(trackPayload);
            expect(mockClient.get).toHaveBeenCalledWith(
                "/user/track/42?user_id=user%2F1",
            );

            const trackError = {
                response: { data: { error: "not found" } },
                message: "not found",
            };
            mockClient.get.mockRejectedValueOnce(trackError);

            await expect(
                tidalStreamingService.getTrack("user/1", 42),
            ).resolves.toBeNull();
            expect(mockLogger.debug).toHaveBeenCalledWith(
                "[TIDAL-STREAM] getTrack failed for trackId=42:",
                { error: "not found" },
            );
        });
    });

    describe("matching helpers", () => {
        it("normalizes text and computes similarity across sanitized variants", () => {
            expect(
                privateService.textSimilarity(
                    "Don't Stop (feat. Guest)",
                    "dont stop",
                ),
            ).toBe(1);
            expect(
                privateService.textSimilarity("Signal Pt. 2", "signal pt2"),
            ).toBeCloseTo(0.98, 5);
            expect(
                privateService.textSimilarity("The Big Song", "Big Song Live"),
            ).toBeCloseTo(0.45, 5);
        });

        it("calculates duration similarity using normalized seconds", () => {
            expect(privateService.durationSimilarity(180000, 180)).toBe(1);
            expect(privateService.durationSimilarity(210, 216)).toBe(0.75);
            expect(privateService.durationSimilarity(210, 246)).toBe(0);
            expect(
                privateService.durationSimilarity(undefined, 180),
            ).toBeNull();
        });

        it("scores strong candidates above weak or mismatched candidates", () => {
            const track = {
                artist: "Artist Name",
                title: "Signal Song",
                albumTitle: "Album Cut",
                duration: 210,
                isrc: "US-AAA-23-00001",
            };

            const idealCandidate = {
                title: "Signal Song",
                artist: "Artist Name",
                duration: 210,
                isrc: "USAAA2300001",
                album: { title: "Album Cut" },
            };
            const wrongIsrcCandidate = {
                ...idealCandidate,
                isrc: "GBBBB2399999",
            };
            const karaokeCandidate = {
                title: "Signal Song Karaoke Tribute",
                artist: "Studio Musicians",
                duration: 390,
                isrc: "GBBBB2399999",
                album: { title: "Other Album" },
            };

            const idealScore = privateService.scoreCandidate(
                track,
                idealCandidate,
            );
            const wrongIsrcScore = privateService.scoreCandidate(
                track,
                wrongIsrcCandidate,
            );
            const karaokeScore = privateService.scoreCandidate(
                track,
                karaokeCandidate,
            );

            expect(idealScore).toBeGreaterThan(wrongIsrcScore);
            expect(wrongIsrcScore).toBeGreaterThan(karaokeScore);
            expect(karaokeScore).toBeLessThan(0.54);
        });

        it("applies ISRC bonuses and penalties when other candidate data matches", () => {
            const track = {
                artist: "Artist Name",
                title: "Signal Song",
                albumTitle: "Album Cut",
                duration: 210,
                isrc: "US-AAA-23-00001",
            };

            const matchingIsrcScore = privateService.scoreCandidate(track, {
                title: "Signal Song",
                artist: "Artist Name",
                duration: 210,
                isrc: "USAAA2300001",
                album: { title: "Album Cut" },
            });
            const mismatchedIsrcScore = privateService.scoreCandidate(track, {
                title: "Signal Song",
                artist: "Artist Name",
                duration: 210,
                isrc: "GBBBB2399999",
                album: { title: "Album Cut" },
            });

            expect(matchingIsrcScore - mismatchedIsrcScore).toBeCloseTo(
                0.55,
                5,
            );
        });

        it("does not take an equal song of another artist", () => {
            const track = {
                artist: "The Lanterns",
                title: "Glass Tide",
                albumTitle: "Shorelines",
                duration: 200,
            };
            const wrong = {
                title: "Glass Tide",
                artist: "The Harbors",
                album: { title: "Shorelines" },
                duration: 200,
            };
            const pick = (...found: object[]) =>
                privateService.selectBestCandidate(track, found as never);

            // The score alone would accept it.
            expect(privateService.scoreCandidate(track, wrong)).toBeGreaterThan(
                0.64,
            );
            expect(pick(wrong)).toBeNull();
            const right = { ...wrong, artist: "Lanterns", duration: 215 };
            expect(pick(wrong, right)).toBe(right);
            const guest = {
                ...wrong,
                artists: ["The Harbors", "The Lanterns"],
            };
            expect(pick(guest)).toBe(guest);
            expect(
                privateService.selectBestCandidate(
                    { ...track, isrc: "ZZAAA2600001" } as never,
                    [{ ...wrong, isrc: "ZZAAA2600001" }] as never,
                ),
            ).not.toBeNull();
        });

        it("reads the artist as written and not as searched", async () => {
            const song = {
                id: 7,
                title: "Glass Tide",
                artist: "Dex Orlo",
                duration: 200,
            };
            mockClient.post.mockResolvedValueOnce({ data: { tracks: [song] } });

            await expect(
                tidalStreamingService.findMatchForTrack(
                    "u1",
                    "Mira Holt (feat. Dex Orlo)",
                    "Glass Tide",
                    undefined,
                    200,
                ),
            ).resolves.toMatchObject({ id: 7 });
        });

        it("selects the best candidate only when thresholds are satisfied", () => {
            const scoreSpy = jest
                .spyOn(privateService, "scoreCandidate")
                .mockImplementation(
                    (_track, candidate) =>
                        (candidate as unknown as RankedCandidate).__score,
                );

            expect(
                privateService.selectBestCandidate(
                    { artist: "A", title: "B" },
                    [{ id: "too-low", __score: 0.53 }],
                ),
            ).toBeNull();

            expect(
                privateService.selectBestCandidate(
                    { artist: "A", title: "B" },
                    [
                        { id: "ambiguous-a", __score: 0.61 },
                        { id: "ambiguous-b", __score: 0.56 },
                    ],
                ),
            ).toBeNull();

            const winner = { id: "winner", __score: 0.72 };
            expect(
                privateService.selectBestCandidate(
                    { artist: "A", title: "B" },
                    [winner, { id: "runner-up", __score: 0.4 }],
                ),
            ).toBe(winner);

            scoreSpy.mockRestore();
        });

        it("bounds hostile match text before stripping feat./bracket tags", async () => {
            mockClient.post.mockResolvedValueOnce({ data: { tracks: [] } });
            const hostileArtist = "(feat".repeat(40_000);
            const started = Date.now();

            await expect(
                tidalStreamingService.findMatchForTrack(
                    "user-1",
                    hostileArtist,
                    "Song Name",
                ),
            ).resolves.toBeNull();

            expect(Date.now() - started).toBeLessThan(1_000);
            const body = mockClient.post.mock.calls[0]?.[1] as {
                query: string;
            };
            expect(body.query.length).toBeLessThanOrEqual(
                1_024 + " Song Name".length,
            );
            expect(body.query.endsWith(" Song Name")).toBe(true);
        });

        it("finds a single track match using sanitized search text", async () => {
            mockClient.post.mockResolvedValueOnce({
                data: {
                    tracks: [
                        {
                            id: 101,
                            title: "Song Name",
                            artist: "Artist Name",
                            duration: 210,
                            isrc: "USAB12345678",
                            album: { title: "Album Name" },
                        },
                        {
                            id: 102,
                            title: "Song Name (Live)",
                            artist: "Artist Name",
                            duration: 210,
                            album: { title: "Album Name" },
                        },
                    ],
                },
            });

            await expect(
                tidalStreamingService.findMatchForTrack(
                    "user-1",
                    "Artist Name (feat. Guest)",
                    "Song Name - Remaster 2011",
                    "Album Name",
                    210,
                    "USAB12345678",
                ),
            ).resolves.toEqual({
                id: 101,
                title: "Song Name",
                artist: "Artist Name",
                album: "Album Name",
                duration: 210,
                isrc: "USAB12345678",
            });

            expect(mockClient.post).toHaveBeenCalledWith(
                "/user/search?user_id=user-1",
                { query: "Artist Name Song Name" },
            );
        });

        it("matches album tracks in batch and returns null when a candidate set is weak", async () => {
            mockClient.post.mockResolvedValueOnce({
                data: {
                    results: [
                        {
                            query: "Artist One Anthem",
                            results: [
                                {
                                    id: 401,
                                    title: "Anthem",
                                    artist: "Artist One",
                                    duration: 180,
                                    isrc: "USAA19990001",
                                    album: { title: "Compilation" },
                                },
                            ],
                        },
                        {
                            query: "Artist Two Ballad",
                            results: [
                                {
                                    id: 402,
                                    title: "Ballad Karaoke Tribute",
                                    artist: "Unknown Ensemble",
                                    duration: 500,
                                },
                            ],
                        },
                    ],
                },
            });

            await expect(
                tidalStreamingService.findMatchesForAlbum("user-1", [
                    {
                        artist: "Artist One (feat. Guest)",
                        title: "Anthem - Deluxe Edition",
                        albumTitle: "Compilation",
                        duration: 180,
                        isrc: "USAA19990001",
                    },
                    {
                        artist: "Artist Two",
                        title: "Ballad",
                        duration: 200,
                    },
                ]),
            ).resolves.toEqual([
                {
                    id: 401,
                    title: "Anthem",
                    artist: "Artist One",
                    album: "Compilation",
                    duration: 180,
                    isrc: "USAA19990001",
                },
                null,
            ]);

            expect(mockClient.post).toHaveBeenCalledWith(
                "/user/search/batch?user_id=user-1",
                [
                    { query: "Artist One Anthem", limit: 8 },
                    { query: "Artist Two Ballad", limit: 8 },
                ],
            );
        });

        it("chunks album match searches into sequential batches of at most 25", async () => {
            const tracks = Array.from({ length: 60 }, (_, index) => ({
                artist: `Artist ${index}`,
                title: `Track ${index}`,
            }));
            mockClient.post.mockImplementation((_url, body) =>
                Promise.resolve({
                    data: {
                        results: body.map((query: { query: string }) => ({
                            query: query.query,
                            results: [],
                        })),
                    },
                }),
            );

            const result = await tidalStreamingService.findMatchesForAlbum(
                "user-1",
                tracks,
            );

            expect(mockClient.post).toHaveBeenCalledTimes(3);
            expect(
                mockClient.post.mock.calls.map(([, body]) => body.length),
            ).toEqual([25, 25, 10]);
            for (const [url, body] of mockClient.post.mock.calls) {
                expect(url).toBe("/user/search/batch?user_id=user-1");
                expect(body.length).toBeLessThanOrEqual(25);
            }
            expect(result).toHaveLength(60);
            expect(result.every((match) => match === null)).toBe(true);
        });
    });

    describe("song versions", () => {
        const found = (id: number, version: string | null) => ({
            id,
            title: "Heroes",
            artist: "David Bowie",
            duration: 370,
            version,
        });
        const match = async (title: string, ...results: object[]) => {
            mockClient.post.mockResolvedValueOnce({
                data: { results: [{ query: title, results }] },
            });
            const [best] = await tidalStreamingService.findMatchesForAlbum(
                "user-1",
                [{ artist: "David Bowie", title }],
            );
            return best?.id;
        };

        it("prefers the asked version whatever comes first", async () => {
            const live = found(1, "Live");
            const studio = found(2, null);
            await expect(match("Heroes", live, studio)).resolves.toBe(2);
            await expect(match("Heroes (Live)", studio, live)).resolves.toBe(1);
            await expect(match("Heroes [Live]", studio, live)).resolves.toBe(1);
            const bracketed = { ...found(4, null), title: "Heroes [Live]" };
            await expect(match("Heroes", bracketed, studio)).resolves.toBe(2);
        });

        it("prefers a remaster to a live recording", async () => {
            const live = found(1, "Live");
            const remaster = found(13, "2017 Remaster");
            await expect(match("Heroes", live, remaster)).resolves.toBe(13);
            await expect(match("Heroes", remaster, live)).resolves.toBe(13);
            const album = found(14, "Album Version");
            const demo = found(12, "Demo");
            await expect(match("Heroes", demo, album)).resolves.toBe(14);
            await expect(match("Heroes", album, demo)).resolves.toBe(14);
        });

        it("leaves a song unmatched when only a long live version exists", async () => {
            const live = { ...found(31, "Live at Wembley Stadium 1985") };
            mockClient.post.mockResolvedValueOnce({
                data: {
                    results: [
                        { query: "q", results: [{ ...live, duration: 310 }] },
                    ],
                },
            });
            await expect(
                tidalStreamingService.findMatchesForAlbum("user-1", [
                    { artist: "David Bowie", title: "Heroes", duration: 240 },
                ]),
            ).resolves.toEqual([null]);
        });

        it("tells titles in other scripts apart beside a shared version", async () => {
            const other = {
                id: 32,
                title: "群青",
                version: "Live",
                artist: "ヨアソビ",
                duration: 330,
            };
            mockClient.post.mockResolvedValueOnce({
                data: { results: [{ query: "q", results: [other] }] },
            });
            await expect(
                tidalStreamingService.findMatchesForAlbum("user-1", [
                    {
                        artist: "ヨアソビ",
                        title: "夜に駆ける (Live)",
                        duration: 260,
                    },
                ]),
            ).resolves.toEqual([null]);
        });

        it("matches titles and artists in any script", async () => {
            const japanese = {
                id: 21,
                title: "夜に駆ける",
                artist: "ヨアソビ",
                duration: 260,
            };
            const other = { ...japanese, id: 22, title: "群青" };
            for (const results of [
                [japanese, other],
                [other, japanese],
            ]) {
                mockClient.post.mockResolvedValueOnce({
                    data: { results: [{ query: "q", results }] },
                });
                const [best] = await tidalStreamingService.findMatchesForAlbum(
                    "user-1",
                    [{ artist: "ヨアソビ", title: "夜に駆ける" }],
                );
                expect(best?.id).toBe(21);
            }
        });

        it("tells remixes apart, and keeps the version in a single lookup", async () => {
            const a = found(5, "A Remix");
            const b = found(6, "B Remix");
            await expect(match("Heroes (B Remix)", a, b)).resolves.toBe(6);
            await expect(match("Heroes (A Remix)", b, a)).resolves.toBe(5);
            const versions = [
                found(7, null),
                found(8, "Club Mix"),
                found(9, "Radio Mix"),
                found(10, "Clean"),
                found(11, "Alternate Take"),
                found(12, "Demo"),
            ];
            for (const rows of [versions, [...versions].reverse()]) {
                await expect(match("Heroes", ...rows)).resolves.toBe(7);
                await expect(
                    match("Heroes (Alternate Take)", ...rows),
                ).resolves.toBe(11);
                await expect(match("Heroes (Demo)", ...rows)).resolves.toBe(12);
                await expect(match("Heroes (Club Mix)", ...rows)).resolves.toBe(
                    8,
                );
                await expect(
                    match("Heroes (Radio Mix)", ...rows),
                ).resolves.toBe(9);
                await expect(match("Heroes (Clean)", ...rows)).resolves.toBe(
                    10,
                );
            }

            const search = jest
                .spyOn(tidalStreamingService, "search")
                .mockResolvedValue({
                    tracks: [found(2, null), found(1, "Live")],
                } as never);
            await expect(
                tidalStreamingService.findMatchForTrack(
                    "user-1",
                    "David Bowie",
                    "Heroes [Live]",
                ),
            ).resolves.toMatchObject({ id: 1 });
            search.mockRestore();
        });

        it("still accepts a remaster when it is the only copy", async () => {
            await expect(
                match("Heroes", found(3, "2017 Remaster")),
            ).resolves.toBe(3);
        });
    });

    describe("quality preferences", () => {
        it("caches user quality in non-test environments and clears the cache on demand", async () => {
            mockConfig.nodeEnv = "production";
            const productionService = loadIsolatedService();

            mockPrisma.userSettings.findUnique.mockResolvedValueOnce({
                tidalStreamingQuality: "LOSSLESS",
            });
            await expect(
                productionService.getUserPreferredQuality("user-1"),
            ).resolves.toBe("LOSSLESS");
            await expect(
                productionService.getUserPreferredQuality("user-1"),
            ).resolves.toBe("LOSSLESS");

            expect(mockPrisma.userSettings.findUnique).toHaveBeenCalledTimes(1);
            expect(mockPrisma.userSettings.findUnique).toHaveBeenCalledWith({
                where: { userId: "user-1" },
                select: { tidalStreamingQuality: true },
            });

            productionService.clearUserQualityCache("user-1");
            mockPrisma.userSettings.findUnique.mockResolvedValueOnce({
                tidalStreamingQuality: "LOW",
            });

            await expect(
                productionService.getUserPreferredQuality("user-1"),
            ).resolves.toBe("LOW");
            expect(mockPrisma.userSettings.findUnique).toHaveBeenCalledTimes(2);
        });

        it("falls back to HIGH when reading the quality preference fails", async () => {
            mockPrisma.userSettings.findUnique.mockRejectedValueOnce(
                new Error("read failed"),
            );

            await expect(
                tidalStreamingService.getUserPreferredQuality("user-err"),
            ).resolves.toBe("HIGH");
        });
    });

    describe("browse connection matching", browseBindingTests);
    describe("browse refresh", browseRefreshTests);
    describe("legacy connection matching", legacyBindingTests);
    describe("legacy snapshot", legacySnapshotTests);
    describe("legacy capacity", legacyCapacityTests);
    describe("browse methods", () => {
        beforeEach(() => {
            mockPrisma.userSettings.findUnique.mockImplementation(
                async ({ where }) => ({
                    userId: where.userId,
                    tidalOAuthJson: accountRow,
                }),
            );
        });
        it.each([null, {}, { shelves: null }, { shelves: "private-marker" }])(
            "rejects a missing or malformed shelf collection",
            async (data) => {
                mockClient.get.mockResolvedValueOnce({
                    data,
                    headers: { [verifiedHeader]: listenerBinding },
                });
                await expect(
                    tidalStreamingService.getHomeShelves("listener", "HIGH"),
                ).rejects.toThrow("Invalid TIDAL browse response");
            },
        );
        it("strips unknown fields while keeping mix subtitles", async () => {
            const detail = {
                id: "mix",
                title: "Example",
                trackCount: 0,
                tracks: [],
                thumbnailUrl: null,
                subTitle: "Sub",
            };
            mockClient.get.mockResolvedValueOnce({
                data: { ...detail, unexpected: "private-marker" },
                headers: { [verifiedHeader]: listenerBinding },
            });
            await expect(
                tidalStreamingService.getBrowseMix("listener", "mix", "HIGH"),
            ).resolves.toEqual(detail);
        });
        it.each([
            {
                methodName: "getHomeShelves",
                args: ["user-1", "HIGH"],
                response: { shelves: [{ title: "Home", contents: [] }] },
                expectedPath: "/user/browse/home?user_id=user-1&quality=HIGH",
                expectedResult: [{ title: "Home", contents: [] }],
            },
            {
                methodName: "getExploreShelves",
                args: ["user-1", "LOSSLESS"],
                response: { shelves: [{ title: "Explore", contents: [] }] },
                expectedPath:
                    "/user/browse/explore?user_id=user-1&quality=LOSSLESS",
                expectedResult: [{ title: "Explore", contents: [] }],
            },
            {
                methodName: "getGenres",
                args: ["user-1", "HIGH"],
                response: {
                    genres: [
                        {
                            name: "Ambient",
                            path: "ambient",
                            hasPlaylists: true,
                            imageUrl: null,
                        },
                    ],
                },
                expectedPath: "/user/browse/genres?user_id=user-1&quality=HIGH",
                expectedResult: [
                    {
                        name: "Ambient",
                        path: "ambient",
                        hasPlaylists: true,
                        imageUrl: null,
                    },
                ],
            },
            {
                methodName: "getMoods",
                args: ["user-1", "HIGH"],
                response: {
                    moods: [
                        {
                            name: "Focus",
                            path: "focus",
                            hasPlaylists: true,
                            imageUrl: null,
                        },
                    ],
                },
                expectedPath: "/user/browse/moods?user_id=user-1&quality=HIGH",
                expectedResult: [
                    {
                        name: "Focus",
                        path: "focus",
                        hasPlaylists: true,
                        imageUrl: null,
                    },
                ],
            },
            {
                methodName: "getMixes",
                args: ["user-1", "HIGH"],
                response: {
                    mixes: [
                        {
                            mixId: "mix-1",
                            title: "Daily Mix",
                            subTitle: "Fresh picks",
                            thumbnailUrl: null,
                        },
                    ],
                },
                expectedPath: "/user/browse/mixes?user_id=user-1&quality=HIGH",
                expectedResult: [
                    {
                        mixId: "mix-1",
                        title: "Daily Mix",
                        subTitle: "Fresh picks",
                        thumbnailUrl: null,
                    },
                ],
            },
            {
                methodName: "getGenrePlaylists",
                args: ["user-1", "moods/chill vibes", "HIGH"],
                response: {
                    playlists: [
                        {
                            playlistId: "playlist-1",
                            title: "Late Night",
                            thumbnailUrl: null,
                            numTracks: 25,
                        },
                    ],
                },
                expectedPath:
                    "/user/browse/genre-playlists?user_id=user-1&quality=HIGH&path=moods%2Fchill+vibes",
                expectedResult: [
                    {
                        playlistId: "playlist-1",
                        title: "Late Night",
                        thumbnailUrl: null,
                        numTracks: 25,
                    },
                ],
            },
        ])(
            "$methodName proxies browse responses from the sidecar",
            async ({
                methodName,
                args,
                response,
                expectedPath,
                expectedResult,
            }) => {
                mockClient.get.mockResolvedValueOnce({
                    data: response,
                    headers: { [verifiedHeader]: userBinding },
                });
                const browseService =
                    tidalStreamingService as unknown as Record<
                        string,
                        (...methodArgs: unknown[]) => Promise<unknown>
                    >;

                await expect(
                    browseService[methodName](...args),
                ).resolves.toEqual(expectedResult);

                expect(mockClient.get).toHaveBeenCalledWith(expectedPath, {
                    timeout: 15000,
                });
            },
        );

        it("proxies a personal playlist request", async () => {
            const playlistPayload = {
                id: "playlist/42",
                title: "Browse Playlist",
                trackCount: 2,
                thumbnailUrl: null,
                tracks: [],
            };
            mockClient.get.mockResolvedValueOnce({
                data: playlistPayload,
                headers: { [verifiedHeader]: userBinding },
            });

            await expect(
                tidalStreamingService.getBrowsePlaylist(
                    "user-1",
                    "playlist/42",
                    "LOSSLESS",
                    25,
                ),
            ).resolves.toEqual(playlistPayload);
            expect(mockClient.get).toHaveBeenNthCalledWith(
                1,
                "/user/browse/playlist/playlist%2F42?user_id=user-1&quality=LOSSLESS&limit=25",
                { timeout: 15000 },
            );
        });

        it("proxies a public playlist without a personal binding", async () => {
            const publicPlaylistPayload = {
                id: "public/1",
                title: "Public Playlist",
                trackCount: 1,
                thumbnailUrl: null,
                tracks: [],
            };
            mockClient.get.mockResolvedValueOnce({
                data: publicPlaylistPayload,
            });

            await expect(
                tidalStreamingService.getPublicBrowsePlaylist(
                    "public/1",
                    "HIGH",
                    50,
                ),
            ).resolves.toEqual(publicPlaylistPayload);
            expect(mockClient.get).toHaveBeenNthCalledWith(
                1,
                "/browse/playlist/public%2F1?quality=HIGH&limit=50",
                { timeout: 15000 },
            );
        });

        it("proxies a personal mix request", async () => {
            const mixPayload = {
                id: "mix/7",
                title: "Mix Detail",
                trackCount: 3,
                thumbnailUrl: null,
                tracks: [],
            };
            mockClient.get.mockResolvedValueOnce({
                data: mixPayload,
                headers: { [verifiedHeader]: userBinding },
            });

            await expect(
                tidalStreamingService.getBrowseMix("user-1", "mix/7", "HIGH"),
            ).resolves.toEqual(mixPayload);
            expect(mockClient.get).toHaveBeenNthCalledWith(
                1,
                "/user/browse/mix/mix%2F7?user_id=user-1&quality=HIGH",
                { timeout: 15000 },
            );
        });
    });
});
