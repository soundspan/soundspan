jest.mock("../../middleware/auth", () => ({
    requireAuth: (_req: any, _res: any, next: () => void) => next(),
    requireAuthOrToken: (_req: any, _res: any, next: () => void) => next(),
}));

jest.mock("../../utils/logger", () => ({
    logger: {
        child: jest.fn(() => jest.requireMock("../../utils/logger").logger),
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    },
}));

const tidalStreamingService = {
    isEnabled: jest.fn(),
    isAvailable: jest.fn(),
    getAuthStatus: jest.fn(),
    checkSidecarAuthStatus: jest.fn(),
    getUserPreferredQuality: jest.fn(),
    initiateDeviceAuth: jest.fn(),
    pollDeviceAuth: jest.fn(),
    restoreOAuth: jest.fn(),
    clearAuth: jest.fn(),
    search: jest.fn(),
    findMatchForTrack: jest.fn(),
    findMatchesForAlbum: jest.fn(),
    getStreamInfo: jest.fn(),
    getStreamProxy: jest.fn(),
};
jest.mock("../../services/tidalStreaming", () => ({
    tidalStreamingService,
}));

const prisma = {
    systemSettings: { findUnique: async () => null },
    userSettings: {
        findUnique: jest.fn(),
        upsert: jest.fn(),
        update: jest.fn(),
    },
};
jest.mock("../../utils/db", () => ({
    prisma,
}));

const mockEncrypt = jest.fn((value: string) => `enc:${value}`);
const mockDecrypt = jest.fn((value: string) =>
    typeof value === "string" && value.startsWith("enc:")
        ? value.slice(4)
        : value,
);
jest.mock("../../utils/encryption", () => ({
    encrypt: mockEncrypt,
    decrypt: mockDecrypt,
}));

import { logger } from "../../utils/logger";
import { InvalidTidalTokenResponse } from "../../services/tidalDeviceAuth";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import express from "express";
import request from "supertest";
jest.mock("../../config", () => ({ config: { nodeEnv: "test" } }));
import router from "../tidalStreaming";

function getRouteLayer(
    path: string,
    method: "get" | "post" | "put" | "delete",
) {
    const layer = (router as any).stack.find(
        (entry: any) =>
            entry.route?.path === path && entry.route?.methods?.[method],
    );
    if (!layer)
        throw new Error(`${method.toUpperCase()} route not found: ${path}`);
    return layer;
}

function getLastHandler(
    path: string,
    method: "get" | "post" | "put" | "delete",
) {
    const layer = getRouteLayer(path, method);
    return layer.route.stack[layer.route.stack.length - 1].handle;
}

function barrier() {
    let resolve!: () => void;
    const promise = new Promise<void>((complete) => {
        resolve = complete;
    });
    return { promise, resolve };
}

function createRes() {
    const headers: Record<string, string> = {};
    const res: any = {
        statusCode: 200,
        body: undefined as unknown,
        headersSent: false,
        headers,
        status: jest.fn(function (code: number) {
            res.statusCode = code;
            return res;
        }),
        json: jest.fn(function (payload: unknown) {
            res.body = payload;
            res.headersSent = true;
            return res;
        }),
        setHeader: jest.fn(function (key: string, value: string) {
            headers[key] = value;
            return res;
        }),
        end: jest.fn(),
        removeHeader: jest.fn(function (key: string) {
            delete headers[key];
        }),
        on: jest.fn(),
    };
    return res;
}

function listenerRouter(id: string) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = { id, username: "tester", role: "user" };
        next();
    });
    app.use(router);
    return request(app);
}

function delayedAccess() {
    const entered = barrier();
    const release = barrier();
    tidalStreamingService.isEnabled.mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        return true;
    });
    return { entered: entered.promise, resume: release.resolve };
}

function testGrant() {
    return {
        oauthJson: JSON.stringify({
            access_token: "fixture",
            refresh_token: "fixture",
        }),
    };
}

async function delayedReplacement(
    id: string,
    submit: (app: ReturnType<typeof listenerRouter>) => request.Test,
) {
    const app = listenerRouter(id);
    const check = delayedAccess();
    const pending = submit(app)
        .timeout(3500)
        .then((res) => res);
    await check.entered;
    const saved = await app
        .post("/auth/save-token")
        .send(testGrant())
        .timeout(2000)
        .then((res) => res)
        .finally(check.resume);
    expect(saved.body).toEqual({ success: true });
    return pending;
}

function testAccessOrder() {
    it.each([
        ["/auth/save-token", testGrant(), { success: false }],
        [
            "/auth/device-code/poll",
            { deviceCode: "pending" },
            { status: "error" },
        ],
        ["/search", { query: "test" }, { error: "Not authenticated to TIDAL" }],
    ] as const)(
        "retires %s during a delayed enablement check before a disconnect",
        async (path, body, expected) => {
            const app = listenerRouter("before-clear-" + path);
            const check = delayedAccess();
            const pending = app
                .post(path)
                .send(body)
                .timeout(3500)
                .then((res) => res);
            await check.entered;
            const cleared = await app
                .post("/auth/clear")
                .timeout(2000)
                .then((res) => res)
                .finally(check.resume);
            expect(cleared.status).toBe(200);
            const reply = await pending;
            expect(reply.body).toMatchObject(expected);
            expect(prisma.userSettings.upsert).not.toHaveBeenCalled();
            expect(tidalStreamingService.pollDeviceAuth).not.toHaveBeenCalled();
            expect(tidalStreamingService.search).not.toHaveBeenCalled();
        },
    );

    it("rejects a private read that waits through a completed replacement", async () => {
        const reply = await delayedReplacement("before-save", (app) =>
            app.get("/stream-info/9"),
        );
        expect(reply.status).toBe(401);
        expect(tidalStreamingService.getStreamInfo).not.toHaveBeenCalled();
    });

    it("rejects an earlier manual sign-in delayed through a completed replacement", async () => {
        const reply = await delayedReplacement("earlier-manual", (app) =>
            app.post("/auth/save-token").send(testGrant()),
        );
        expect(reply.body).toEqual({ success: false });
        expect(prisma.userSettings.upsert).toHaveBeenCalledTimes(1);
    });
}

