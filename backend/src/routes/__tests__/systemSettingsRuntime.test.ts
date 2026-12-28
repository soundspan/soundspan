import axios from "axios";
import type { LookupAddress } from "node:dns";
import { isIP } from "node:net";
import { Request, Response } from "express";
import { InvalidTidalTokenResponse } from "../../services/tidalDeviceAuth";

type AuthFailureMode = "ok" | "unauthorized" | "forbidden";
const authFailureState = { mode: "ok" as AuthFailureMode };
const mockQueueCleanerLogError = jest.fn();
const mockConnectionLog = jest.fn();
const mockAdminLookup = jest.fn();
jest.mock("node:dns/promises", () => ({
    lookup: (...args: unknown[]) => mockAdminLookup(...args),
}));

function addressRecord(address: string): LookupAddress {
    return { address, family: isIP(address) };
}

function deferLookup() {
    let finish!: (answers: LookupAddress[]) => void;
    const delayed = new Promise<LookupAddress[]>((resolve) => {
        finish = resolve;
    });
    return { delayed, finish };
}
const mockConnectionLogger = {
    debug: mockConnectionLog,
    info: mockConnectionLog,
    warn: mockConnectionLog,
    error: mockConnectionLog,
};

const mockRequireAuth = jest.fn(
    async (_req: Request, res: Response, next: () => void) => {
        if (authFailureState.mode === "unauthorized") {
            return res.status(401).json({ error: "Unauthorized" });
        }
        return next();
    },
);

const mockRequireAdmin = jest.fn(
    async (_req: Request, res: Response, next: () => void) => {
        if (authFailureState.mode === "forbidden") {
            return res.status(403).json({ error: "Forbidden" });
        }
        return next();
    },
);

jest.mock("../../middleware/auth", () => ({
    requireAuth: mockRequireAuth,
    requireAdmin: mockRequireAdmin,
}));

jest.mock("../../utils/logger", () => ({
    logger: {
        ...mockConnectionLogger,
        child: jest.fn((scope: string) =>
            scope === "SystemSettings"
                ? mockConnectionLogger
                : {
                      debug: jest.fn(),
                      info: jest.fn(),
                      warn: jest.fn(),
                      error: mockQueueCleanerLogError,
                  },
        ),
    },
}));

jest.mock("../../utils/db", () => ({
    prisma: {
        systemSettings: {
            findUnique: jest.fn(),
            create: jest.fn(),
            upsert: jest.fn(),
        },
        audiobookProgress: {
            deleteMany: jest.fn(),
        },
    },
}));

jest.mock("../../utils/envWriter", () => {
    class EnvFileSyncSkippedError extends Error {}
    return {
        EnvFileSyncSkippedError,
        writeEnvFile: jest.fn(),
    };
});

jest.mock("../../utils/systemSettings", () => ({
    invalidateSystemSettingsCache: jest.fn(),
}));

jest.mock("../../services/listenTogetherResolution", () => ({
    invalidateUserProviderProfileCache: jest.fn(),
}));

const mockSchedulerJobGetState = jest.fn();
const mockSchedulerJobRemove = jest.fn();
const mockSchedulerJob = {
    id: "scheduler:reconciliation:on-demand",
    getState: mockSchedulerJobGetState,
    remove: mockSchedulerJobRemove,
};
const mockSchedulerQueueAdd = jest.fn();
const mockSchedulerQueueGetJob = jest.fn();
jest.mock("../../workers/queues", () => ({
    schedulerQueue: {
        add: (...args: unknown[]) => mockSchedulerQueueAdd(...args),
        getJob: (...args: unknown[]) => mockSchedulerQueueGetJob(...args),
    },
}));

jest.mock("../../utils/encryption", () => ({
    encrypt: jest.fn((value: string) => `enc:${value}`),
    decrypt: jest.fn((value: string) => `dec:${value}`),
}));

jest.mock("../../services/lastfm", () => ({
    lastFmService: {
        refreshApiKey: jest.fn(),
        forgetRefusal: jest.fn(),
    },
}));

jest.mock("../../services/tidal", () => ({
    tidalService: {
        isSidecarHealthy: jest.fn(),
        verifySession: jest.fn(),
        initiateDeviceAuth: jest.fn(),
        pollDeviceAuth: jest.fn(),
        saveTokens: jest.fn(),
    },
}));

const mockResetSharedSession = jest.fn();
jest.mock("../../services/tidalCredentials", () => ({
    resetSharedTidalSession: mockResetSharedSession,
}));
const mockClearTidalAccess = jest.fn();
jest.mock("../../services/tidalStreaming", () => ({
    tidalStreamingService: { clearAccessCache: mockClearTidalAccess },
}));

jest.mock("../../services/notificationService", () => ({
    notificationService: {
        notifySystem: jest.fn(),
    },
}));

jest.mock("../../utils/redis", () => ({
    redisClient: {
        keys: jest.fn(),
        del: jest.fn(),
    },
}));

jest.mock("axios");

const mockSoulseekService = {
    disconnect: jest.fn(),
};

jest.mock("../../services/soulseek", () => ({
    soulseekService: mockSoulseekService,
}));

const mockTestSoulseekCredentials = jest.fn();
jest.mock("../../services/soulseek/slskSession", () => ({
    testSoulseekCredentials: (...args: unknown[]) =>
        mockTestSoulseekCredentials(...args),
}));

jest.mock("../../config", () => ({
    config: { soundspanCallbackUrl: "http://backend:3006" },
}));

import router from "../systemSettings";
import { prisma } from "../../utils/db";
import { writeEnvFile, EnvFileSyncSkippedError } from "../../utils/envWriter";
import { invalidateSystemSettingsCache } from "../../utils/systemSettings";
import { invalidateUserProviderProfileCache } from "../../services/listenTogetherResolution";
import { decrypt } from "../../utils/encryption";
import { lastFmService } from "../../services/lastfm";
import { tidalService } from "../../services/tidal";
import { notificationService } from "../../services/notificationService";
import { redisClient } from "../../utils/redis";

const mockSystemSettingsFindUnique = prisma.systemSettings
    .findUnique as unknown as jest.Mock;
const mockSystemSettingsCreate = prisma.systemSettings
    .create as unknown as jest.Mock;
const mockSystemSettingsUpsert = prisma.systemSettings
    .upsert as unknown as jest.Mock;
const mockAudiobookProgressDeleteMany = prisma.audiobookProgress
    .deleteMany as unknown as jest.Mock;
const mockAxiosGet = axios.get as jest.Mock;
const mockAxiosPost = axios.post as jest.Mock;
const mockAxiosPut = axios.put as jest.Mock;
const mockWriteEnvFile = writeEnvFile as jest.Mock;
const mockInvalidateSystemSettingsCache =
    invalidateSystemSettingsCache as jest.Mock;
const mockInvalidateUserProviderProfileCache =
    invalidateUserProviderProfileCache as jest.Mock;
const mockDecrypt = decrypt as jest.Mock;
const mockLastFmService = lastFmService as jest.Mocked<typeof lastFmService>;
const mockTidalService = tidalService as jest.Mocked<typeof tidalService>;
const mockNotificationService = notificationService as jest.Mocked<
    typeof notificationService
>;
const mockRedisClient = redisClient as jest.Mocked<typeof redisClient>;
function getRouteHandler(
    path: string,
    method: "get" | "post" | "patch" | "delete",
) {
    const layer = (router as any).stack.find(
        (entry: any) =>
            entry.route?.path === path && entry.route?.methods?.[method],
    );
    if (!layer) {
        throw new Error(`Route not found: ${method.toUpperCase()} ${path}`);
    }
    return layer.route.stack[layer.route.stack.length - 1].handle;
}

function createRes() {
    const res: any = {
        statusCode: 200,
        body: undefined as unknown,
        status: jest.fn(function (code: number) {
            res.statusCode = code;
            return res;
        }),
        json: jest.fn(function (payload: unknown) {
            res.body = payload;
            return res;
        }),
    };
    return res;
}

const authMiddleware = (router as any).stack[0].handle;
const adminMiddleware = (router as any).stack[1].handle;

async function runWithAuth(req: any, res: any, handler: () => Promise<void>) {
    await authMiddleware(req, res, async () => {
        await adminMiddleware(req, res, async () => {
            await handler();
        });
    });
}

describe("admin TIDAL device polling", () => {
    const tidalTokenHandler = getRouteHandler("/tidal-auth/token", "post");
    beforeEach(() => {
        mockConnectionLog.mockClear();
        mockTidalService.pollDeviceAuth.mockReset().mockResolvedValue({
            user_id: "42",
            country_code: "US",
            access_token: "fixture",
            refresh_token: "fixture",
            token_type: "Bearer",
            expires_in: 3_600,
        });
        mockTidalService.saveTokens.mockReset();
    });

    it("slows a pending admin exchange without saving credentials", async () => {
        mockTidalService.pollDeviceAuth.mockResolvedValueOnce("slow_down");
        const res = createRes();
        await tidalTokenHandler({ body: { device_code: "code" } }, res);
        expect(res.statusCode).toBe(202);
        expect(res.body).toEqual({ status: "pending", slowDown: true });
        expect(mockTidalService.saveTokens).not.toHaveBeenCalled();
    });

    it.each(["exchange", "save"])(
        "stops admin polling when the code cannot be reused after %s",
        async (step) => {
            if (step === "exchange") {
                mockTidalService.pollDeviceAuth.mockRejectedValueOnce(
                    new InvalidTidalTokenResponse(),
                );
            } else {
                mockTidalService.saveTokens.mockRejectedValueOnce(
                    new Error("private-marker"),
                );
            }
            const res = createRes();
            await tidalTokenHandler(
                { body: { device_code: "private-code" } },
                res,
            );
            expect(res.statusCode).toBe(200);
            expect(res.body).toEqual({
                success: false,
                status: "error",
                error: "TIDAL connection failed",
            });
            expect(mockTidalService.saveTokens).toHaveBeenCalledTimes(
                step === "save" ? 1 : 0,
            );
            expect(JSON.stringify(mockConnectionLog.mock.calls)).not.toContain(
                "private-",
            );
        },
    );
});

describe("systemSettings runtime routes", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockAdminLookup
            .mockReset()
            .mockResolvedValue([addressRecord("172.18.0.4")]);
        authFailureState.mode = "ok";
        mockSystemSettingsFindUnique.mockResolvedValue({
            id: "default",
            lidarrEnabled: true,
            lidarrUrl: "http://lidarr:8686",
            lidarrApiKey: "lidarr-api",
            lidarrWebhookSecret: "lidarr-webhook",
            openaiApiKey: "openai-api",
            fanartApiKey: "fanart-api",
            lastfmApiKey: "lastfm-api",
            audiobookshelfApiKey: "abs-api",
            soulseekPassword: "slsk-pass",
            spotifyClientId: "spotify-client",
            spotifyClientSecret: "spotify-secret",
            tidalAccessToken: "tidal-access",
            tidalRefreshToken: "tidal-refresh",
            ytMusicClientSecret: "yt-secret",
            federationInstanceName: "Living Room Library",
        } as any);
        mockSystemSettingsCreate.mockResolvedValue({
            id: "default",
            lidarrApiKey: null,
            lidarrWebhookSecret: null,
            openaiApiKey: null,
            fanartApiKey: null,
            lastfmApiKey: null,
            audiobookshelfApiKey: null,
            soulseekPassword: null,
            spotifyClientSecret: null,
            tidalAccessToken: null,
            tidalRefreshToken: null,
            ytMusicClientSecret: null,
        } as any);
        mockSystemSettingsUpsert.mockResolvedValue({ id: "default" } as any);
        mockAudiobookProgressDeleteMany.mockResolvedValue({ count: 2 } as any);
        mockWriteEnvFile.mockResolvedValue(undefined);
        mockDecrypt.mockImplementation((value: string) => `dec:${value}`);
        mockLastFmService.refreshApiKey.mockResolvedValue(undefined as any);
        mockSoulseekService.disconnect.mockReturnValue(undefined as any);
        mockSchedulerQueueAdd.mockResolvedValue(mockSchedulerJob);
        mockSchedulerQueueGetJob.mockResolvedValue(null);
        mockSchedulerJobGetState.mockResolvedValue("waiting");
        mockSchedulerJobRemove.mockResolvedValue(undefined);
        mockTidalService.isSidecarHealthy.mockResolvedValue(true);
        mockTidalService.verifySession.mockResolvedValue({
            valid: true,
            userId: "tidal-user",
        } as any);
        mockTidalService.initiateDeviceAuth.mockResolvedValue({
            deviceCode: "device-code",
            userCode: "ABCD",
            verificationUri: "https://verify.example",
        } as any);
        mockTidalService.pollDeviceAuth.mockResolvedValue({
            access_token: "acc",
            refresh_token: "ref",
            user_id: "u1",
            country_code: "US",
            username: "tidal-username",
        } as any);
        mockTidalService.saveTokens.mockResolvedValue(undefined as any);
        mockNotificationService.notifySystem.mockResolvedValue(
            undefined as any,
        );
        mockRedisClient.keys.mockResolvedValue([]);
        mockRedisClient.del.mockResolvedValue(1 as any);
        mockAxiosGet.mockResolvedValue({ data: { version: "2.0.0" } });
        mockAxiosPost.mockResolvedValue({ data: { model: "gpt-4o-mini" } });
        mockAxiosPut.mockResolvedValue({ data: {} });
        mockTestSoulseekCredentials.mockResolvedValue(undefined);
    });

    describe("settings persistence", settingsPersistenceTests);
    describe("connection tests", connectionTests);
    describe("admin operations", adminOperationTests);
});