describe("tidal streaming route runtime", () => {
    describe("enablement and sign-in ordering", testAccessOrder);
    const statusHandler = getLastHandler("/status", "get");
    const deviceCodeHandler = getLastHandler("/auth/device-code", "post");
    const pollHandler = getLastHandler("/auth/device-code/poll", "post");
    const saveTokenHandler = getLastHandler("/auth/save-token", "post");
    const clearAuthHandler = getLastHandler("/auth/clear", "post");
    const searchHandler = getLastHandler("/search", "post");
    const matchHandler = getLastHandler("/match", "post");
    const matchBatchHandler = getLastHandler("/match-batch", "post");
    const streamInfoHandler = getLastHandler("/stream-info/:trackId", "get");
    const streamHandler = getLastHandler("/stream/:trackId", "get");

    beforeEach(() => {
        jest.clearAllMocks();

        tidalStreamingService.isEnabled.mockResolvedValue(true);
        tidalStreamingService.isAvailable.mockResolvedValue(true);
        tidalStreamingService.getUserPreferredQuality.mockResolvedValue(
            "LOSSLESS",
        );
        tidalStreamingService.getAuthStatus.mockResolvedValue({
            authenticated: true,
            credentialsConfigured: true,
        });
        tidalStreamingService.initiateDeviceAuth.mockResolvedValue({
            device_code: "device-code",
            user_code: "user-code",
            verification_uri: "https://verify",
            verification_uri_complete: "https://verify/complete",
            expires_in: 600,
            interval: 5,
        });
        tidalStreamingService.pollDeviceAuth.mockResolvedValue(null);
        tidalStreamingService.restoreOAuth.mockResolvedValue(true);
        tidalStreamingService.clearAuth.mockResolvedValue(undefined);
        tidalStreamingService.search.mockResolvedValue({ tracks: [] });
        tidalStreamingService.findMatchForTrack.mockResolvedValue({
            id: 123,
            score: 0.98,
        });
        tidalStreamingService.findMatchesForAlbum.mockResolvedValue([
            { id: 1 },
            { id: 2 },
        ]);
        tidalStreamingService.getStreamInfo.mockResolvedValue({
            codec: "AAC",
            bitrate: 320,
        });
        tidalStreamingService.getStreamProxy.mockResolvedValue({
            status: 206,
            headers: {
                "content-type": "audio/aac",
                "content-range": "bytes 0-100/200",
            },
            data: {
                on: jest.fn(),
                pipe: jest.fn(),
            },
        });

        prisma.userSettings.findUnique.mockResolvedValue({
            userId: "u1",
            tidalOAuthJson: 'enc:{"access_token":"abc"}',
            tidalStreamingQuality: "LOSSLESS",
        });
        prisma.userSettings.upsert.mockResolvedValue({});
        prisma.userSettings.update.mockResolvedValue({});

        // Sidecar reports an existing in-memory session by default (F31: this
        // now flows through the authenticated tidalStreaming client).
        tidalStreamingService.checkSidecarAuthStatus.mockResolvedValue(true);
    });

    it("reports status and handles status errors", async () => {
        const req = { user: { id: "u1" } } as any;
        const res = createRes();
        await statusHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            enabled: true,
            available: true,
            authenticated: true,
            credentialsConfigured: true,
            sharedAccount: false,
        });
        // Fifth call site (F31): the sidecar session probe goes through the
        // authenticated service client, not a bare axios.get.
        expect(
            tidalStreamingService.checkSidecarAuthStatus,
        ).toHaveBeenCalledWith("u1", 'enc:{"access_token":"abc"}');

        tidalStreamingService.getAuthStatus.mockRejectedValueOnce(
            new Error("status failed"),
        );
        const errRes = createRes();
        await statusHandler(req, errRes);
        expect(errRes.statusCode).toBe(500);
    });

    it("restores user oauth during status checks when sidecar session is missing", async () => {
        tidalStreamingService.checkSidecarAuthStatus.mockResolvedValueOnce(
            false,
        );
        prisma.userSettings.findUnique.mockResolvedValueOnce({
            userId: "u1",
            tidalOAuthJson: 'enc:{"access_token":"abc"}',
            tidalStreamingQuality: "LOSSLESS",
        });

        const req = { user: { id: "u1" } } as any;
        const res = createRes();
        await statusHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            enabled: true,
            available: true,
            authenticated: true,
            credentialsConfigured: true,
            sharedAccount: false,
        });
        expect(tidalStreamingService.restoreOAuth).toHaveBeenCalledWith(
            "u1",
            'enc:{"access_token":"abc"}',
        );
    });

    it("coalesces concurrent missing-oauth lookups and preserves the unauthorized response", async () => {
        const lookup = barrier();
        const started = barrier();
        prisma.userSettings.findUnique.mockImplementationOnce(async () => {
            started.resolve();
            await lookup.promise;
            return null;
        });
        const req = {
            user: { id: "concurrent-no-oauth" },
            body: { query: "hello" },
        };
        const firstRes = createRes();
        const secondRes = createRes();

        const firstRequest = searchHandler(req, firstRes);
        const secondRequest = searchHandler(req, secondRes);
        await started.promise;
        expect(prisma.userSettings.findUnique).toHaveBeenCalledTimes(1);
        lookup.resolve();
        await Promise.all([firstRequest, secondRequest]);

        expect(prisma.userSettings.findUnique).toHaveBeenCalledTimes(1);
        expect(
            tidalStreamingService.checkSidecarAuthStatus,
        ).not.toHaveBeenCalled();
        expect(firstRes.statusCode).toBe(401);
        expect(secondRes.statusCode).toBe(401);
        expect(firstRes.body).toEqual({ error: "Not authenticated to TIDAL" });
        expect(secondRes.body).toEqual(firstRes.body);
    });

    it("keeps logout authoritative when a lazy oauth restore finishes late", async () => {
        let sidecarAuthenticated = false;
        let resolveRestore!: () => void;
        let markRestoreStarted!: () => void;
        const restoreStarted = new Promise<void>((resolve) => {
            markRestoreStarted = resolve;
        });
        const restoreGate = new Promise<void>((resolve) => {
            resolveRestore = resolve;
        });
        tidalStreamingService.checkSidecarAuthStatus.mockResolvedValueOnce(
            false,
        );
        tidalStreamingService.restoreOAuth.mockImplementationOnce(async () => {
            markRestoreStarted();
            await restoreGate;
            sidecarAuthenticated = true;
            return true;
        });
        tidalStreamingService.clearAuth.mockImplementation(async () => {
            sidecarAuthenticated = false;
        });
        const userId = "logout-restore-race";
        const searchRes = createRes();
        const clearRes = createRes();

        const searchRequest = searchHandler(
            { user: { id: userId }, body: { query: "hello" } } as any,
            searchRes,
        );
        await restoreStarted;
        const clearRequest = clearAuthHandler(
            { user: { id: userId } } as any,
            clearRes,
        );
        resolveRestore();
        await Promise.all([searchRequest, clearRequest]);

        expect(searchRes.statusCode).toBe(401);
        expect(searchRes.body).toEqual({ error: "Not authenticated to TIDAL" });
        expect(clearRes.body).toEqual({ success: true });
        expect(sidecarAuthenticated).toBe(false);
        expect(tidalStreamingService.search).not.toHaveBeenCalled();
    });

    it("does not persist a device poll that becomes stale before completion", async () => {
        let sidecarAuthenticated = false;
        let resolvePoll!: () => void;
        let markPollStarted!: () => void;
        const pollStarted = new Promise<void>((resolve) => {
            markPollStarted = resolve;
        });
        const pollGate = new Promise<void>((resolve) => {
            resolvePoll = resolve;
        });
        tidalStreamingService.pollDeviceAuth.mockImplementationOnce(
            async () => {
                markPollStarted();
                await pollGate;
                return {
                    access_token: "stale-access",
                    refresh_token: "stale-refresh",
                    user_id: "stale-user",
                    country_code: "US",
                    username: "stale-name",
                };
            },
        );
        tidalStreamingService.restoreOAuth.mockImplementation(async () => {
            sidecarAuthenticated = true;
            return true;
        });
        tidalStreamingService.clearAuth.mockImplementation(async () => {
            sidecarAuthenticated = false;
        });
        const userId = "logout-poll-race";
        const pollRes = createRes();
        const clearRes = createRes();

        const pollRequest = pollHandler(
            {
                user: { id: userId },
                body: { deviceCode: "device-code" },
            } as any,
            pollRes,
        );
        await pollStarted;
        const clearRequest = clearAuthHandler(
            { user: { id: userId } } as any,
            clearRes,
        );
        resolvePoll();
        await Promise.all([pollRequest, clearRequest]);

        expect(pollRes.body).toEqual({
            status: "error",
            error: "TIDAL connection failed",
        });
        expect(clearRes.body).toEqual({ success: true });
        expect(prisma.userSettings.upsert).not.toHaveBeenCalled();
        expect(tidalStreamingService.restoreOAuth).not.toHaveBeenCalled();
        expect(sidecarAuthenticated).toBe(false);
    });

    it("does not persist a manual token save whose generation is stale", async () => {
        const userId = "logout-save-race";
        const saveRes = createRes();
        const clearRes = createRes();

        const saveRequest = saveTokenHandler(
            {
                user: { id: userId },
                body: {
                    oauthJson:
                        '{"access_token":"stale","refresh_token":"refresh"}',
                },
            } as any,
            saveRes,
        );
        const clearRequest = clearAuthHandler(
            { user: { id: userId } } as any,
            clearRes,
        );
        await Promise.all([saveRequest, clearRequest]);

        expect(saveRes.body).toEqual({ success: false });
        expect(clearRes.body).toEqual({ success: true });
        expect(prisma.userSettings.upsert).not.toHaveBeenCalled();
        expect(tidalStreamingService.restoreOAuth).not.toHaveBeenCalled();
    });

    it("evaluates the tidal-enabled middleware for 404, 503, and success", async () => {
        const layer = getRouteLayer("/auth/device-code", "post");
        const middleware = layer.route.stack[1].handle;
        const req = {} as any;
        const res = createRes();
        const next = jest.fn();

        tidalStreamingService.isEnabled.mockResolvedValueOnce(false);
        await middleware(req, res, next);
        expect(res.statusCode).toBe(404);
        expect(next).not.toHaveBeenCalled();

        const resUnavailable = createRes();
        tidalStreamingService.isEnabled.mockResolvedValueOnce(true);
        tidalStreamingService.isAvailable.mockResolvedValueOnce(false);
        await middleware(req, resUnavailable, next);
        expect(resUnavailable.statusCode).toBe(503);

        const resOk = createRes();
        tidalStreamingService.isEnabled.mockResolvedValueOnce(true);
        tidalStreamingService.isAvailable.mockResolvedValueOnce(true);
        await middleware(req, resOk, next);
        expect(next).toHaveBeenCalled();
    });

    describe("TIDAL credential changes", () => {
        it("polls device auth with validation, pending, and success branches", async () => {
            const invalidReq = { user: { id: "u1" }, body: {} } as any;
            const invalidRes = createRes();
            await pollHandler(invalidReq, invalidRes);
            expect(invalidRes.statusCode).toBe(400);

            tidalStreamingService.pollDeviceAuth.mockResolvedValueOnce(null);
            const pendingReq = {
                user: { id: "u1" },
                body: { deviceCode: "device-code" },
            } as any;
            const pendingRes = createRes();
            await pollHandler(pendingReq, pendingRes);
            expect(pendingRes.statusCode).toBe(200);
            expect(pendingRes.body).toEqual({ status: "pending" });

            tidalStreamingService.pollDeviceAuth.mockResolvedValueOnce({
                access_token: "access",
                refresh_token: "refresh",
                user_id: "tidal-user",
                country_code: "US",
                username: "tidal-user-name",
            });
            const successReq = {
                user: { id: "u1" },
                body: { deviceCode: "device-code" },
            } as any;
            const successRes = createRes();
            await pollHandler(successReq, successRes);

            expect(successRes.statusCode).toBe(200);
            expect(successRes.body).toEqual({
                status: "success",
                username: "tidal-user-name",
                country_code: "US",
            });
            expect(prisma.userSettings.upsert).toHaveBeenCalled();
            expect(tidalStreamingService.restoreOAuth).toHaveBeenCalled();
        });

        it("returns the slowdown signal without changing the listener", async () => {
            tidalStreamingService.pollDeviceAuth.mockResolvedValueOnce(
                "slow_down",
            );
            const res = createRes();
            await pollHandler(
                { user: { id: "listener" }, body: { deviceCode: "code" } },
                res,
            );
            expect(res.statusCode).toBe(200);
            expect(res.body).toEqual({ status: "pending", slowDown: true });
            expect(prisma.userSettings.upsert).not.toHaveBeenCalled();
            expect(tidalStreamingService.clearAuth).not.toHaveBeenCalled();
        });

        it("terminates the poll on malformed successful exchanges", async () => {
            tidalStreamingService.pollDeviceAuth.mockRejectedValueOnce(
                new InvalidTidalTokenResponse(),
            );
            const res = createRes();
            await pollHandler(
                { user: { id: "listener" }, body: { deviceCode: "code" } },
                res,
            );
            expect(res.statusCode).toBe(200);
            expect(res.body).toEqual({
                status: "error",
                error: "TIDAL connection failed",
            });
            expect(prisma.userSettings.upsert).not.toHaveBeenCalled();
            expect(tidalStreamingService.clearAuth).not.toHaveBeenCalled();
        });

        it("sanitizes device auth poll failures", async () => {
            const req = {
                user: { id: "u1" },
                body: { deviceCode: "device-code" },
            } as any;

            tidalStreamingService.pollDeviceAuth.mockRejectedValueOnce(
                new Error("connect ECONNREFUSED 10.0.0.5:9999"),
            );
            const errorRes = createRes();
            await pollHandler(req, errorRes);

            expect(errorRes.statusCode).toBe(500);
            expect(errorRes.body).toEqual({
                status: "error",
                error: "Device-code poll failed",
            });
            expect(JSON.stringify(errorRes.body)).not.toContain("ECONNREFUSED");

            tidalStreamingService.pollDeviceAuth.mockRejectedValueOnce(
                "string-failure",
            );
            const stringErrorRes = createRes();
            await expect(
                pollHandler(req, stringErrorRes),
            ).resolves.toBeUndefined();
            expect(stringErrorRes.statusCode).toBe(500);
            expect(stringErrorRes.body).toEqual({
                status: "error",
                error: "Device-code poll failed",
            });
        });

        it.each([
            "",
            " ",
            "{",
            "null",
            "[]",
            "{}",
            '{"access_token":42,"refresh_token":"r"}',
            '{"access_token":"a"}',
        ])(
            "rejects malformed manual credentials before storage",
            async (oauthJson) => {
                const res = createRes();
                await saveTokenHandler(
                    { user: { id: "u1" }, body: { oauthJson } },
                    res,
                );
                expect(res.statusCode).toBe(400);
                expect(res.body).toEqual({
                    error: "Invalid TIDAL credentials",
                });
                expect(mockEncrypt).not.toHaveBeenCalled();
                expect(prisma.userSettings.upsert).not.toHaveBeenCalled();
                expect(
                    tidalStreamingService.restoreOAuth,
                ).not.toHaveBeenCalled();
            },
        );

        it.each(["", "   "])(
            "rejects blank device codes",
            async (deviceCode) => {
                const res = createRes();
                await pollHandler(
                    { user: { id: "u1" }, body: { deviceCode } },
                    res,
                );
                expect(res.statusCode).toBe(400);
                expect(
                    tidalStreamingService.pollDeviceAuth,
                ).not.toHaveBeenCalled();
            },
        );

        const saveCredential = async (id: string, token: string) => {
            const res = createRes();
            const oauthJson = JSON.stringify({
                access_token: token,
                refresh_token: "refresh",
            });
            await saveTokenHandler({ user: { id }, body: { oauthJson } }, res);
            return res;
        };

        it("a second disconnect retires a manual save queued during the first", async () => {
            const id = "double-disconnect";
            const entered = barrier();
            const release = barrier();
            prisma.userSettings.update.mockImplementationOnce(async () => {
                entered.resolve();
                await release.promise;
            });
            const first = clearAuthHandler({ user: { id } }, createRes());
            await entered.promise;
            const queued = saveCredential(id, "retired");
            const second = clearAuthHandler({ user: { id } }, createRes());
            release.resolve();
            const [, response] = await Promise.all([first, queued, second]);
            expect(response.body).toEqual({ success: false });
            expect(prisma.userSettings.update).toHaveBeenCalledTimes(1);
            expect(prisma.userSettings.upsert).not.toHaveBeenCalled();
            expect(tidalStreamingService.restoreOAuth).not.toHaveBeenCalled();
        });

        it("applies a later successful device grant after an earlier grant finishes first", async () => {
            const release = barrier();
            const id = "ordered-device";
            tidalStreamingService.pollDeviceAuth.mockImplementation(
                async (device: string) => {
                    if (device === "later") await release.promise;
                    return {
                        access_token: device,
                        refresh_token: "fixture",
                        user_id: device,
                        country_code: "US",
                        username: device,
                    };
                },
            );
            const poll = async (deviceCode: string) => {
                const res = createRes();
                await pollHandler({ user: { id }, body: { deviceCode } }, res);
                return res.body;
            };
            const first = poll("earlier");
            const later = poll("later");
            const accepted = await first;
            release.resolve();
            expect(accepted.status).toBe("success");
            expect(await later).toMatchObject({
                status: "success",
                username: "later",
            });
            expect(prisma.userSettings.upsert).toHaveBeenCalledTimes(2);
            expect(
                tidalStreamingService.restoreOAuth.mock.lastCall?.[1],
            ).toContain("later");
        });

        it("a pending poll cannot displace a successful sign-in", async () => {
            const id = "pending-device";
            const save = saveCredential(id, "accepted");
            const pending = createRes();
            await pollHandler(
                { user: { id }, body: { deviceCode: "pending" } },
                pending,
            );
            expect(pending.body).toEqual({ status: "pending" });
            expect((await save).body).toEqual({ success: true });
            expect(prisma.userSettings.upsert).toHaveBeenCalledTimes(1);
        });

        it("ignores a late positive connection check after disconnect", async () => {
            const id = "late-status";
            const entered = barrier();
            const release = barrier();
            tidalStreamingService.getAuthStatus.mockImplementationOnce(
                async () => {
                    entered.resolve();
                    await release.promise;
                    return { authenticated: true, credentialsConfigured: true };
                },
            );
            const res = createRes();
            const pending = statusHandler({ user: { id } }, res);
            await entered.promise;
            await clearAuthHandler({ user: { id } }, createRes());
            release.resolve();
            await pending;
            expect(res.body).toMatchObject({
                authenticated: false,
                credentialsConfigured: false,
            });
            expect(
                tidalStreamingService.checkSidecarAuthStatus,
            ).not.toHaveBeenCalled();
        });

        it("accepts the latest of two manual saves in the same turn", async () => {
            const requests = [
                saveCredential("quick-saves", "first"),
                saveCredential("quick-saves", "second"),
            ];
            const [first, second] = await Promise.all(requests);
            expect(first.body).toEqual({ success: false });
            expect(second.body).toEqual({ success: true });
            expect(tidalStreamingService.restoreOAuth).toHaveBeenCalledTimes(1);
            expect(
                tidalStreamingService.restoreOAuth.mock.lastCall?.[1],
            ).toContain("second");
        });

        it("drains a save on disconnect before a new account can restore", async () => {
            const id = "drain-save";
            const started = barrier();
            const release = barrier();
            const order: string[] = [];
            tidalStreamingService.clearAuth.mockImplementation(async () => {
                order.push("clear");
            });
            tidalStreamingService.restoreOAuth
                .mockImplementationOnce(async () => {
                    started.resolve();
                    await release.promise;
                    order.push("retired");
                    return true;
                })
                .mockImplementationOnce(async () => {
                    order.push("active");
                    return true;
                });
            const first = saveCredential(id, "first");
            await started.promise;
            const result = createRes();
            const cleared = clearAuthHandler({ user: { id } }, result);
            const second = saveCredential(id, "second");
            release.resolve();
            const [before, after] = await Promise.all([first, second, cleared]);
            expect(before.body).toEqual({ success: false });
            expect(after.body).toEqual({ success: true });
            expect(result.body).toEqual({ success: true });
            expect(order).toEqual([
                "clear",
                "retired",
                "clear",
                "clear",
                "active",
            ]);
            expect(prisma.userSettings.update).toHaveBeenCalledTimes(1);
        });

        it("cannot reuse the previous account after a failed replacement", async () => {
            const id = "failed-replacement";
            let stored: string | null = null;
            let active: string | null = null;
            prisma.userSettings.findUnique.mockImplementation(async () => ({
                tidalOAuthJson: stored,
            }));
            prisma.userSettings.upsert.mockImplementation(
                async ({ update }) => {
                    stored = update.tidalOAuthJson;
                },
            );
            tidalStreamingService.clearAuth.mockImplementation(async () => {
                active = null;
            });
            tidalStreamingService.checkSidecarAuthStatus.mockImplementation(
                async () => active !== null,
            );
            tidalStreamingService.restoreOAuth.mockImplementation(
                async (_id: string, value: string) => {
                    if (value.includes("replacement")) return false;
                    active = value;
                    return true;
                },
            );
            expect((await saveCredential(id, "original")).body).toEqual({
                success: true,
            });
            expect((await saveCredential(id, "replacement")).statusCode).toBe(
                500,
            );
            const status = createRes();
            await statusHandler({ user: { id } }, status);
            expect(status.body.authenticated).toBe(false);
            const search = createRes();
            await searchHandler(
                { user: { id }, body: { query: "song" } },
                search,
            );
            expect(search.statusCode).toBe(401);
            expect(tidalStreamingService.search).not.toHaveBeenCalled();
            expect(stored).toContain("replacement");
            expect(tidalStreamingService.restoreOAuth).toHaveBeenLastCalledWith(
                id,
                stored,
            );
        });

        it("leaves the original credential intact if the previous session cannot retire", async () => {
            tidalStreamingService.clearAuth.mockRejectedValueOnce(
                new Error("unavailable"),
            );
            const result = await saveCredential(
                "failed-retirement",
                "replacement",
            );
            expect(result.statusCode).toBe(500);
            expect(prisma.userSettings.upsert).not.toHaveBeenCalled();
            expect(tidalStreamingService.restoreOAuth).not.toHaveBeenCalled();
        });

        it.each(["upsert", "restore"])(
            "only confirms the latest save during a delayed %s",
            async (stage) => {
                const id = "save-" + stage;
                const started = barrier();
                const release = barrier();
                const delay = async () => {
                    started.resolve();
                    await release.promise;
                    return true;
                };
                if (stage === "upsert")
                    prisma.userSettings.upsert.mockImplementationOnce(delay);
                else
                    tidalStreamingService.restoreOAuth.mockImplementationOnce(
                        delay,
                    );
                const old = saveCredential(id, "original");
                await started.promise;
                const latest = saveCredential(id, "replacement");
                // The newer save must pass its access check before the old one ends.
                await new Promise((resolve) => setImmediate(resolve));
                release.resolve();
                const [a, b] = await Promise.all([old, latest]);
                expect(a.body).toEqual({ success: false });
                expect(b.body).toEqual({ success: true });
                expect(
                    tidalStreamingService.restoreOAuth.mock.lastCall?.[1],
                ).toContain("replacement");
                expect(prisma.userSettings.update).not.toHaveBeenCalled();
            },
        );

        it("does not let a late poll replace the next successful manual sign-in", async () => {
            const id = "late-device";
            const started = barrier();
            const release = barrier();
            tidalStreamingService.pollDeviceAuth.mockImplementationOnce(
                async () => {
                    started.resolve();
                    await release.promise;
                    return {
                        access_token: "from-poll",
                        refresh_token: "refresh",
                        user_id: "old",
                        country_code: "US",
                    };
                },
            );
            const pollRes = createRes();
            const request = pollHandler(
                { user: { id }, body: { deviceCode: "code" } },
                pollRes,
            );
            await started.promise;
            const latest = await saveCredential(id, "replacement");
            release.resolve();
            await request;
            expect(latest.body).toEqual({ success: true });
            expect(pollRes.body).toEqual({
                status: "error",
                error: "TIDAL connection failed",
            });
            expect(prisma.userSettings.upsert).toHaveBeenCalledTimes(1);
            expect(tidalStreamingService.restoreOAuth).toHaveBeenCalledTimes(1);
        });

        it("rejects a positive sidecar probe when the listener no longer has a stored connection", async () => {
            prisma.userSettings.findUnique.mockResolvedValue(null);
            const res = createRes();
            await searchHandler(
                { user: { id: "signed-out" }, body: { query: "track" } },
                res,
            );
            expect(res.statusCode).toBe(401);
            expect(tidalStreamingService.search).not.toHaveBeenCalled();
        });

        it("does not confirm a save when the sidecar declines the restore", async () => {
            const res = createRes();
            tidalStreamingService.restoreOAuth.mockResolvedValueOnce(false);
            await saveTokenHandler(
                {
                    user: { id: "u1" },
                    body: {
                        oauthJson: '{"access_token":"a","refresh_token":"r"}',
                    },
                },
                res,
            );
            expect(res.statusCode).toBe(500);
            expect(res.body).toEqual({ error: "Failed to save TIDAL token" });
            expect(tidalStreamingService.restoreOAuth).toHaveBeenCalledTimes(1);
        });

        it("reports failure instead of polling a consumed device code after restore fails", async () => {
            const res = createRes();
            tidalStreamingService.pollDeviceAuth.mockResolvedValueOnce({
                access_token: "a",
                refresh_token: "r",
                user_id: "123",
                country_code: "US",
            });
            tidalStreamingService.restoreOAuth.mockResolvedValueOnce(false);
            await pollHandler(
                { user: { id: "u1" }, body: { deviceCode: "code" } },
                res,
            );
            expect(res.statusCode).toBe(200);
            expect(res.body).toEqual({
                status: "error",
                error: "TIDAL connection failed",
            });
            expect(tidalStreamingService.restoreOAuth).toHaveBeenCalledTimes(1);
        });

        it("keeps a failed sidecar clear from authorizing a disconnected listener", async () => {
            const res = createRes();
            tidalStreamingService.getAuthStatus.mockResolvedValueOnce({
                authenticated: false,
                credentialsConfigured: false,
            });
            prisma.userSettings.findUnique.mockResolvedValue(null);
            await statusHandler({ user: { id: "u1" } }, res);
            expect(res.body).toMatchObject({
                authenticated: false,
                credentialsConfigured: false,
            });
            expect(tidalStreamingService.restoreOAuth).not.toHaveBeenCalled();
            expect(
                tidalStreamingService.checkSidecarAuthStatus,
            ).not.toHaveBeenCalled();
        });

        it("keeps credential and provider errors out of the auth logs", async () => {
            const failed = new Error("private-marker");
            const req = {
                user: { id: "u1" },
                body: {
                    deviceCode: "code",
                    oauthJson: '{"access_token":"a","refresh_token":"r"}',
                },
            };
            tidalStreamingService.getAuthStatus.mockRejectedValueOnce(failed);
            tidalStreamingService.initiateDeviceAuth.mockRejectedValueOnce(
                failed,
            );
            tidalStreamingService.pollDeviceAuth.mockRejectedValueOnce(failed);
            tidalStreamingService.restoreOAuth.mockRejectedValueOnce(failed);
            tidalStreamingService.clearAuth
                .mockResolvedValueOnce(undefined)
                .mockRejectedValueOnce(failed);
            for (const handler of [
                statusHandler,
                deviceCodeHandler,
                pollHandler,
                saveTokenHandler,
                clearAuthHandler,
            ]) {
                const res = createRes();
                await handler(req, res);
                expect(res.statusCode).toBe(500);
                expect(JSON.stringify(res.body)).not.toContain(
                    "private-marker",
                );
            }
            const calls = jest.mocked(logger.error).mock.calls;
            expect(calls).toHaveLength(5);
            expect(
                calls.every(
                    (args) => args.length === 1 && typeof args[0] === "string",
                ),
            ).toBe(true);
            expect(JSON.stringify(calls)).not.toContain("private-marker");
        });

        it("saves and clears auth tokens", async () => {
            const invalidSaveReq = { user: { id: "u1" }, body: {} } as any;
            const invalidSaveRes = createRes();
            await saveTokenHandler(invalidSaveReq, invalidSaveRes);
            expect(invalidSaveRes.statusCode).toBe(400);

            const saveReq = {
                user: { id: "u1" },
                body: {
                    oauthJson: '{"access_token":"x","refresh_token":"refresh"}',
                },
            } as any;
            const saveRes = createRes();
            await saveTokenHandler(saveReq, saveRes);
            expect(saveRes.statusCode).toBe(200);
            expect(saveRes.body).toEqual({ success: true });
            expect(prisma.userSettings.upsert).toHaveBeenCalled();

            const clearReq = { user: { id: "u1" } } as any;
            const clearRes = createRes();
            await clearAuthHandler(clearReq, clearRes);
            expect(clearRes.statusCode).toBe(200);
            expect(clearRes.body).toEqual({ success: true });
            expect(prisma.userSettings.update).toHaveBeenCalledWith({
                where: { userId: "u1" },
                data: { tidalOAuthJson: null },
            });
        });
    });

    it("returns 503 for a stream-info transport deadline during an outage", async () => {
        tidalStreamingService.isAvailable.mockResolvedValueOnce(false);
        tidalStreamingService.getStreamInfo.mockRejectedValueOnce(
            Object.assign(new Error(), { name: "TidalTransportError" }),
        );
        const res = createRes();
        await streamInfoHandler(
            {
                user: { id: "outage" },
                params: { trackId: "1" },
                headers: {},
                query: {},
            },
            res,
        );
        expect(res.statusCode).toBe(503);
        expect(res.body).toEqual({ error: "TIDAL service is not available" });
    });

    const track = { artist: "A", title: "T" };
    it.each([
        [searchHandler, { query: "test" }, tidalStreamingService.search],
        [matchHandler, track, tidalStreamingService.findMatchForTrack],
        [
            matchBatchHandler,
            { tracks: [track] },
            tidalStreamingService.findMatchesForAlbum,
        ],
        [streamInfoHandler, {}, tidalStreamingService.getStreamInfo],
        [streamHandler, {}, tidalStreamingService.getStreamProxy],
    ] as const)(
        "checks availability only after session or transport failure %#",
        async (handler, body, load) => {
            const req = {
                user: { id: "outage" },
                body,
                params: { trackId: "1" },
                headers: {},
                query: {},
            };
            tidalStreamingService.isAvailable.mockResolvedValue(false);
            prisma.userSettings.findUnique.mockResolvedValueOnce(null);
            const down = createRes();
            await handler(req, down);
            expect(down.statusCode).toBe(503);
            expect(down.body).toEqual({
                error: "TIDAL service is not available",
            });
            load.mockRejectedValueOnce({ code: "ECONNREFUSED" });
            const failed = createRes();
            await handler(req, failed);
            expect(failed.statusCode).toBe(503);
            tidalStreamingService.isAvailable.mockResolvedValue(true);
            prisma.userSettings.findUnique.mockResolvedValueOnce(null);
            const up = createRes();
            await handler(req, up);
            expect(up.statusCode).toBe(401);
            expect(tidalStreamingService.isAvailable).toHaveBeenCalledTimes(3);
            tidalStreamingService.isAvailable.mockClear();
            const success = createRes();
            await handler(req, success);
            expect(success.statusCode).toBe(
                handler === streamHandler ? 206 : 200,
            );
            expect(tidalStreamingService.isAvailable).not.toHaveBeenCalled();
        },
    );

    it("requires a valid request and a linked listener for search", async () => {
        tidalStreamingService.isAvailable.mockResolvedValue(false);
        const invalidSearchReq = { user: { id: "u1" }, body: {} } as any;
        const invalidSearchRes = createRes();
        await searchHandler(invalidSearchReq, invalidSearchRes);
        expect(invalidSearchRes.statusCode).toBe(400);

        prisma.userSettings.findUnique.mockResolvedValueOnce(null);
        const noAuthReq = {
            user: { id: "u1" },
            body: { query: "hello" },
        } as any;
        const noAuthRes = createRes();
        await searchHandler(noAuthReq, noAuthRes);
        expect(noAuthRes.statusCode).toBe(503);

        tidalStreamingService.checkSidecarAuthStatus.mockResolvedValueOnce(
            true,
        );
        const okSearchReq = {
            user: { id: "u1" },
            body: { query: "hello" },
        } as any;
        const okSearchRes = createRes();
        await searchHandler(okSearchReq, okSearchRes);
        expect(okSearchRes.statusCode).toBe(200);
        expect(okSearchRes.body).toEqual({ tracks: [] });
    });

    it("validates a single track before matching", async () => {
        tidalStreamingService.isAvailable.mockResolvedValue(false);
        const invalidMatchReq = {
            user: { id: "u1" },
            body: {},
        } as any;
        const invalidMatchRes = createRes();
        await matchHandler(invalidMatchReq, invalidMatchRes);
        expect(invalidMatchRes.statusCode).toBe(400);

        const okMatchReq = {
            user: { id: "u1" },
            body: { artist: "A", title: "T" },
        } as any;
        const okMatchRes = createRes();
        await matchHandler(okMatchReq, okMatchRes);
        expect(okMatchRes.statusCode).toBe(200);
        expect(okMatchRes.body.match).toEqual({ id: 123, score: 0.98 });
    });

    it("validates a batch before matching", async () => {
        tidalStreamingService.isAvailable.mockResolvedValue(false);
        const invalidBatchReq = { user: { id: "u1" }, body: {} } as any;
        const invalidBatchRes = createRes();
        await matchBatchHandler(invalidBatchReq, invalidBatchRes);
        expect(invalidBatchRes.statusCode).toBe(400);

        const batchReq = {
            user: { id: "u1" },
            body: { tracks: [{ artist: "A", title: "T" }] },
        } as any;
        const batchRes = createRes();
        await matchBatchHandler(batchReq, batchRes);
        expect(batchRes.statusCode).toBe(200);
        expect(batchRes.body).toEqual({ matches: [{ id: 1 }, { id: 2 }] });
    });

    it("saves a matched version under its full title", async () => {
        const { trackMappingService } =
            await import("../../services/trackMappingService");
        const save = jest
            .spyOn(trackMappingService, "upsertTrackTidal")
            .mockResolvedValue({} as never);
        const live = { id: 9, title: "Heroes", artist: "A", duration: 1 };
        tidalStreamingService.findMatchesForAlbum.mockResolvedValueOnce([
            { ...live, version: "Live" },
        ]);

        await matchBatchHandler(
            {
                user: { id: "u1" },
                body: { tracks: [{ artist: "A", title: "Heroes (Live)" }] },
            } as any,
            createRes(),
        );

        expect(save).toHaveBeenCalledWith(
            expect.objectContaining({ tidalId: 9, title: "Heroes (Live)" }),
        );
        save.mockRestore();
    });

    it("requires a valid identifier and a linked listener for stream info", async () => {
        const invalidInfoReq = {
            user: { id: "u1" },
            params: { trackId: "abc" },
            query: {},
        } as any;
        const invalidInfoRes = createRes();
        await streamInfoHandler(invalidInfoReq, invalidInfoRes);
        expect(invalidInfoRes.statusCode).toBe(400);

        prisma.userSettings.findUnique.mockResolvedValueOnce(null);
        const noAuthInfoReq = {
            user: { id: "u1" },
            params: { trackId: "42" },
            query: {},
        } as any;
        const noAuthInfoRes = createRes();
        await streamInfoHandler(noAuthInfoReq, noAuthInfoRes);
        expect(noAuthInfoRes.statusCode).toBe(401);
    });

    it.each(["aborted", "close", "error", "disconnect"])(
        "retires a metadata request on %s without writing late data",
        async (event) => {
            const user = { id: "pending-info-" + event };
            const req = Object.assign(new EventEmitter(), {
                user,
                params: { trackId: "31" },
                query: {},
            });
            const res = Object.assign(new EventEmitter(), createRes(), {
                on: EventEmitter.prototype.on,
            });
            const entered = barrier();
            const release = barrier();
            let signal: AbortSignal | undefined;
            tidalStreamingService.getStreamInfo.mockImplementationOnce(
                async (...args: unknown[]) => {
                    if (args[3] instanceof AbortSignal) signal = args[3];
                    entered.resolve();
                    await release.promise;
                    if (event === "error") throw new Error("cancelled");
                    return { trackId: 31 };
                },
            );
            const pending = streamInfoHandler(req, res);
            await entered.promise;
            if (event === "disconnect")
                await clearAuthHandler({ user }, createRes());
            else if (event === "aborted") req.emit(event);
            else if (res.listenerCount(event)) res.emit(event);
            const interrupted = signal?.aborted;
            release.resolve();
            await pending;
            expect(interrupted).toBe(true);
            expect(req.listenerCount("aborted")).toBe(0);
            expect(
                res.listenerCount("close") + res.listenerCount("error"),
            ).toBe(0);
            if (event === "disconnect") {
                expect(res.status).toHaveBeenCalledWith(401);
                expect(res.json).toHaveBeenCalledWith({
                    error: "Not authenticated to TIDAL",
                });
            } else expect(res.json).not.toHaveBeenCalled();
            expect(logger.error).not.toHaveBeenCalled();
        },
    );

    it("stops before a metadata request if the browser closes during quality selection", async () => {
        const req = Object.assign(new EventEmitter(), {
            user: { id: "aborted-quality" },
            params: { trackId: "33" },
            query: {},
        });
        tidalStreamingService.getUserPreferredQuality.mockImplementationOnce(
            async () => {
                req.emit("aborted");
                return "HIGH";
            },
        );
        const res = createRes();
        await streamInfoHandler(req, res);
        expect(tidalStreamingService.getStreamInfo).not.toHaveBeenCalled();
        expect(req.listenerCount("aborted")).toBe(0);
        expect(res.json).not.toHaveBeenCalled();
    });

    it("uses the requested or preferred stream quality", async () => {
        const okInfoReq = {
            user: { id: "u1" },
            params: { trackId: "42" },
            query: { quality: "LOSSLESS" },
        } as any;
        const okInfoRes = createRes();
        await streamInfoHandler(okInfoReq, okInfoRes);
        expect(okInfoRes.statusCode).toBe(200);
        expect(okInfoRes.body).toEqual({ codec: "AAC", bitrate: 320 });
        expect(tidalStreamingService.getStreamInfo).toHaveBeenLastCalledWith(
            "u1",
            42,
            "LOSSLESS",
            expect.any(AbortSignal),
        );

        const defaultQualityReq = {
            user: { id: "u1" },
            params: { trackId: "43" },
            query: {},
        } as any;
        const defaultQualityRes = createRes();
        await streamInfoHandler(defaultQualityReq, defaultQualityRes);
        expect(defaultQualityRes.statusCode).toBe(200);
        expect(tidalStreamingService.getStreamInfo).toHaveBeenLastCalledWith(
            "u1",
            43,
            "LOSSLESS",
            expect.any(AbortSignal),
        );

        tidalStreamingService.getUserPreferredQuality.mockResolvedValueOnce(
            "HIGH",
        );
        const dbFallbackReq = {
            user: { id: "u1" },
            params: { trackId: "44" },
            query: {},
        } as any;
        const dbFallbackRes = createRes();
        await streamInfoHandler(dbFallbackReq, dbFallbackRes);
        expect(dbFallbackRes.statusCode).toBe(200);
        expect(tidalStreamingService.getStreamInfo).toHaveBeenLastCalledWith(
            "u1",
            44,
            "HIGH",
            expect.any(AbortSignal),
        );
    });

    it("proxies stream responses and handles invalid track IDs", async () => {
        const invalidReq = {
            user: { id: "u1" },
            params: { trackId: "NaN" },
            query: {},
            headers: {},
        } as any;
        const invalidRes = createRes();
        await streamHandler(invalidReq, invalidRes);
        expect(invalidRes.statusCode).toBe(400);

        const pipeMock = jest.fn();
        tidalStreamingService.getStreamProxy.mockResolvedValueOnce({
            status: 206,
            headers: {
                "content-type": "audio/aac",
                "content-range": "bytes 0-100/200",
            },
            data: { on: jest.fn(), pipe: pipeMock },
        });

        const req = {
            user: { id: "u1" },
            params: { trackId: "99" },
            query: {},
            headers: { range: "bytes=0-100" },
        } as any;
        const res = createRes();
        await streamHandler(req, res);

        expect(res.status).toHaveBeenCalledWith(206);
        expect(res.setHeader).toHaveBeenCalledWith("Content-Type", "audio/aac");
        expect(res.setHeader).toHaveBeenCalledWith(
            "Content-Range",
            "bytes 0-100/200",
        );
        expect(pipeMock).toHaveBeenCalledWith(res);
    });

    it("destroys the upstream stream when the client disconnects", async () => {
        const data = {
            on: jest.fn(),
            pipe: jest.fn(),
            destroy: jest.fn(),
            destroyed: false,
        };
        tidalStreamingService.getStreamProxy.mockResolvedValueOnce({
            status: 200,
            headers: {},
            data,
        });
        const req = {
            user: { id: "u1" },
            params: { trackId: "99" },
            query: {},
            headers: {},
        } as any;
        const res = createRes();

        await streamHandler(req, res);

        const closeHandler = res.on.mock.calls.find(
            ([event]: [string]) => event === "close",
        )?.[1];
        expect(closeHandler).toEqual(expect.any(Function));
        closeHandler();
        expect(data.destroy).toHaveBeenCalledTimes(1);

        data.destroyed = true;
        closeHandler();
        expect(data.destroy).toHaveBeenCalledTimes(1);
    });

    it("ends the response when the upstream stream errors after headers are sent", async () => {
        const data = Object.assign(new EventEmitter(), {
            pipe: jest.fn(),
            destroy: jest.fn(),
            destroyed: false,
        });
        tidalStreamingService.getStreamProxy.mockResolvedValueOnce({
            status: 200,
            headers: {},
            data,
        });
        const req = {
            user: { id: "u1" },
            params: { trackId: "99" },
            query: {},
            headers: {},
        } as any;
        const res = createRes();
        res.headersSent = true;

        await streamHandler(req, res);

        expect(data.listenerCount("error")).toBeGreaterThan(0);
        expect(() =>
            data.emit("error", new Error("sidecar dropped")),
        ).not.toThrow();
        expect(res.end).toHaveBeenCalledTimes(1);
    });

    it("returns 502 when the upstream stream errors before headers are sent", async () => {
        const data = Object.assign(new EventEmitter(), {
            pipe: jest.fn(),
            destroy: jest.fn(),
            destroyed: false,
        });
        tidalStreamingService.getStreamProxy.mockResolvedValueOnce({
            status: 200,
            headers: {},
            data,
        });
        const req = {
            user: { id: "u1" },
            params: { trackId: "99" },
            query: {},
            headers: {},
        } as any;
        const res = createRes();

        await streamHandler(req, res);
        data.emit("error", new Error("sidecar dropped"));

        expect(res.statusCode).toBe(502);
        expect(res.body).toEqual({ error: "Upstream stream failed" });
    });

    it("initiates device auth and maps initiation errors", async () => {
        const req = { user: { id: "u1" } } as any;
        const successRes = createRes();
        await deviceCodeHandler(req, successRes);
        expect(successRes.statusCode).toBe(200);
        expect(successRes.body).toEqual({
            device_code: "device-code",
            user_code: "user-code",
            verification_uri: "https://verify",
            verification_uri_complete: "https://verify/complete",
            expires_in: 600,
            interval: 5,
        });

        tidalStreamingService.initiateDeviceAuth.mockRejectedValueOnce(
            new Error("device auth failed"),
        );
        const errorRes = createRes();
        await deviceCodeHandler(req, errorRes);
        expect(errorRes.statusCode).toBe(500);
        expect(errorRes.body).toEqual({
            error: "Failed to initiate TIDAL auth",
        });
    });

    it("restores DB-stored credentials when sidecar auth status lookup fails", async () => {
        tidalStreamingService.checkSidecarAuthStatus.mockRejectedValueOnce(
            new Error("sidecar down"),
        );
        prisma.userSettings.findUnique.mockResolvedValueOnce({
            userId: "u1",
            tidalOAuthJson: 'enc:{"access_token":"abc"}',
            tidalStreamingQuality: "LOSSLESS",
        });

        const req = { user: { id: "u1" }, body: { query: "hello" } } as any;
        const res = createRes();
        await searchHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({ tracks: [] });
        expect(tidalStreamingService.restoreOAuth).toHaveBeenCalledWith(
            "u1",
            'enc:{"access_token":"abc"}',
        );
    });

    it("maps search, matching, stream-info, and stream lookup failures", async () => {
        const reqBase = { user: { id: "u1" } } as any;

        tidalStreamingService.findMatchForTrack.mockRejectedValueOnce(
            new Error("match failed"),
        );
        const matchRes = createRes();
        await matchHandler(
            { ...reqBase, body: { artist: "A", title: "T" } },
            matchRes,
        );
        expect(matchRes.statusCode).toBe(500);
        expect(matchRes.body).toEqual({ error: "TIDAL match failed" });

        tidalStreamingService.findMatchesForAlbum.mockRejectedValueOnce(
            new Error("batch failed"),
        );
        const batchRes = createRes();
        await matchBatchHandler(
            {
                ...reqBase,
                body: { tracks: [{ artist: "A", title: "T" }] },
            },
            batchRes,
        );
        expect(batchRes.statusCode).toBe(500);
        expect(batchRes.body).toEqual({ error: "TIDAL batch match failed" });

        tidalStreamingService.getStreamInfo.mockRejectedValueOnce(
            new Error("stream info failed"),
        );
        const streamInfoReq = {
            ...reqBase,
            params: { trackId: "42" },
            query: {},
        } as any;
        const streamInfoRes = createRes();
        await streamInfoHandler(streamInfoReq, streamInfoRes);
        expect(streamInfoRes.statusCode).toBe(500);
        expect(streamInfoRes.body).toEqual({
            error: "Failed to get stream info",
        });

        tidalStreamingService.getStreamProxy.mockRejectedValueOnce(
            new Error("stream proxy failed"),
        );
        const streamReq = {
            ...reqBase,
            params: { trackId: "99" },
            query: {},
            headers: { range: "bytes=0-100" },
        } as any;
        const streamRes = createRes();
        await streamHandler(streamReq, streamRes);
        expect(streamRes.statusCode).toBe(500);
        expect(streamRes.body).toEqual({ error: "Stream failed" });
    });

    it.each([
        ["search", searchHandler, { query: "track" }],
        [
            "findMatchForTrack",
            matchHandler,
            { artist: "Artist", title: "Title" },
        ],
        [
            "findMatchesForAlbum",
            matchBatchHandler,
            { tracks: [{ artist: "Artist", title: "Title" }] },
        ],
        ["getStreamInfo", streamInfoHandler, {}],
        ["getStreamProxy", streamHandler, {}],
    ] as const)(
        "discards a late %s reply when a listener disconnects",
        async (method, handler, body) => {
            const user = { id: "retired-" + method };
            const entered = barrier();
            const release = barrier();
            const data = { on: jest.fn(), pipe: jest.fn(), destroy: jest.fn() };
            tidalStreamingService[method].mockImplementationOnce(async () => {
                entered.resolve();
                await release.promise;
                return method === "getStreamProxy"
                    ? { data, headers: {}, status: 200 }
                    : method === "findMatchesForAlbum"
                      ? [null]
                      : { id: 12 };
            });
            const res = createRes();
            const pending = handler(
                {
                    user,
                    body,
                    params: { trackId: "31" },
                    query: {},
                    headers: {},
                },
                res,
            );
            await entered.promise;
            await clearAuthHandler({ user }, createRes());
            release.resolve();
            await pending;
            expect(res.statusCode).toBe(401);
            expect(res.body).toEqual({ error: "Not authenticated to TIDAL" });
            expect(data.pipe).not.toHaveBeenCalled();
            expect(data.destroy).toHaveBeenCalledTimes(
                method === "getStreamProxy" ? 1 : 0,
            );
        },
    );

    it("does not use a replacement account for an earlier track request", async () => {
        const user = { id: "retired-quality" };
        const entered = barrier();
        const release = barrier();
        tidalStreamingService.getUserPreferredQuality.mockImplementationOnce(
            async () => {
                entered.resolve();
                await release.promise;
                return "HIGH";
            },
        );
        const res = createRes();
        const pending = streamHandler(
            { user, params: { trackId: "31" }, query: {}, headers: {} },
            res,
        );
        await entered.promise;
        await clearAuthHandler({ user }, createRes());
        release.resolve();
        await pending;
        expect(res.statusCode).toBe(401);
        expect(tidalStreamingService.getStreamProxy).not.toHaveBeenCalled();
    });

    it("keeps a real null match distinct from a retired connection", async () => {
        tidalStreamingService.findMatchForTrack.mockResolvedValueOnce(null);
        const res = createRes();
        await matchHandler(
            { user: { id: "connected" }, body: { artist: "A", title: "T" } },
            res,
        );
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({ match: null });
    });

    it.each(["close", "error"])(
        "cancels a waiting stream on response %s and removes its listeners",
        async (event) => {
            const req = Object.assign(new EventEmitter(), {
                user: { id: "waiting-stream" },
                params: { trackId: "31" },
                query: {},
                headers: {},
            });
            const res = Object.assign(new EventEmitter(), createRes(), {
                on: EventEmitter.prototype.on,
            });
            const entered = barrier();
            const release = barrier();
            let signal: AbortSignal | undefined;
            tidalStreamingService.getStreamProxy.mockImplementationOnce(
                async (...args: unknown[]) => {
                    if (args[4] instanceof AbortSignal) signal = args[4];
                    entered.resolve();
                    await release.promise;
                    throw new Error("cancelled");
                },
            );
            const pending = streamHandler(req, res);
            await entered.promise;
            expect(res.listenerCount(event)).toBe(1);
            res.emit(event);
            release.resolve();
            await pending;
            expect(signal?.aborted).toBe(true);
            expect(res.listenerCount("error")).toBe(0);
            expect(res.listenerCount("close")).toBe(0);
            expect(req.listenerCount("aborted")).toBe(0);
            expect(res.json).not.toHaveBeenCalled();
            expect(logger.error).not.toHaveBeenCalled();
        },
    );

    it.each(["aborted", "destroyed", "writableEnded"])(
        "skips a browser connection already marked %s when authentication completes",
        async (flag) => {
            const req = {
                user: { id: "closed-request" },
                params: { trackId: "31" },
                query: {},
                headers: {},
                aborted: flag === "aborted",
            };
            const res = createRes();
            res.destroyed = flag === "destroyed";
            res.writableEnded = flag === "writableEnded";
            await streamHandler(req, res);
            expect(tidalStreamingService.getStreamProxy).not.toHaveBeenCalled();
            expect(tidalStreamingService.isEnabled).not.toHaveBeenCalled();
            expect(prisma.userSettings.findUnique).not.toHaveBeenCalled();
            expect(res.json).not.toHaveBeenCalled();
        },
    );

    it("stops before restore when the browser leaves during an availability check", async () => {
        const req = Object.assign(new EventEmitter(), {
            user: { id: "interrupted" },
            params: { trackId: "31" },
            query: {},
            headers: {},
        });
        const res = createRes();
        const access = delayedAccess();
        const pending = streamHandler(req, res);
        await access.entered;
        req.emit("aborted");
        access.resume();
        await pending;
        expect(tidalStreamingService.getStreamProxy).not.toHaveBeenCalled();
        expect(prisma.userSettings.findUnique).not.toHaveBeenCalled();
        expect(res.json).not.toHaveBeenCalled();
    });

    it("closes late upstream data when the browser has already disconnected", async () => {
        const user = { id: "disconnected-browser" };
        const data = { on: jest.fn(), pipe: jest.fn(), destroy: jest.fn() };
        const res = createRes();
        tidalStreamingService.getStreamProxy.mockImplementationOnce(
            async () => {
                res.destroyed = true;
                return { data, headers: {}, status: 200 };
            },
        );
        await streamHandler(
            { user, params: { trackId: "31" }, query: {}, headers: {} },
            res,
        );
        expect(data.destroy).toHaveBeenCalledTimes(1);
        expect(data.pipe).not.toHaveBeenCalled();
        expect(res.setHeader).not.toHaveBeenCalled();
        expect(res.json).not.toHaveBeenCalled();
    });

    it.each([true, false])(
        "ignores failed health for playback with enabled=%s",
        async (enabled) => {
            tidalStreamingService.isAvailable.mockResolvedValue(false);
            tidalStreamingService.isEnabled.mockResolvedValue(enabled);
            const data = { on: jest.fn(), pipe: jest.fn() };
            tidalStreamingService.getStreamProxy.mockResolvedValue({
                data,
                headers: {},
                status: 200,
            });
            const res = createRes();
            await streamHandler(
                {
                    user: { id: "health-check" },
                    params: { trackId: "31" },
                    query: {},
                    headers: {},
                },
                res,
            );
            expect(res.statusCode).toBe(enabled ? 200 : 404);
            expect(data.pipe).toHaveBeenCalledTimes(enabled ? 1 : 0);
            expect(tidalStreamingService.isAvailable).not.toHaveBeenCalled();
        },
    );

    it("rejects playback when the administrator disables TIDAL", async () => {
        const app = listenerRouter("disabled");
        tidalStreamingService.isEnabled.mockResolvedValue(false);
        const data = new PassThrough();
        data.end("fixture");
        tidalStreamingService.getStreamProxy.mockResolvedValue({
            data,
            headers: {},
            status: 200,
        });
        const reply = await app.get("/stream/31").timeout(2000);
        expect(reply.status).toBe(404);
        expect(reply.body).toEqual({ error: "TIDAL streaming is not enabled" });
        expect(tidalStreamingService.getStreamProxy).not.toHaveBeenCalled();
        expect(prisma.userSettings.findUnique).not.toHaveBeenCalled();
        tidalStreamingService.getStreamProxy.mockReset();
    });

    it.each(["0", "-1", "42a", "2.5", "9007199254740992"])(
        "requires a positive safe track id instead of parsing a prefix of %s",
        async (trackId) => {
            const req = {
                user: { id: "invalid-id" },
                params: { trackId },
                query: {},
                headers: {},
            };
            for (const handler of [streamInfoHandler, streamHandler]) {
                const res = createRes();
                await handler(req, res);
                expect(res.statusCode).toBe(400);
            }
            expect(prisma.userSettings.findUnique).not.toHaveBeenCalled();
        },
    );
    it("rejects repeated quality values before consulting the sidecar", async () => {
        const req = {
            user: { id: "invalid-quality" },
            params: { trackId: "5" },
            query: { quality: ["LOW", "HIGH"] },
            headers: {},
        };
        for (const handler of [streamInfoHandler, streamHandler]) {
            const res = createRes();
            await handler(req, res);
            expect(res.statusCode).toBe(400);
        }
        expect(prisma.userSettings.findUnique).not.toHaveBeenCalled();
    });

    it("keeps remote errors out of logs and client responses", async () => {
        const track = { artist: "Artist", title: "Title" };
        const req = {
            user: { id: "log-check" },
            body: { ...track, tracks: [track], query: "test" },
            params: { trackId: "31" },
            query: {},
            headers: {},
        };
        const handlers = [
            [searchHandler, tidalStreamingService.search],
            [matchHandler, tidalStreamingService.findMatchForTrack],
            [matchBatchHandler, tidalStreamingService.findMatchesForAlbum],
            [streamInfoHandler, tidalStreamingService.getStreamInfo],
            [streamHandler, tidalStreamingService.getStreamProxy],
        ] as const;
        for (const [handler, fail] of handlers) {
            fail.mockRejectedValueOnce(new Error("private-marker"));
            const res = createRes();
            await handler(req, res);
            expect(res.statusCode).toBe(500);
            expect(JSON.stringify(res.body)).not.toContain("private-marker");
        }
        const calls = jest.mocked(logger.error).mock.calls;
        expect(calls).toHaveLength(5);
        expect(JSON.stringify(calls)).not.toContain("private-marker");
    });

    it("maps save and clear token failures", async () => {
        tidalStreamingService.restoreOAuth.mockRejectedValueOnce(
            new Error("restore failed"),
        );
        const saveRes = createRes();
        await saveTokenHandler(
            {
                user: { id: "u1" },
                body: {
                    oauthJson: '{"access_token":"x","refresh_token":"refresh"}',
                },
            },
            saveRes,
        );
        expect(saveRes.statusCode).toBe(500);
        expect(saveRes.body).toEqual({ error: "Failed to save TIDAL token" });

        tidalStreamingService.clearAuth.mockRejectedValueOnce(
            new Error("clear failed"),
        );
        const clearRes = createRes();
        await clearAuthHandler({ user: { id: "u1" } } as any, clearRes);
        expect(clearRes.statusCode).toBe(500);
        expect(clearRes.body).toEqual({ error: "Failed to clear TIDAL auth" });
    });
});