function settingsPersistenceTests() {
    const getSettingsHandler = getRouteHandler("/", "get");
    const postSettingsHandler = getRouteHandler("/", "post");
    it("returns decrypted settings and handles decryption failures safely", async () => {
        mockDecrypt.mockImplementation((value: string) => {
            if (value === "fanart-api") {
                throw new Error("corrupt ciphertext");
            }
            return `dec:${value}`;
        });

        const req = { user: { id: "user-1" } } as any;
        const res = createRes();
        await getSettingsHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body.lidarrApiKey).toBe("dec:lidarr-api");
        expect(res.body.fanartApiKey).toBeNull();
        expect(res.body.federationInstanceName).toBe("Living Room Library");
    });

    it("persists a trimmed federation instance name", async () => {
        const req = {
            user: { id: "admin-1" },
            body: { federationInstanceName: "  Living Room Library  " },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(mockSystemSettingsUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                create: expect.objectContaining({
                    federationInstanceName: "Living Room Library",
                }),
                update: expect.objectContaining({
                    federationInstanceName: "Living Room Library",
                }),
            }),
        );
        expect(mockInvalidateSystemSettingsCache).toHaveBeenCalledTimes(1);
    });

    it("strips the removed peer-status field from old-client updates", async () => {
        const req = {
            user: { id: "admin-1" },
            body: {
                federationShowPeerStatus: true,
                showVersion: true,
            },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(mockSystemSettingsUpsert).toHaveBeenCalledWith({
            where: { id: "default" },
            create: { id: "default", showVersion: true },
            update: { showVersion: true },
        });
        expect(res.body).not.toHaveProperty("federationShowPeerStatus");
    });

    it.each(["", "   ", null])(
        "clears a federation instance name with %p",
        async (federationInstanceName) => {
            const req = {
                user: { id: "admin-1" },
                body: { federationInstanceName },
            } as any;
            const res = createRes();

            await postSettingsHandler(req, res);

            expect(res.statusCode).toBe(200);
            expect(mockSystemSettingsUpsert).toHaveBeenCalledWith(
                expect.objectContaining({
                    update: expect.objectContaining({
                        federationInstanceName: null,
                    }),
                }),
            );
        },
    );

    it("persists a 100-character federation instance name", async () => {
        const federationInstanceName = "x".repeat(100);
        const req = {
            user: { id: "admin-1" },
            body: { federationInstanceName },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(mockSystemSettingsUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                update: expect.objectContaining({ federationInstanceName }),
            }),
        );
    });

    it("rejects a federation instance name longer than 100 characters", async () => {
        const req = {
            user: { id: "admin-1" },
            body: { federationInstanceName: "x".repeat(101) },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(res.statusCode).toBe(400);
        expect(mockSystemSettingsUpsert).not.toHaveBeenCalled();
    });

    describe("saving played songs", () => {
        async function save(body: Record<string, unknown>) {
            const res = createRes();
            await postSettingsHandler(
                { user: { id: "admin-2" }, body } as any,
                res,
            );
            expect(res.statusCode).toBe(200);
            return mockSystemSettingsUpsert.mock.calls[0][0].update;
        }

        it.each(["saveTidalPlays", "saveYoutubePlays"])(
            "names the acting admin as owner when a save turns on %s",
            async (field) => {
                mockSystemSettingsFindUnique.mockResolvedValueOnce({
                    saveTidalPlays: false,
                    saveYoutubePlays: false,
                } as any);
                await expect(save({ [field]: true })).resolves.toEqual({
                    [field]: true,
                    savePlaysAdminId: "admin-2",
                });
            },
        );

        it("names an owner on the first save without a settings row", async () => {
            mockSystemSettingsFindUnique.mockResolvedValueOnce(null);
            await expect(save({ saveTidalPlays: true })).resolves.toMatchObject(
                { savePlaysAdminId: "admin-2" },
            );
        });

        it("keeps the owner when a save repeats an enabled provider", async () => {
            mockSystemSettingsFindUnique.mockResolvedValueOnce({
                saveTidalPlays: true,
                saveYoutubePlays: false,
            } as any);
            await expect(
                save({
                    saveTidalPlays: true,
                    saveYoutubePlays: false,
                    upgradeYoutubeSongs: false,
                }),
            ).resolves.toEqual({
                saveTidalPlays: true,
                saveYoutubePlays: false,
                upgradeYoutubeSongs: false,
            });
        });

        it("never takes the owner from the client", async () => {
            await expect(
                save({ showVersion: true, savePlaysAdminId: "intruder" }),
            ).resolves.toEqual({ showVersion: true });
        });

        it("returns the switches without the owner", async () => {
            mockSystemSettingsFindUnique.mockResolvedValueOnce({
                id: "default",
                saveTidalPlays: true,
                saveYoutubePlays: false,
                upgradeYoutubeSongs: true,
                savePlaysAdminId: "admin-1",
            } as any);
            const res = createRes();
            await getSettingsHandler({ user: { id: "admin-2" } } as any, res);

            expect(res.body).toMatchObject({
                saveTidalPlays: true,
                saveYoutubePlays: false,
                upgradeYoutubeSongs: true,
            });
            expect(res.body).not.toHaveProperty("savePlaysAdminId");
        });
    });

    it("never returns TIDAL token material and reports tidalConnected instead", async () => {
        const req = { user: { id: "user-1" } } as any;
        const res = createRes();
        await getSettingsHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body).not.toHaveProperty("tidalAccessToken");
        expect(res.body).not.toHaveProperty("tidalRefreshToken");
        expect(res.body.tidalConnected).toBe(true);
    });

    it("never returns stored Spotify credential fields", async () => {
        const req = { user: { id: "user-1" } } as any;
        const res = createRes();
        await getSettingsHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body).not.toHaveProperty("spotifyClientId");
        expect(res.body).not.toHaveProperty("spotifyClientSecret");
    });

    it("reports tidalConnected=false when stored tokens are missing", async () => {
        mockSystemSettingsFindUnique.mockResolvedValueOnce({
            id: "default",
            tidalAccessToken: null,
            tidalRefreshToken: null,
        } as any);

        const req = { user: { id: "user-1" } } as any;
        const res = createRes();
        await getSettingsHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body.tidalConnected).toBe(false);
        expect(res.body).not.toHaveProperty("tidalAccessToken");
        expect(res.body).not.toHaveProperty("tidalRefreshToken");
    });

    it("treats empty-string secrets as no-change so a settings round-trip cannot wipe stored credentials", async () => {
        const req = {
            user: { id: "admin-1" },
            body: {
                lidarrEnabled: true,
                lidarrUrl: "http://lidarr:8686",
                lidarrApiKey: "",
                lidarrWebhookSecret: "",
                openaiApiKey: "",
                fanartApiKey: "",
                lastfmApiKey: "",
                audiobookshelfApiKey: "",
                soulseekPassword: "",
                ytMusicClientSecret: "",
                transcodeCacheMaxGb: 12,
            },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(res.statusCode).toBe(200);
        const upsertArg = mockSystemSettingsUpsert.mock.calls[0][0];
        for (const field of [
            "lidarrApiKey",
            "lidarrWebhookSecret",
            "openaiApiKey",
            "fanartApiKey",
            "lastfmApiKey",
            "audiobookshelfApiKey",
            "soulseekPassword",
            "ytMusicClientSecret",
        ]) {
            expect(upsertArg.update).not.toHaveProperty(field);
        }
        // Non-secret fields still save normally
        expect(upsertArg.update.lidarrEnabled).toBe(true);
        expect(upsertArg.update.lidarrUrl).toBe("http://lidarr:8686");
        expect(upsertArg.update.transcodeCacheMaxGb).toBe(12);
    });

    it("accepts youtube as a download source and fallback", async () => {
        const req = {
            user: { id: "admin-1" },
            body: {
                downloadSource: "youtube",
                primaryFailureFallback: "youtube",
            },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(mockSystemSettingsUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                update: expect.objectContaining({
                    downloadSource: "youtube",
                    primaryFailureFallback: "youtube",
                }),
            }),
        );
    });

    it("accepts a closed playback source order", async () => {
        const req = {
            user: { id: "admin-1" },
            body: { playbackSourceOrder: "peers,library,tidal,ytmusic" },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(mockSystemSettingsUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                update: expect.objectContaining({
                    playbackSourceOrder: "peers,library,tidal,ytmusic",
                }),
            }),
        );
    });

    it("rejects malformed playback source orders", async () => {
        const req = {
            user: { id: "admin-1" },
            body: { playbackSourceOrder: "library,peers,spotify,ytmusic" },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(res.statusCode).toBe(400);
        expect(mockSystemSettingsUpsert).not.toHaveBeenCalled();
    });

    it("env sync and webhook config use stored secrets when the form round-trips empty strings", async () => {
        const stored = {
            id: "default",
            lidarrEnabled: true,
            lidarrUrl: "http://lidarr:8686",
            lidarrApiKey: "stored-lidarr-key",
            lidarrWebhookSecret: "stored-webhook-secret",
            fanartApiKey: "stored-fanart-key",
            openaiApiKey: "stored-openai-key",
            audiobookshelfApiKey: "stored-abs-key",
        } as any;
        mockSystemSettingsUpsert.mockResolvedValueOnce(stored);
        mockSystemSettingsFindUnique.mockResolvedValue(stored);
        mockAxiosGet.mockResolvedValueOnce({ data: [] });

        const req = {
            user: { id: "admin-1" },
            body: {
                lidarrEnabled: true,
                lidarrUrl: "http://lidarr:8686",
                lidarrApiKey: "",
                fanartApiKey: "",
                openaiApiKey: "",
                audiobookshelfApiKey: "",
            },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(mockWriteEnvFile).toHaveBeenCalledWith(
            expect.objectContaining({
                LIDARR_API_KEY: "dec:stored-lidarr-key",
                FANART_API_KEY: "dec:stored-fanart-key",
                OPENAI_API_KEY: "dec:stored-openai-key",
                AUDIOBOOKSHELF_API_KEY: "dec:stored-abs-key",
            }),
        );
        // Webhook auto-config runs with the stored key, not the empty form value
        expect(mockAxiosGet).toHaveBeenCalledWith(
            "http://lidarr:8686/api/v1/notification",
            expect.objectContaining({
                headers: { "X-Api-Key": "dec:stored-lidarr-key" },
            }),
        );
    });

    it("preserves omitted environment settings during a partial update", async () => {
        const req = {
            user: { id: "admin-1" },
            body: { lidarrUrl: "http://new-lidarr:8686" },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(mockWriteEnvFile).toHaveBeenCalledWith({
            LIDARR_ENABLED: undefined,
            LIDARR_URL: "http://new-lidarr:8686",
            LIDARR_API_KEY: undefined,
            FANART_API_KEY: undefined,
            OPENAI_API_KEY: undefined,
            AUDIOBOOKSHELF_URL: undefined,
            AUDIOBOOKSHELF_API_KEY: undefined,
        });
    });

    it("env sync clears secrets only on explicit null", async () => {
        mockSystemSettingsUpsert.mockResolvedValueOnce({
            id: "default",
            openaiApiKey: null,
        } as any);

        const req = {
            user: { id: "admin-1" },
            body: { openaiApiKey: null },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(mockWriteEnvFile).toHaveBeenCalledWith({
            LIDARR_ENABLED: undefined,
            LIDARR_URL: undefined,
            LIDARR_API_KEY: undefined,
            FANART_API_KEY: undefined,
            OPENAI_API_KEY: null,
            AUDIOBOOKSHELF_URL: undefined,
            AUDIOBOOKSHELF_API_KEY: undefined,
        });
    });

    it("writes every environment setting supplied by a full update", async () => {
        const req = {
            user: { id: "admin-1" },
            body: {
                lidarrEnabled: false,
                lidarrUrl: "http://lidarr:8686",
                lidarrApiKey: "new-lidarr-key",
                fanartApiKey: "new-fanart-key",
                openaiApiKey: "new-openai-key",
                audiobookshelfUrl: "http://audiobookshelf:13378",
                audiobookshelfApiKey: "new-audiobookshelf-key",
            },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(mockWriteEnvFile).toHaveBeenCalledWith({
            LIDARR_ENABLED: "false",
            LIDARR_URL: "http://lidarr:8686",
            LIDARR_API_KEY: "new-lidarr-key",
            FANART_API_KEY: "new-fanart-key",
            OPENAI_API_KEY: "new-openai-key",
            AUDIOBOOKSHELF_URL: "http://audiobookshelf:13378",
            AUDIOBOOKSHELF_API_KEY: "new-audiobookshelf-key",
        });
    });

    it("clears a stored secret only on an explicit null", async () => {
        const req = {
            user: { id: "admin-1" },
            body: {
                openaiApiKey: null,
                lidarrApiKey: "",
                soulseekPassword: "new-pass",
            },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(res.statusCode).toBe(200);
        const upsertArg = mockSystemSettingsUpsert.mock.calls[0][0];
        expect(upsertArg.update.openaiApiKey).toBeNull();
        expect(upsertArg.update).not.toHaveProperty("lidarrApiKey");
        expect(upsertArg.update.soulseekPassword).toBe("enc:new-pass");
    });

    it("ignores TIDAL credential fields on save so a settings round-trip cannot wipe the admin connection", async () => {
        const req = {
            user: { id: "admin-1" },
            body: {
                tidalEnabled: true,
                tidalCountryCode: "US",
                tidalAccessToken: "",
                tidalRefreshToken: "",
                tidalUserId: "",
            },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(res.statusCode).toBe(200);
        const upsertArg = mockSystemSettingsUpsert.mock.calls[0][0];
        expect(upsertArg.update).not.toHaveProperty("tidalAccessToken");
        expect(upsertArg.update).not.toHaveProperty("tidalRefreshToken");
        expect(upsertArg.update).not.toHaveProperty("tidalUserId");
        expect(upsertArg.update.tidalEnabled).toBe(true);
        expect(upsertArg.update.tidalCountryCode).toBe("US");
    });

    it("strips obsolete Spotify credential fields from settings updates", async () => {
        const req = {
            user: { id: "admin-1" },
            body: {
                spotifyClientId: "obsolete-client",
                spotifyClientSecret: "obsolete-secret",
                showVersion: true,
            },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(res.statusCode).toBe(200);
        const upsertArg = mockSystemSettingsUpsert.mock.calls[0][0];
        expect(upsertArg.update).not.toHaveProperty("spotifyClientId");
        expect(upsertArg.update).not.toHaveProperty("spotifyClientSecret");
        expect(upsertArg.update.showVersion).toBe(true);
    });

    it("creates defaults when settings do not exist", async () => {
        mockSystemSettingsFindUnique.mockResolvedValueOnce(null);

        const req = { user: { id: "user-1" } } as any;
        const res = createRes();
        await getSettingsHandler(req, res);

        expect(mockSystemSettingsCreate).toHaveBeenCalled();
        expect(res.statusCode).toBe(200);
        expect(res.body.id).toBe("default");
    });

    it("saves settings, encrypts secrets, and updates webhook when Lidarr is enabled", async () => {
        mockAxiosGet.mockResolvedValueOnce({
            data: [
                {
                    id: 9,
                    implementation: "Webhook",
                    name: "soundspan",
                    fields: [{ name: "url", value: "http://old/lidarr" }],
                },
            ],
        });

        const req = {
            user: { id: "admin-1" },
            body: {
                lidarrEnabled: true,
                lidarrUrl: "http://lidarr:8686",
                lidarrApiKey: "lidarr-key",
                lidarrWebhookSecret: "lidarr-webhook-secret",
                openaiApiKey: "openai-key",
                lastfmApiKey: "lastfm-key",
                audiobookshelfApiKey: "audiobookshelf-key",
                tidalAccessToken: "tidal-access-token",
                tidalRefreshToken: "tidal-refresh-token",
                soulseekUsername: "slsk-user",
                soulseekPassword: "slsk-pass",
                fanartApiKey: "fanart-key",
                audiobookshelfEnabled: false,
                ytMusicClientSecret: "yt-secret",
                transcodeCacheMaxGb: 12,
            },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(mockSystemSettingsUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                update: expect.objectContaining({
                    lidarrApiKey: "enc:lidarr-key",
                    lidarrWebhookSecret: "enc:lidarr-webhook-secret",
                    openaiApiKey: "enc:openai-key",
                    lastfmApiKey: "enc:lastfm-key",
                    audiobookshelfApiKey: "enc:audiobookshelf-key",
                    soulseekPassword: "enc:slsk-pass",
                    fanartApiKey: "enc:fanart-key",
                    ytMusicClientSecret: "enc:yt-secret",
                }),
            }),
        );
        // TIDAL credentials are managed exclusively by the /tidal-auth flow
        const savedUpdate = mockSystemSettingsUpsert.mock.calls[0][0].update;
        expect(savedUpdate).not.toHaveProperty("tidalAccessToken");
        expect(savedUpdate).not.toHaveProperty("tidalRefreshToken");
        expect(mockInvalidateSystemSettingsCache).toHaveBeenCalled();
        expect(mockInvalidateUserProviderProfileCache).toHaveBeenCalled();
        expect(mockWriteEnvFile).toHaveBeenCalled();
        expect(mockLastFmService.refreshApiKey).toHaveBeenCalled();
        expect(mockSoulseekService.disconnect).toHaveBeenCalled();
        expect(mockAxiosPut).toHaveBeenCalled();
        expect(res.statusCode).toBe(200);
        expect(res.body.success).toBe(true);
        expect(res.body.requiresRestart).toBe(true);
    });

    describe("TIDAL sharing", () => {
        const share = "tidalStreamingUseInstanceAccount";
        const save = async (
            before: Record<string, unknown> | null,
            body: Record<string, unknown>,
        ) => {
            mockSystemSettingsFindUnique.mockResolvedValue(before);
            mockSystemSettingsUpsert.mockResolvedValue({ ...before, ...body });
            const res = createRes();
            await postSettingsHandler(
                { user: { id: "admin-1" }, body } as any,
                res,
            );
            return res;
        };
        const connected = {
            tidalEnabled: true,
            tidalCountryCode: "US",
            tidalAccessToken: "tidal-access",
            tidalRefreshToken: "tidal-refresh",
            [share]: false,
        };

        beforeEach(() => mockResetSharedSession.mockResolvedValue(undefined));

        it.each([null, { ...connected, tidalRefreshToken: null }])(
            "refuses to share an account that is not connected",
            async (before) => {
                const res = await save(before, { [share]: true });
                expect(res.statusCode).toBe(400);
                expect(mockSystemSettingsUpsert).not.toHaveBeenCalled();
            },
        );

        it("keeps other settings editable when a shared account loses its connection", async () => {
            const res = await save(
                { ...connected, [share]: true, tidalAccessToken: null },
                { [share]: true, showVersion: true },
            );
            expect(res.statusCode).toBe(200);
        });

        it.each([
            ["sharing starts", false, { [share]: true }],
            ["sharing ends", true, { [share]: false }],
            ["TIDAL is disabled", true, { tidalEnabled: false }],
            ["the country changes", true, { tidalCountryCode: "CA" }],
        ])("restarts the shared session when %s", async (_case, on, body) => {
            const res = await save({ ...connected, [share]: on }, body);
            expect(res.statusCode).toBe(200);
            expect(mockResetSharedSession).toHaveBeenCalledTimes(1);
        });

        it.each([
            ["nothing about sharing changes", true, { [share]: true }],
            ["an unshared account moves", false, { tidalCountryCode: "CA" }],
            ["other settings are saved", true, { showVersion: true }],
        ])("keeps the session when %s", async (_case, on, body) => {
            await save({ ...connected, [share]: on }, body);
            expect(mockResetSharedSession).not.toHaveBeenCalled();
        });

        it.each([true, false])(
            "applies TIDAL being switched to %s at once without sharing",
            async (tidalEnabled) => {
                await save(
                    { ...connected, tidalEnabled: !tidalEnabled },
                    { tidalEnabled },
                );
                expect(mockClearTidalAccess).toHaveBeenCalledTimes(1);
                expect(mockResetSharedSession).not.toHaveBeenCalled();
            },
        );

        it("confirms the save while a slow sidecar still restarts the session", async () => {
            jest.useFakeTimers();
            try {
                mockResetSharedSession.mockReturnValue(new Promise(() => {}));
                const pending = save(connected, { [share]: true });
                await jest.advanceTimersByTimeAsync(5_000);
                expect((await pending).statusCode).toBe(200);
            } finally {
                jest.useRealTimers();
            }
        });

        it("confirms the save when the session cannot restart", async () => {
            mockResetSharedSession.mockRejectedValue(new Error("offline"));
            const res = await save(connected, { [share]: true });
            expect(res.statusCode).toBe(200);
        });

        it("restarts the session after a new admin sign-in", async () => {
            mockTidalService.pollDeviceAuth.mockResolvedValueOnce({
                user_id: "42",
                country_code: "US",
                access_token: "fixture",
                refresh_token: "fixture",
            } as any);
            const res = createRes();
            await getRouteHandler("/tidal-auth/token", "post")(
                { body: { device_code: "code" } },
                res,
            );
            expect(res.body.success).toBe(true);
            expect(mockResetSharedSession).toHaveBeenCalledTimes(1);
        });
    });

    it("creates a Lidarr webhook when no existing webhook is found", async () => {
        mockAxiosGet.mockResolvedValueOnce({ data: [] });

        const req = {
            user: { id: "admin-1" },
            body: {
                lidarrEnabled: true,
                lidarrUrl: "http://lidarr:8686",
                lidarrApiKey: "lidarr-key",
            },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(mockAxiosPost).toHaveBeenCalled();
        expect(mockAxiosPut).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(200);
        expect(res.body.success).toBe(true);
    });

    it("matches an existing webhook by URL pattern", async () => {
        mockAxiosGet.mockResolvedValueOnce({
            data: [
                {
                    id: 15,
                    implementation: "Webhook",
                    name: "Legacy Hook",
                    fields: [
                        {
                            name: "url",
                            value: "https://old/api/webhooks/lidarr",
                        },
                    ],
                },
            ],
        });

        const req = {
            user: { id: "admin-1" },
            body: {
                lidarrEnabled: true,
                lidarrUrl: "http://lidarr:8686",
                lidarrApiKey: "lidarr-key",
            },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(mockAxiosPut).toHaveBeenCalled();
        expect(mockAxiosPost).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(200);
        expect(res.body.success).toBe(true);
    });

    it("continues saving when Lidarr webhook auto-configuration fails", async () => {
        mockAxiosGet.mockRejectedValueOnce(new Error("hookdown"));

        const req = {
            user: { id: "admin-1" },
            body: {
                lidarrEnabled: true,
                lidarrUrl: "http://lidarr:8686",
                lidarrApiKey: "lidarr-key",
            },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(mockSystemSettingsUpsert).toHaveBeenCalled();
        expect(res.statusCode).toBe(200);
        expect(res.body.success).toBe(true);
    });

    it("continues saving when webhook error includes response details", async () => {
        mockAxiosGet.mockRejectedValueOnce({
            message: "webhook down",
            response: { data: { error: "bad" } },
        } as any);

        const req = {
            user: { id: "admin-1" },
            body: {
                lidarrEnabled: true,
                lidarrUrl: "http://lidarr:8686",
                lidarrApiKey: "lidarr-key",
            },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body.success).toBe(true);
    });

    it("does not disconnect Soulseek when the password merely round-trips as an empty string", async () => {
        const req = {
            user: { id: "admin-1" },
            body: {
                transcodeCacheMaxGb: 12,
                soulseekPassword: "",
            },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(mockSoulseekService.disconnect).not.toHaveBeenCalled();
    });

    it("disconnects Soulseek on a real password change or explicit clear", async () => {
        const newPassReq = {
            user: { id: "admin-1" },
            body: { soulseekPassword: "brand-new-pass" },
        } as any;
        await postSettingsHandler(newPassReq, createRes());
        expect(mockSoulseekService.disconnect).toHaveBeenCalledTimes(1);

        const clearReq = {
            user: { id: "admin-1" },
            body: { soulseekPassword: null },
        } as any;
        await postSettingsHandler(clearReq, createRes());
        expect(mockSoulseekService.disconnect).toHaveBeenCalledTimes(2);
    });

    it("continues saving when Soulseek disconnect fails", async () => {
        mockSoulseekService.disconnect.mockImplementationOnce(() => {
            throw new Error("disconnect unavailable");
        });

        const req = {
            user: { id: "admin-1" },
            body: {
                audiobookshelfEnabled: true,
                transcodeCacheMaxGb: 12,
                soulseekUsername: "slsk-user",
                soulseekPassword: "slsk-pass",
            },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body.success).toBe(true);
    });

    it("continues saving when audiobooks cleanup fails", async () => {
        mockSystemSettingsFindUnique.mockResolvedValue({
            audiobookshelfEnabled: true,
        });
        mockAudiobookProgressDeleteMany.mockRejectedValueOnce(
            new Error("cleanup unavailable"),
        );

        const req = {
            user: { id: "admin-1" },
            body: {
                audiobookshelfEnabled: false,
                transcodeCacheMaxGb: 12,
            },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(mockAudiobookProgressDeleteMany).toHaveBeenCalled();
        expect(res.body.success).toBe(true);
    });

    it("continues saving when environment sync is skipped by non-critical reason", async () => {
        mockWriteEnvFile.mockRejectedValueOnce(
            new Error("filesystem unavailable"),
        );

        const req = {
            user: { id: "admin-1" },
            body: {
                openaiEnabled: false,
            },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(mockWriteEnvFile).toHaveBeenCalled();
        expect(res.statusCode).toBe(200);
        expect(res.body.success).toBe(true);
    });

    it("continues saving when Last.fm refresh key fails", async () => {
        mockLastFmService.refreshApiKey.mockRejectedValueOnce(
            new Error("api down"),
        );

        const req = {
            user: { id: "admin-1" },
            body: { maxConcurrentDownloads: 4 },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(mockLastFmService.refreshApiKey).toHaveBeenCalled();
        expect(res.statusCode).toBe(200);
        expect(res.body.success).toBe(true);
    });

    it("returns 400 when settings payload fails validation", async () => {
        const req = {
            body: {
                soulseekConcurrentDownloads: 999,
            },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(res.statusCode).toBe(400);
        expect(res.body.error).toBe("Invalid settings");
    });

    it("returns 400 for an invalid Lidarr URL", async () => {
        const req = { body: { lidarrUrl: "not a url" } } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(res.statusCode).toBe(400);
        expect(mockSystemSettingsUpsert).not.toHaveBeenCalled();
        expect(mockWriteEnvFile).not.toHaveBeenCalled();
    });

    it("returns 400 for a Lidarr URL containing a newline", async () => {
        const req = {
            body: { lidarrUrl: "http://lidarr:8686\nEVIL=1" },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(res.statusCode).toBe(400);
        expect(mockSystemSettingsUpsert).not.toHaveBeenCalled();
        expect(mockWriteEnvFile).not.toHaveBeenCalled();
    });

    it("preserves empty-string Lidarr URL clear semantics", async () => {
        const req = { user: { id: "admin-1" }, body: { lidarrUrl: "" } } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(mockSystemSettingsUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                update: expect.objectContaining({ lidarrUrl: "" }),
            }),
        );
        expect(mockWriteEnvFile).toHaveBeenCalledWith(
            expect.objectContaining({ LIDARR_URL: null }),
        );
    });

    it("returns 400 for an invalid Audiobookshelf URL", async () => {
        const req = { body: { audiobookshelfUrl: "not a url" } } as any;
        const res = createRes();

        await postSettingsHandler(req, res);

        expect(res.statusCode).toBe(400);
        expect(mockSystemSettingsUpsert).not.toHaveBeenCalled();
        expect(mockWriteEnvFile).not.toHaveBeenCalled();
    });

    it("continues successfully when env sync is skipped", async () => {
        mockWriteEnvFile.mockRejectedValue(
            new EnvFileSyncSkippedError("containerized env"),
        );

        const req = {
            user: { id: "admin-1" },
            body: { lidarrEnabled: false, transcodeCacheMaxGb: 12 },
        } as any;
        const res = createRes();

        await postSettingsHandler(req, res);
        expect(res.statusCode).toBe(200);
        expect(res.body.success).toBe(true);
    });
}

function connectionTests() {
    const testLidarrHandler = getRouteHandler("/test-lidarr", "post");
    const testLastfmHandler = getRouteHandler("/test-lastfm", "post");
    const testSoulseekHandler = getRouteHandler("/test-soulseek", "post");
    const testAudiobookshelfHandler = getRouteHandler(
        "/test-audiobookshelf",
        "post",
    );
    it("tests Lidarr endpoint success and connection-refused failure mapping", async () => {
        const okReq = {
            body: { url: "http://lidarr:8686/", apiKey: "key" },
        } as any;
        const okRes = createRes();
        await testLidarrHandler(okReq, okRes);
        expect(okRes.statusCode).toBe(200);
        expect(okRes.body.success).toBe(true);

        mockAxiosGet.mockRejectedValueOnce({
            code: "ECONNREFUSED",
            message: "connect failed",
        });
        const failReq = {
            body: { url: "http://lidarr:8686", apiKey: "key" },
        } as any;
        const failRes = createRes();
        await testLidarrHandler(failReq, failRes);
        expect(failRes.statusCode).toBe(500);
        expect(failRes.body.details).toContain("Connection refused");
    });

    it("returns 400 for missing Lidarr credentials", async () => {
        const req = { body: { url: "", apiKey: "" } } as any;
        const res = createRes();
        await testLidarrHandler(req, res);
        expect(res.statusCode).toBe(400);
    });

    it("rejects unsafe Lidarr test URLs before attempting a request", async () => {
        const req = {
            body: { url: "http://127.0.0.1:8686", apiKey: "key" },
        } as any;
        const res = createRes();

        await testLidarrHandler(req, res);

        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({
            error: "Use a permitted HTTP(S) service URL",
        });
        expect(mockAxiosGet).not.toHaveBeenCalled();
    });

    it("pins the Docker address while connecting directly to Lidarr", async () => {
        mockAxiosGet.mockResolvedValueOnce({
            status: 200,
            data: { version: "2.0.0" },
        });
        const req = {
            body: { url: "http://lidarr:8686", apiKey: "key" },
        } as any;
        const res = createRes();

        await testLidarrHandler(req, res);

        expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        expect(res.statusCode).toBe(200);
        expect(mockAxiosGet).toHaveBeenCalledWith(
            "api/v1/system/status",
            expect.objectContaining({
                headers: { "X-Api-Key": "key" },
                baseURL: "http://lidarr:8686",
                proxy: false,
                maxRedirects: 0,
                allowAbsoluteUrls: false,
                timeout: 10000,
            }),
        );
        const { httpAgent } = mockAxiosGet.mock.calls[0][1];
        const connected = jest.fn();
        httpAgent.options.lookup("lidarr", { all: true }, connected);
        expect(connected).toHaveBeenCalledWith(null, [
            addressRecord("172.18.0.4"),
        ]);
        expect(mockAdminLookup).toHaveBeenCalledTimes(1);
    });

    it("pins both LAN families for a TLS library behind a path prefix", async () => {
        const approved = ["192.168.1.4", "fd30:35::4"].map(addressRecord);
        mockAdminLookup.mockResolvedValueOnce(approved);
        mockAxiosGet.mockResolvedValueOnce({ data: { libraries: [] } });
        const body = { url: "https://Books.lan:13378/shelf/", apiKey: "key" };
        const res = createRes();
        await testAudiobookshelfHandler({ body }, res);
        expect(res.statusCode).toBe(200);
        expect(mockAdminLookup).toHaveBeenCalledWith("books.lan", {
            all: true,
            verbatim: true,
        });
        expect(mockAxiosGet).toHaveBeenCalledWith(
            "api/libraries",
            expect.objectContaining({
                headers: { Authorization: "Bearer key" },
                baseURL: "https://books.lan:13378/shelf",
                proxy: false,
                maxRedirects: 0,
                allowAbsoluteUrls: false,
                timeout: 5000,
                maxContentLength: expect.any(Number),
            }),
        );
        const { httpsAgent } = mockAxiosGet.mock.calls[0][1];
        const connected = jest.fn();
        approved[0].address = "127.0.0.1";
        httpsAgent.options.lookup("books.lan", { family: 4 }, connected);
        expect(connected).toHaveBeenLastCalledWith(null, "192.168.1.4", 4);
        httpsAgent.options.lookup("books.lan", { family: 6 }, connected);
        expect(connected).toHaveBeenLastCalledWith(null, "fd30:35::4", 6);
        httpsAgent.options.lookup("elsewhere", { all: true }, connected);
        expect(connected).toHaveBeenLastCalledWith(
            expect.objectContaining({ code: "EOUTBOUNDBLOCKED" }),
            "",
            0,
        );
        expect(mockAdminLookup).toHaveBeenCalledTimes(1);
    });

    it.each(["10.2.3.4", "93.184.216.34", "2606:4700:4700::1111"])(
        "allows a service hostname resolving to %s",
        async (address) => {
            mockAdminLookup.mockResolvedValueOnce([addressRecord(address)]);
            const res = createRes();
            await testLidarrHandler(
                { body: { url: "https://music.lan", apiKey: "key" } },
                res,
            );
            expect(res.statusCode).toBe(200);
            expect(mockAdminLookup).toHaveBeenCalledTimes(1);
        },
    );

    it.each([
        "127.0.0.1",
        "169.254.169.254",
        "0.0.0.0",
        "100.64.0.1",
        "192.0.2.1",
        "224.0.0.1",
        "::",
        "::1",
        "::ffff:7f00:1",
        "::ffff:169.254.169.254",
        "fe80::1",
        "fe80::1%eth0",
        "ff02::1",
        "2001:db8::1",
        "64:ff9b::7f00:1",
        "fd00:ec2::254",
        "fd20:ce::254",
        "168.63.129.16",
        "not-an-address",
    ])(
        "withholds both credentials if any DNS answer is %s",
        async (address) => {
            mockAdminLookup.mockResolvedValue([
                addressRecord("10.1.2.3"),
                addressRecord(address),
            ]);
            const body = { url: "http://service:8080", apiKey: "private-key" };
            const lidarr = createRes(),
                shelf = createRes();
            await testLidarrHandler({ body }, lidarr);
            await testAudiobookshelfHandler({ body }, shelf);
            expect([lidarr.statusCode, shelf.statusCode]).toEqual([400, 400]);
            expect(mockAxiosGet).not.toHaveBeenCalled();
        },
    );

    it.each([
        { answers: [] },
        { answers: [{ address: "192.168.0.8", family: 6 }] },
        { answers: Array(33).fill(addressRecord("10.0.0.3")) },
    ])(
        "rejects empty, inconsistent or excessive answer sets ($#)",
        async ({ answers }) => {
            mockAdminLookup.mockResolvedValueOnce(answers);
            const res = createRes();
            await testLidarrHandler(
                { body: { url: "https://service", apiKey: "key" } },
                res,
            );
            expect(res.statusCode).toBe(400);
            expect(mockAxiosGet).not.toHaveBeenCalled();
        },
    );

    it.each([
        "http://name:password@lidarr",
        "http://lidarr/?url=elsewhere",
        "http://lidarr/#suffix",
        "http://localhost.",
        "http://library.internal.",
        "http://10.0.1.4",
        "http://[fd00::1]",
        "http://168.63.129.16",
        "http://[64:ff9b::7f00:1]",
        "http://2130706433",
        "http://lidarr\\@host",
        "file:///etc/hosts",
        "http://lidarr:0/",
    ])(
        "rejects invalid base URL %s before resolving or connecting",
        async (url) => {
            const res = createRes();
            await testLidarrHandler({ body: { url, apiKey: "key" } }, res);
            expect(res.statusCode).toBe(400);
            expect(mockAdminLookup).not.toHaveBeenCalled();
            expect(mockAxiosGet).not.toHaveBeenCalled();
        },
    );

    it("checks public IP literals without asking DNS to replace them", async () => {
        const res = createRes();
        await testLidarrHandler(
            { body: { url: "https://93.184.216.34", apiKey: "key" } },
            res,
        );
        expect(res.statusCode).toBe(200);
        expect(mockAdminLookup).not.toHaveBeenCalled();
        expect(mockAxiosGet).toHaveBeenCalledWith(
            "api/v1/system/status",
            expect.objectContaining({
                baseURL: "https://93.184.216.34",
                proxy: false,
            }),
        );
    });

    it("cannot send credentials after an overdue DNS answer", async () => {
        jest.useFakeTimers();
        const { delayed, finish } = deferLookup();
        mockAdminLookup.mockReturnValueOnce(delayed);
        try {
            const res = createRes();
            const operation = testAudiobookshelfHandler(
                { body: { url: "https://shelf", apiKey: "key" } },
                res,
            );
            await jest.advanceTimersByTimeAsync(5001);
            expect(res.statusCode).toBe(500);
            finish([addressRecord("10.1.1.2")]);
            await jest.advanceTimersByTimeAsync(0);
            await operation;
            expect(mockAxiosGet).not.toHaveBeenCalled();
            expect(jest.getTimerCount()).toBe(0);
        } finally {
            finish([]);
            jest.useRealTimers();
        }
    });

    it("bounds unresolved lookups and releases capacity after they settle", async () => {
        const { delayed, finish } = deferLookup();
        mockAdminLookup.mockReturnValue(delayed);
        const req = { body: { url: "http://lidarr", apiKey: "key" } };
        const responses = Array.from({ length: 9 }, createRes);
        const calls = responses.map((res) => testLidarrHandler(req, res));
        try {
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(mockAdminLookup).toHaveBeenCalledTimes(8);
            expect(responses[8].statusCode).toBe(500);
        } finally {
            finish([addressRecord("172.18.0.7")]);
            await Promise.all(calls);
        }
        expect(mockAxiosGet).toHaveBeenCalledTimes(8);
        const recovered = createRes();
        await testLidarrHandler(req, recovered);
        expect(recovered.statusCode).toBe(200);
        expect(mockAdminLookup).toHaveBeenCalledTimes(9);
    });

    it("aborts a stalled HTTP test at the same deadline as DNS", async () => {
        jest.useFakeTimers();
        try {
            mockAxiosGet.mockImplementationOnce(
                (_url, options) =>
                    new Promise((_resolve, reject) => {
                        options.signal?.addEventListener(
                            "abort",
                            () => reject(new Error("aborted")),
                            { once: true },
                        );
                    }),
            );
            const res = createRes();
            const operation = testLidarrHandler(
                { body: { url: "https://lidarr", apiKey: "key" } },
                res,
            );
            await jest.advanceTimersByTimeAsync(10001);
            expect(res.statusCode).toBe(500);
            await operation;
            expect(mockAxiosGet.mock.calls[0][1].signal.aborted).toBe(true);
            expect(jest.getTimerCount()).toBe(0);
        } finally {
            jest.useRealTimers();
        }
    });

    it("returns friendly message when Lidarr host is unresolved", async () => {
        mockAdminLookup.mockRejectedValueOnce({
            code: "ENOTFOUND",
            message: "ENOTFOUND",
        });

        const req = {
            body: { url: "http://lidarr-missing", apiKey: "key" },
        } as any;
        const res = createRes();

        await testLidarrHandler(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body.details).toBe("Host not found - check the URL");
    });

    it("maps Lidarr unauthorized errors for test endpoint", async () => {
        mockAxiosGet.mockRejectedValueOnce({
            message: "auth failed",
            response: { status: 401 },
        } as any);

        const req = {
            body: { url: "http://lidarr:8686", apiKey: "bad-key" },
        } as any;
        const res = createRes();

        await testLidarrHandler(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body.details).toBe("Invalid API key");
    });

    it("returns Lidarr error message when no specific mapping exists", async () => {
        mockAxiosGet.mockRejectedValueOnce({
            response: {
                status: 500,
                data: { message: "service unavailable" },
            },
            message: "request failed",
        } as any);

        const req = {
            body: { url: "http://lidarr:8686", apiKey: "key" },
        } as any;
        const res = createRes();

        await testLidarrHandler(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body.details).toBe("Connection test failed");
    });

    it.each([
        ["test-lidarr", { url: "http://lidarr:8686", apiKey: ["private-key"] }],
        [
            "test-audiobookshelf",
            { url: "http://audiobookshelf:13378", apiKey: 1 },
        ],
        ["test-lastfm", { lastfmApiKey: { key: "private-key" } }],
        ["test-fanart", { fanartApiKey: true }],
        ["test-openai", { apiKey: ["private-key"] }],
        ["test-openai", { apiKey: "private-key", model: { value: "x" } }],
        ["test-soulseek", null],
        ["test-spotify", { clientId: "test", clientSecret: ["private-key"] }],
        ["tidal-auth/token", { device_code: ["private-code"] }],
    ] as const)(
        "rejects malformed %s credentials before provider work",
        async (route, body) => {
            const res = createRes();
            await getRouteHandler(`/${route}`, "post")({ body }, res);
            expect(res.statusCode).toBe(400);
            expect(JSON.stringify(res.body)).not.toContain("private-");
            expect(mockConnectionLog).not.toHaveBeenCalled();
            expect(mockAxiosGet).not.toHaveBeenCalled();
            expect(mockAxiosPost).not.toHaveBeenCalled();
            expect(mockTestSoulseekCredentials).not.toHaveBeenCalled();
            expect(mockTidalService.pollDeviceAuth).not.toHaveBeenCalled();
        },
    );

    it.each([
        ["lidarr", { error: "private-denial" }, mockAxiosGet, 500],
        ["openai", { error: "private-denial" }, mockAxiosPost, 500],
        ["audiobookshelf", { error: "private-denial" }, mockAxiosGet, 500],
        [
            "fanart",
            { status: "error", error_message: "private-denial" },
            mockAxiosGet,
            500,
        ],
        ["fanart", {}, mockAxiosGet, 500],
        ["lidarr", { version: { key: "private-version" } }, mockAxiosGet, 500],
        ["openai", { model: { key: "private-model" } }, mockAxiosPost, 500],
        [
            "audiobookshelf",
            { libraries: { length: "private-count" } },
            mockAxiosGet,
            500,
        ],
        ["spotify", { access_token: {} }, mockAxiosPost, 502],
        ["lastfm", { artist: "private-artist" }, mockAxiosGet, 500],
    ] as const)(
        "rejects malformed successful %s replies",
        async (provider, data, operation, status) => {
            const body = {
                url: "http://service:8080",
                apiKey: "test",
                clientId: "id",
                clientSecret: "test",
                lastfmApiKey: "test",
                fanartApiKey: "test",
            };
            operation.mockResolvedValueOnce({ data });
            const res = createRes();
            await getRouteHandler(`/test-${provider}`, "post")({ body }, res);
            expect(res.statusCode).toBe(status);
            expect(JSON.stringify(res.body)).not.toContain("private-");
            expect(mockConnectionLog.mock.calls).toEqual([
                [
                    "Connection test failed",
                    ["spotify", "lastfm"].includes(provider)
                        ? { provider }
                        : { provider, name: "ZodError" },
                ],
            ]);
        },
    );

    it.each([
        ["lidarr", { version: "2.0.0" }],
        ["audiobookshelf", { libraries: [] }],
        ["fanart", { artistthumb: [] }],
    ] as const)(
        "keeps the %s test key at the original destination",
        async (provider, data) => {
            mockAxiosGet.mockResolvedValueOnce({ data });
            const res = createRes();
            const body = {
                url: "http://service:8080",
                apiKey: "test",
                fanartApiKey: "test",
            };
            await getRouteHandler(`/test-${provider}`, "post")({ body }, res);
            expect(res.statusCode).toBe(200);
            expect(mockAxiosGet).toHaveBeenCalledWith(
                expect.any(String),
                expect.objectContaining({ maxRedirects: 0 }),
            );
        },
    );

    it.each([
        ["spotify", { access_token: "token" }],
        ["openai", { model: "example" }],
    ] as const)(
        "keeps the %s test authorization at the original destination",
        async (provider, data) => {
            mockAxiosPost.mockResolvedValueOnce({ data });
            const res = createRes();
            const body = {
                apiKey: "test",
                clientId: "id",
                clientSecret: "test",
            };
            await getRouteHandler(`/test-${provider}`, "post")({ body }, res);
            expect(res.statusCode).toBe(200);
            expect(mockAxiosPost).toHaveBeenCalledWith(
                expect.any(String),
                expect.anything(),
                expect.objectContaining({ maxRedirects: 0 }),
            );
        },
    );

    it("sends the Last.fm test key to the HTTPS API without following redirects", async () => {
        mockAxiosGet.mockResolvedValueOnce({ data: { artist: {} } });
        const res = createRes();
        await testLastfmHandler({ body: { lastfmApiKey: "test-key" } }, res);
        expect(res.statusCode).toBe(200);
        expect(mockAxiosGet).toHaveBeenCalledWith(
            "https://ws.audioscrobbler.com/2.0/",
            expect.objectContaining({
                params: expect.objectContaining({ api_key: "test-key" }),
                maxRedirects: 0,
                timeout: 5000,
            }),
        );
    });

    it.each([
        [
            "a refusal",
            () =>
                mockAxiosGet.mockRejectedValueOnce({
                    response: { status: 403, data: { error: 33 } },
                }),
        ],
        [
            "a normal reply",
            () => mockAxiosGet.mockResolvedValueOnce({ data: { error: 33 } }),
        ],
    ])("tells a key without Pro from a wrong key in %s", async (_, answer) => {
        answer();
        const res = createRes();
        await testLastfmHandler({ body: { lastfmApiKey: "free-key" } }, res);
        expect(res.statusCode).toBe(200);
        expect(res.body).toMatchObject({ success: true, needsPro: true });
        expect(mockLastFmService.forgetRefusal).not.toHaveBeenCalled();
    });

    it("lets a key that passes the test read data at once", async () => {
        mockAxiosGet.mockResolvedValueOnce({ data: { artist: {} } });
        const res = createRes();
        await testLastfmHandler({ body: { lastfmApiKey: "pro-key" } }, res);
        expect(res.body.needsPro).toBeUndefined();
        expect(mockLastFmService.forgetRefusal).toHaveBeenCalledWith("pro-key");
    });

    it("reports a wrong Last.fm key that comes in a normal reply", async () => {
        mockAxiosGet.mockResolvedValueOnce({ data: { error: 10 } });
        const res = createRes();
        await testLastfmHandler({ body: { lastfmApiKey: "bad-key" } }, res);
        expect(res.statusCode).toBe(502);
    });

    it("keeps submitted accounts and provider data out of successful test logs", async () => {
        const res = createRes();
        await testSoulseekHandler(
            { body: { username: "private-user", password: "private-pass" } },
            res,
        );
        expect(res.body.soulseekUsername).toBe("private-user");
        mockAxiosGet.mockResolvedValueOnce({
            data: { version: "private-version" },
        });
        const lidarr = createRes();
        await testLidarrHandler(
            {
                body: {
                    url: "http://private-lidarr:8686",
                    apiKey: "private-key",
                },
            },
            lidarr,
        );
        expect(lidarr.statusCode).toBe(200);
        expect(mockConnectionLog.mock.calls).toEqual([
            ["Connection test succeeded", { provider: "soulseek" }],
            ["Connection test succeeded", { provider: "lidarr" }],
        ]);
    });

    const providers = [
        [
            "lidarr",
            { url: "http://private-lidarr:8686", apiKey: "private-key" },
            mockAxiosGet,
        ],
        [
            "audiobookshelf",
            { url: "http://audiobookshelf:13378", apiKey: "private-key" },
            mockAxiosGet,
        ],
        ["openai", { apiKey: "private-key" }, mockAxiosPost],
        [
            "spotify",
            { clientId: "private-id", clientSecret: "private-secret" },
            mockAxiosPost,
        ],
        ["fanart", { fanartApiKey: "private-key" }, mockAxiosGet],
        ["lastfm", { lastfmApiKey: "private-key" }, mockAxiosGet],
        [
            "soulseek",
            { username: "private-user", password: "private-pass" },
            mockTestSoulseekCredentials,
        ],
        ["tidal", {}, mockTidalService.verifySession],
    ] as const;
    it.each(providers)(
        "logs one safe event when %s rejects a test",
        async (provider, body, operation) => {
            operation.mockRejectedValueOnce({
                message: "private-details",
                code: "private-code",
                response: { status: 503, data: { message: "private-body" } },
            });
            const res = createRes();
            await getRouteHandler(`/test-${provider}`, "post")({ body }, res);
            expect(res.statusCode).toBe(
                ["spotify", "soulseek"].includes(provider) ? 502 : 500,
            );
            expect(JSON.stringify(res.body)).not.toContain("private-");
            expect(mockConnectionLog.mock.calls).toEqual([
                [
                    "Connection test failed",
                    {
                        provider,
                        status: 503,
                        code: undefined,
                    },
                ],
            ]);
            expect(JSON.stringify(mockConnectionLog.mock.calls)).not.toContain(
                "private-",
            );
        },
    );

    it.each(providers)(
        "logs only a safe fallback name for %s",
        async (provider, body, operation) => {
            operation.mockRejectedValueOnce(new TypeError("private"));
            await getRouteHandler(`/test-${provider}`, "post")(
                { body },
                createRes(),
            );
            expect(mockConnectionLog.mock.calls).toEqual([
                ["Connection test failed", { provider, name: "TypeError" }],
            ]);
        },
    );
    it.each(providers)(
        "keeps a valid transport code for %s",
        async (provider, body, operation) => {
            operation.mockRejectedValueOnce({
                code: "ERR_BAD_RESPONSE",
                name: "TypeError",
                response: { status: 503 },
            });
            await getRouteHandler(`/test-${provider}`, "post")(
                { body },
                createRes(),
            );
            expect(mockConnectionLog.mock.calls).toEqual([
                [
                    "Connection test failed",
                    { provider, code: "ERR_BAD_RESPONSE", status: 503 },
                ],
            ]);
        },
    );
    it.each([
        ["device", mockTidalService.initiateDeviceAuth],
        ["token", mockTidalService.pollDeviceAuth],
    ] as const)(
        "omits the failing TIDAL %s payload from logs",
        async (step, operation) => {
            operation.mockRejectedValueOnce(new Error("private-code"));
            const res = createRes();
            await getRouteHandler(`/tidal-auth/${step}`, "post")(
                { body: { device_code: "private-code" } },
                res,
            );
            expect(res.statusCode).toBe(500);
            expect(mockConnectionLog.mock.calls).toEqual([
                ["TIDAL authentication failed", { step }],
            ]);
        },
    );

    it.each(["lidarr", "audiobookshelf", "lastfm", "fanart"])(
        "maps a null %s rejection to a single safe failure",
        async (provider) => {
            mockAxiosGet.mockRejectedValueOnce(null);
            const res = createRes();
            const body = {
                url: "http://lidarr:8686",
                apiKey: "test",
                lastfmApiKey: "test",
                fanartApiKey: "test",
            };
            await getRouteHandler(`/test-${provider}`, "post")({ body }, res);
            expect(res.statusCode).toBe(500);
            expect(mockConnectionLog.mock.calls).toEqual([
                ["Connection test failed", { provider }],
            ]);
        },
    );

    it("retains the Last.fm invalid-key code even without a status", async () => {
        mockAxiosGet.mockRejectedValueOnce({
            response: { data: { error: 10 } },
        });
        const res = createRes();
        await testLastfmHandler({ body: { lastfmApiKey: "test" } }, res);
        expect(res.statusCode).toBe(502);
        expect(res.body).toEqual({ error: "Invalid Last.fm API key" });
    });

    it.each(["TimeoutError", "AbortError"])(
        "logs Soulseek %s without numeric DOM codes",
        async (name) => {
            mockTestSoulseekCredentials.mockRejectedValueOnce(
                new DOMException("private", name),
            );
            await testSoulseekHandler(
                { body: { username: "u", password: "p" } },
                createRes(),
            );
            expect(mockConnectionLog.mock.calls).toEqual([
                ["Connection test failed", { provider: "soulseek", name }],
            ]);
        },
    );

    it("validates Soulseek credentials and returns success/failure states", async () => {
        const missingReq = { body: { username: "", password: "" } } as any;
        const missingRes = createRes();
        await testSoulseekHandler(missingReq, missingRes);
        expect(missingRes.statusCode).toBe(400);

        for (const body of [
            { username: 1, password: "p" },
            { username: "u", password: false },
        ]) {
            const nonStringRes = createRes();
            await testSoulseekHandler({ body } as any, nonStringRes);
            expect(nonStringRes.statusCode).toBe(400);
        }

        const okReq = { body: { username: "u", password: "p" } } as any;
        const okRes = createRes();
        await testSoulseekHandler(okReq, okRes);
        expect(okRes.statusCode).toBe(200);
        expect(okRes.body.success).toBe(true);
        expect(okRes.body.soulseekUsername).toBe("u");
        expect(mockTestSoulseekCredentials).toHaveBeenCalledWith("u", "p");

        mockTestSoulseekCredentials.mockRejectedValueOnce(
            new Error("invalid credentials"),
        );
        const failReq = { body: { username: "u", password: "bad" } } as any;
        const failRes = createRes();
        await testSoulseekHandler(failReq, failRes);
        expect(failRes.statusCode).toBe(502);
        expect(failRes.statusCode).not.toBe(401);
        expect(failRes.body.error).toBe(
            "Invalid Soulseek credentials or connection failed",
        );
    });
}

function adminOperationTests() {
    const getSettingsHandler = getRouteHandler("/", "get");
    const postSettingsHandler = getRouteHandler("/", "post");
    const testOpenAiHandler = getRouteHandler("/test-openai", "post");
    const testFanartHandler = getRouteHandler("/test-fanart", "post");
    const testLastfmHandler = getRouteHandler("/test-lastfm", "post");
    const testSoulseekHandler = getRouteHandler("/test-soulseek", "post");
    const testAudiobookshelfHandler = getRouteHandler(
        "/test-audiobookshelf",
        "post",
    );
    const testSpotifyHandler = getRouteHandler("/test-spotify", "post");
    const testTidalHandler = getRouteHandler("/test-tidal", "post");
    const tidalDeviceHandler = getRouteHandler("/tidal-auth/device", "post");
    const tidalTokenHandler = getRouteHandler("/tidal-auth/token", "post");
    const queueStatusHandler = getRouteHandler("/queue-cleaner-status", "get");
    const queueStartHandler = getRouteHandler("/queue-cleaner/start", "post");
    const queueStopHandler = getRouteHandler("/queue-cleaner/stop", "post");
    const clearCachesHandler = getRouteHandler("/clear-caches", "post");

    it("covers GET/POST auth middleware success and failure paths", async () => {
        const request = { user: { id: "user-1" } } as any;
        const unauthorizedRes = createRes();
        authFailureState.mode = "unauthorized";
        await runWithAuth(request, unauthorizedRes, async () => {
            await getSettingsHandler(request, unauthorizedRes);
        });
        expect(unauthorizedRes.statusCode).toBe(401);
        expect(unauthorizedRes.body).toEqual({ error: "Unauthorized" });
        expect(mockSystemSettingsFindUnique).not.toHaveBeenCalled();

        authFailureState.mode = "forbidden";
        const forbiddenRes = createRes();
        await runWithAuth(request, forbiddenRes, async () => {
            await postSettingsHandler(request, forbiddenRes);
        });
        expect(forbiddenRes.statusCode).toBe(403);
        expect(forbiddenRes.body).toEqual({ error: "Forbidden" });
        expect(mockSystemSettingsUpsert).not.toHaveBeenCalled();
    });

    it("returns 500 when getting settings fails", async () => {
        mockSystemSettingsFindUnique.mockRejectedValueOnce(
            new Error("database unavailable"),
        );

        const req = { user: { id: "user-1" } } as any;
        const res = createRes();
        await getSettingsHandler(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to get system settings" });
    });

    it("returns 500 when saving settings fails", async () => {
        mockSystemSettingsUpsert.mockRejectedValueOnce(
            new Error("write failed"),
        );

        const req = { user: { id: "admin-1" }, body: {} } as any;
        const res = createRes();
        await postSettingsHandler(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to update system settings" });
    });

    it("returns 500 when cache clear fails", async () => {
        mockRedisClient.keys.mockRejectedValueOnce(
            new Error("redis unavailable"),
        );
        const req = { user: { id: "user-1" } } as any;
        const res = createRes();
        await clearCachesHandler(req, res);
        expect(res.statusCode).toBe(500);
        expect(res.body.error).toBe("Failed to clear caches");
    });

    it("tests OpenAI, Fanart, Last.fm, Audiobookshelf, and Spotify credentials", async () => {
        const openAiMissingReq = { body: {} } as any;
        const openAiMissingRes = createRes();
        await testOpenAiHandler(openAiMissingReq, openAiMissingRes);
        expect(openAiMissingRes.statusCode).toBe(400);

        const openAiReq = {
            body: { apiKey: "openai-key", model: "gpt-4o-mini" },
        } as any;
        const openAiRes = createRes();
        await testOpenAiHandler(openAiReq, openAiRes);
        expect(openAiRes.statusCode).toBe(200);
        expect(openAiRes.body.success).toBe(true);

        mockAxiosGet.mockRejectedValueOnce({ response: { status: 401 } });
        const fanartReq = { body: { fanartApiKey: "fanart-key" } } as any;
        const fanartRes = createRes();
        await testFanartHandler(fanartReq, fanartRes);
        expect(fanartRes.statusCode).toBe(502);
        expect(fanartRes.statusCode).not.toBe(401);
        expect(fanartRes.body).toEqual({
            error: "Invalid Fanart.tv API key",
        });

        mockAxiosGet.mockResolvedValueOnce({
            data: { artist: { name: "The Beatles" } },
        });
        const lastfmReq = { body: { lastfmApiKey: "lastfm-key" } } as any;
        const lastfmRes = createRes();
        await testLastfmHandler(lastfmReq, lastfmRes);
        expect(lastfmRes.statusCode).toBe(200);

        mockAxiosGet.mockResolvedValueOnce({ data: { libraries: [1, 2] } });
        const absReq = {
            body: { url: "http://audiobookshelf:13378", apiKey: "abs-key" },
        } as any;
        const absRes = createRes();
        await testAudiobookshelfHandler(absReq, absRes);
        expect(absRes.statusCode).toBe(200);
        expect(absRes.body.libraries).toBe(2);

        mockAxiosPost.mockResolvedValueOnce({
            data: { access_token: "spotify-token" },
        });
        const spotifyReq = {
            body: {
                clientId: "spotify-client",
                clientSecret: "spotify-secret",
            },
        } as any;
        const spotifyRes = createRes();
        await testSpotifyHandler(spotifyReq, spotifyRes);
        expect(spotifyRes.statusCode).toBe(200);
        expect(spotifyRes.body.success).toBe(true);
    });

    it("validates service test request payloads", async () => {
        const openAiReq = { body: {} } as any;
        const openAiRes = createRes();
        await testOpenAiHandler(openAiReq, openAiRes);
        expect(openAiRes.statusCode).toBe(400);

        const fanartReq = { body: {} } as any;
        const fanartRes = createRes();
        await testFanartHandler(fanartReq, fanartRes);
        expect(fanartRes.statusCode).toBe(400);

        const lastfmReq = { body: {} } as any;
        const lastfmRes = createRes();
        await testLastfmHandler(lastfmReq, lastfmRes);
        expect(lastfmRes.statusCode).toBe(400);

        const absReq = { body: {} } as any;
        const absRes = createRes();
        await testAudiobookshelfHandler(absReq, absRes);
        expect(absRes.statusCode).toBe(400);

        const spotifyReq = { body: {} } as any;
        const spotifyRes = createRes();
        await testSpotifyHandler(spotifyReq, spotifyRes);
        expect(spotifyRes.statusCode).toBe(400);

        const tidalReq = { body: {} } as any;
        const tidalRes = createRes();
        await tidalTokenHandler(tidalReq, tidalRes);
        expect(tidalRes.statusCode).toBe(400);
    });

    it("returns OpenAI API connection failures as 500 responses", async () => {
        mockAxiosPost.mockRejectedValueOnce({
            message: "openai-down",
            response: { data: { error: { message: "quota exceeded" } } },
        });

        const req = {
            body: { apiKey: "openai-key", model: "gpt-4o-mini" },
        } as any;
        const res = createRes();

        await testOpenAiHandler(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({
            error: "Failed to connect to OpenAI",
        });
    });

    it("maps Fanart, Last.fm, and Audiobookshelf generic failures to 500", async () => {
        mockAxiosGet.mockRejectedValueOnce({
            message: "fanart-down",
            response: { status: 500, data: "boom" },
        });
        const fanartReq = { body: { fanartApiKey: "fanart-key" } } as any;
        const fanartRes = createRes();
        await testFanartHandler(fanartReq, fanartRes);
        expect(fanartRes.statusCode).toBe(500);
        expect(fanartRes.body).toEqual({
            error: "Failed to connect to Fanart.tv",
        });

        mockAxiosGet.mockRejectedValueOnce({
            message: "lastfm-down",
            response: { status: 500, data: "boom" },
        });
        const lastfmReq = { body: { lastfmApiKey: "lastfm-key" } } as any;
        const lastfmRes = createRes();
        await testLastfmHandler(lastfmReq, lastfmRes);
        expect(lastfmRes.statusCode).toBe(500);
        expect(lastfmRes.body).toEqual({
            error: "Failed to connect to Last.fm",
        });

        mockAxiosGet.mockRejectedValueOnce({
            response: { status: 403, data: { error: 10 } },
            message: "bad key",
        } as any);
        const lastfmInvalidReq = { body: { lastfmApiKey: "bad-key" } } as any;
        const lastfmInvalidRes = createRes();
        await testLastfmHandler(lastfmInvalidReq, lastfmInvalidRes);
        expect(lastfmInvalidRes.statusCode).toBe(502);
        expect(lastfmInvalidRes.statusCode).not.toBe(401);
        expect(lastfmInvalidRes.body).toEqual({
            error: "Invalid Last.fm API key",
        });

        mockAxiosGet.mockRejectedValueOnce({
            message: "abs-down",
            response: { status: 500, data: "boom" },
        });
        const absReq = {
            body: { url: "http://audiobookshelf:13378", apiKey: "abs-key" },
        } as any;
        const absRes = createRes();
        await testAudiobookshelfHandler(absReq, absRes);
        expect(absRes.statusCode).toBe(500);
        expect(absRes.body).toEqual({
            error: "Failed to connect to Audiobookshelf",
        });

        mockAxiosGet.mockRejectedValueOnce({
            response: { status: 401 },
            message: "bad key",
        } as any);
        const absInvalidReq = {
            body: { url: "http://audiobookshelf:13378", apiKey: "bad-key" },
        } as any;
        const absInvalidRes = createRes();
        await testAudiobookshelfHandler(absInvalidReq, absInvalidRes);
        expect(absInvalidRes.statusCode).toBe(502);
        expect(absInvalidRes.statusCode).not.toBe(401);
        expect(absInvalidRes.body).toEqual({
            error: "Invalid Audiobookshelf API key",
        });
    });

    it("rejects unsafe Audiobookshelf test URLs before attempting a request", async () => {
        const req = {
            body: { url: "http://library.internal:13378", apiKey: "abs-key" },
        } as any;
        const res = createRes();

        await testAudiobookshelfHandler(req, res);

        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({
            error: "Use a permitted HTTP(S) service URL",
        });
        expect(mockAxiosGet).not.toHaveBeenCalled();
    });

    it("covers fanart success path and Last.fm unexpected payload failures", async () => {
        mockAxiosGet.mockResolvedValueOnce({ data: { poster: "ok" } });
        const fanartReq = { body: { fanartApiKey: "fanart-key" } } as any;
        const fanartRes = createRes();
        await testFanartHandler(fanartReq, fanartRes);
        expect(fanartRes.statusCode).toBe(200);
        expect(fanartRes.body.success).toBe(true);

        mockAxiosGet.mockResolvedValueOnce({ data: {} });
        const lastfmReq = { body: { lastfmApiKey: "lastfm-key" } } as any;
        const lastfmRes = createRes();
        await testLastfmHandler(lastfmReq, lastfmRes);
        expect(lastfmRes.statusCode).toBe(500);
        expect(lastfmRes.body.error).toBe("Unexpected response from Last.fm");
    });

    it("returns 502 for invalid Spotify credentials", async () => {
        mockAxiosPost.mockRejectedValueOnce({
            response: { data: { error_description: "invalid_client" } },
        });

        const req = { body: { clientId: "bad", clientSecret: "bad" } } as any;
        const res = createRes();
        await testSpotifyHandler(req, res);
        expect(res.statusCode).toBe(502);
        expect(res.statusCode).not.toBe(401);
        expect(res.body).toEqual({
            error: "Invalid Spotify credentials",
        });
    });

    it("tests TIDAL connection and device auth/token flow", async () => {
        mockTidalService.isSidecarHealthy.mockResolvedValueOnce(false);
        const downReq = { body: {} } as any;
        const downRes = createRes();
        await testTidalHandler(downReq, downRes);
        expect(downRes.statusCode).toBe(503);
        expect(downRes.body).toEqual({
            error: "TIDAL service is not running",
            details:
                "The tidal-streamer container is not reachable. Make sure it is running.",
        });

        mockTidalService.isSidecarHealthy.mockResolvedValueOnce(true);
        mockTidalService.verifySession.mockResolvedValueOnce({ valid: false });
        const unauthReq = { body: {} } as any;
        const unauthRes = createRes();
        await testTidalHandler(unauthReq, unauthRes);
        expect(unauthRes.statusCode).toBe(502);
        expect(unauthRes.statusCode).not.toBe(401);
        expect(unauthRes.body).toEqual({
            error: "Not authenticated to TIDAL",
            details:
                "Use the TIDAL settings panel to authenticate via device authorization.",
        });

        mockTidalService.isSidecarHealthy.mockResolvedValueOnce(true);
        const okReq = { body: {} } as any;
        const okRes = createRes();
        await testTidalHandler(okReq, okRes);
        expect(okRes.statusCode).toBe(200);
        expect(okRes.body.success).toBe(true);

        mockTidalService.isSidecarHealthy.mockResolvedValueOnce(false);
        const deviceDownReq = { body: {} } as any;
        const deviceDownRes = createRes();
        await tidalDeviceHandler(deviceDownReq, deviceDownRes);
        expect(deviceDownRes.statusCode).toBe(503);

        mockTidalService.isSidecarHealthy.mockResolvedValueOnce(true);
        const deviceReq = { body: {} } as any;
        const deviceRes = createRes();
        await tidalDeviceHandler(deviceReq, deviceRes);
        expect(deviceRes.statusCode).toBe(200);
        expect(deviceRes.body.deviceCode).toBe("device-code");

        const tokenMissingReq = { body: {} } as any;
        const tokenMissingRes = createRes();
        await tidalTokenHandler(tokenMissingReq, tokenMissingRes);
        expect(tokenMissingRes.statusCode).toBe(400);

        mockTidalService.pollDeviceAuth.mockResolvedValueOnce(null);
        const tokenPendingReq = { body: { device_code: "pending" } } as any;
        const tokenPendingRes = createRes();
        await tidalTokenHandler(tokenPendingReq, tokenPendingRes);
        expect(tokenPendingRes.statusCode).toBe(202);
        expect(tokenPendingRes.body.status).toBe("pending");

        const tokenReq = { body: { device_code: "device-code" } } as any;
        const tokenRes = createRes();
        await tidalTokenHandler(tokenReq, tokenRes);
        expect(tokenRes.statusCode).toBe(200);
        expect(mockTidalService.saveTokens).toHaveBeenCalled();
    });

    it("handles TIDAL sidecar errors as failures", async () => {
        mockTidalService.isSidecarHealthy.mockRejectedValueOnce(
            new Error("sidecar panic"),
        );
        const downReq = { body: {} } as any;
        const downRes = createRes();
        await testTidalHandler(downReq, downRes);
        expect(downRes.statusCode).toBe(500);
        expect(downRes.body.error).toBe("Failed to test TIDAL connection");

        mockTidalService.isSidecarHealthy.mockRejectedValueOnce(
            new Error("device sidecar panic"),
        );
        const deviceRes = createRes();
        await tidalDeviceHandler({}, deviceRes);
        expect(deviceRes.statusCode).toBe(500);
        expect(deviceRes.body.error).toBe("Failed to initiate TIDAL auth");

        mockTidalService.pollDeviceAuth.mockRejectedValueOnce(
            new Error("token panic"),
        );
        const tokenReq = { body: { device_code: "device-code" } } as any;
        const tokenRes = createRes();
        await tidalTokenHandler(tokenReq, tokenRes);
        expect(tokenRes.statusCode).toBe(500);
        expect(tokenRes.body.error).toBe("Failed to complete TIDAL auth");
    });

    it("returns 500 when the Soulseek request body cannot be read", async () => {
        const req = Object.defineProperty({}, "body", {
            get: () => {
                throw new Error("request body unavailable");
            },
        }) as any;
        const res = createRes();

        await testSoulseekHandler(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({
            error: "Failed to test Soulseek connection",
        });
    });

    it("maps a Spotify token request failure to invalid credentials", async () => {
        mockAxiosPost.mockRejectedValueOnce({
            message: "rate limited",
            response: { data: {} },
        } as any);

        const req = {
            body: { clientId: "client-id", clientSecret: "client-secret" },
        } as any;
        const res = createRes();

        await testSpotifyHandler(req, res);

        expect(res.statusCode).toBe(502);
        expect(res.statusCode).not.toBe(401);
        expect(res.body).toEqual({
            error: "Invalid Spotify credentials",
        });
    });

    it("maps a Spotify token response without an access token to invalid credentials", async () => {
        mockAxiosPost.mockResolvedValueOnce({ data: {} });

        const req = {
            body: { clientId: "client-id", clientSecret: "client-secret" },
        } as any;
        const res = createRes();

        await testSpotifyHandler(req, res);

        expect(res.statusCode).toBe(502);
        expect(res.statusCode).not.toBe(401);
        expect(res.body).toEqual({
            error: "Invalid Spotify credentials",
        });
    });

    it("maps Spotify unexpected runtime errors to 500", async () => {
        const req = {} as any;
        Object.defineProperty(req, "body", {
            get() {
                throw new Error("spotify runtime failure");
            },
        });

        const res = createRes();
        await testSpotifyHandler(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({
            error: "Failed to test Spotify credentials",
        });
    });

    it("manages the cluster queue-cleaner job and clears cache keys while preserving sessions", async () => {
        mockSchedulerQueueGetJob.mockResolvedValueOnce(mockSchedulerJob);
        mockSchedulerJobGetState.mockResolvedValueOnce("active");
        const queueStatusReq = { user: { id: "user-1" } } as any;
        const queueStatusRes = createRes();
        await queueStatusHandler(queueStatusReq, queueStatusRes);
        expect(queueStatusRes.statusCode).toBe(200);
        expect(queueStatusRes.body).toEqual({
            running: true,
            queued: false,
            state: "active",
            jobId: "scheduler:reconciliation:on-demand",
            workerOwned: true,
        });

        const startReq = { user: { id: "user-1" } } as any;
        const startRes = createRes();
        await queueStartHandler(startReq, startRes);
        expect(startRes.statusCode).toBe(200);
        expect(mockSchedulerQueueAdd).toHaveBeenCalledWith(
            "download-reconciliation-cycle",
            {
                mode: "repeat",
                source: "system-settings",
            },
            {
                jobId: "scheduler:reconciliation:on-demand",
                removeOnComplete: true,
                removeOnFail: 10,
            },
        );
        expect(startRes.body).toEqual({
            success: true,
            message: "Queue cleaner job enqueued",
            status: {
                running: false,
                queued: true,
                state: "waiting",
                jobId: "scheduler:reconciliation:on-demand",
                workerOwned: true,
            },
        });

        mockSchedulerQueueGetJob.mockResolvedValueOnce(mockSchedulerJob);
        mockSchedulerJobGetState.mockResolvedValueOnce("waiting");
        const stopReq = { user: { id: "user-1" } } as any;
        const stopRes = createRes();
        await queueStopHandler(stopReq, stopRes);
        expect(stopRes.statusCode).toBe(200);
        expect(mockSchedulerJobRemove).toHaveBeenCalledTimes(1);
        expect(stopRes.body).toEqual({
            success: true,
            message: "Queued queue cleaner job cancelled",
            status: {
                running: false,
                queued: false,
                state: "idle",
                jobId: null,
                workerOwned: true,
            },
        });

        mockRedisClient.keys.mockResolvedValue([
            "sess:abc",
            "search:cache:1",
            "discover:cache:2",
        ] as any);
        const clearReq = { user: { id: "user-1" } } as any;
        const clearRes = createRes();
        await clearCachesHandler(clearReq, clearRes);
        expect(clearRes.statusCode).toBe(200);
        expect(clearRes.body.clearedKeys).toBe(2);
        expect(mockRedisClient.del).toHaveBeenCalledTimes(2);
        expect(mockNotificationService.notifySystem).toHaveBeenCalledWith(
            "user-1",
            "Caches Cleared",
            "Successfully cleared 2 cache entries",
        );
    });

    it("sanitizes queue cleaner enqueue failures while logging raw detail", async () => {
        const queueError = new Error("redis://secret@queue unavailable");
        mockSchedulerQueueAdd.mockRejectedValueOnce(queueError);
        const req = { user: { id: "user-1" } } as any;
        const res = createRes();
        await queueStartHandler(req, res);
        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to start queue cleaner" });
        expect(JSON.stringify(res.body)).not.toContain("redis://secret");
        expect(mockQueueCleanerLogError).toHaveBeenCalledWith(
            "Failed to enqueue queue cleaner worker job",
            queueError,
        );
    });

    it("refuses to interrupt an active claimed queue cleaner job", async () => {
        mockSchedulerQueueGetJob.mockResolvedValueOnce(mockSchedulerJob);
        mockSchedulerJobGetState.mockResolvedValueOnce("active");
        const req = { user: { id: "user-1" } } as any;
        const res = createRes();

        await queueStopHandler(req, res);

        expect(res.statusCode).toBe(409);
        expect(res.body).toEqual({
            error: "Queue cleaner job is already active",
        });
        expect(mockSchedulerJobRemove).not.toHaveBeenCalled();
    });

    it("sanitizes queue cleaner status and cancellation failures", async () => {
        const statusError = new Error("redis://status-secret@queue");
        mockSchedulerQueueGetJob.mockRejectedValueOnce(statusError);
        const statusRes = createRes();

        await queueStatusHandler({ user: { id: "user-1" } } as any, statusRes);

        expect(statusRes.statusCode).toBe(500);
        expect(statusRes.body).toEqual({
            error: "Failed to get queue cleaner status",
        });
        expect(JSON.stringify(statusRes.body)).not.toContain("status-secret");
        expect(mockQueueCleanerLogError).toHaveBeenCalledWith(
            "Failed to read queue cleaner worker status",
            statusError,
        );

        const cancellationError = new Error("redis://stop-secret@queue");
        mockSchedulerQueueGetJob.mockResolvedValueOnce(mockSchedulerJob);
        mockSchedulerJobGetState.mockResolvedValueOnce("waiting");
        mockSchedulerJobRemove.mockRejectedValueOnce(cancellationError);
        const stopRes = createRes();

        await queueStopHandler({ user: { id: "user-1" } } as any, stopRes);

        expect(stopRes.statusCode).toBe(500);
        expect(stopRes.body).toEqual({ error: "Failed to stop queue cleaner" });
        expect(JSON.stringify(stopRes.body)).not.toContain("stop-secret");
        expect(mockQueueCleanerLogError).toHaveBeenCalledWith(
            "Failed to cancel queued queue cleaner worker job",
            cancellationError,
        );
    });

    it("handles cache clear when no non-session keys exist", async () => {
        mockRedisClient.keys.mockResolvedValue(["sess:a", "sess:b"] as any);
        const req = { user: { id: "user-1" } } as any;
        const res = createRes();
        await clearCachesHandler(req, res);
        expect(res.statusCode).toBe(200);
        expect(res.body.clearedKeys).toBe(0);
        expect(mockRedisClient.del).not.toHaveBeenCalled();
    });
}
