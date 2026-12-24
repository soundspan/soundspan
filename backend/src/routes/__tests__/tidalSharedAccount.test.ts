import type { NextFunction, Request, Response } from "express";

const mockLogLines: string[] = [];
const mockSidecar = { get: jest.fn(), post: jest.fn() };
let mockEnvelopes = 0;

interface MockRow {
    [column: string]: unknown;
}
const mockRows: {
    system: MockRow;
    users: Map<string, MockRow>;
    unavailable: boolean;
} = { system: {}, users: new Map(), unavailable: false };

jest.mock("axios", () => ({ create: () => mockSidecar }));
jest.mock("../../config", () => ({
    config: {
        nodeEnv: "test",
        tidal: { sidecarUrl: "http://tidal-streamer:8585" },
        settingsDecryptFailClosed: true,
    },
}));
jest.mock("../../utils/logger", () => {
    const write = (...entry: unknown[]) => {
        mockLogLines.push(entry.map((part) => mockDescribe(part)).join(" "));
    };
    const logger = {
        debug: write,
        info: write,
        warn: write,
        error: write,
        child: () => logger,
    };
    return { logger };
});
jest.mock("../../middleware/auth", () => {
    const signIn = (req: Request, _res: Response, next: NextFunction) => {
        req.user = { id: String(req.headers["x-listener"]) } as Request["user"];
        next();
    };
    return { requireAuth: signIn, requireAuthOrToken: signIn };
});
jest.mock("../../utils/encryption", () => ({
    encrypt: (value: string) => {
        mockEnvelopes += 1;
        const id = mockEnvelopes.toString(16);
        return [
            "v2",
            id.padStart(32, "0"),
            id.padStart(24, "0"),
            Buffer.from(value).toString("base64"),
        ].join(":");
    },
    decrypt: (value: string) =>
        Buffer.from(value.split(":")[3], "base64").toString(),
}));
jest.mock("../../services/trackMappingService", () => ({
    trackMappingService: {},
}));
jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: async () => mockRows.system,
}));
jest.mock("../../utils/db", () => ({
    prisma: {
        systemSettings: {
            findUnique: async () => {
                if (mockRows.unavailable) throw new Error("database offline");
                return { ...mockRows.system };
            },
            updateMany: async (query: { where: MockRow; data: MockRow }) => {
                const { id: _id, ...expected } = query.where;
                const current = Object.entries(expected).every(
                    ([column, value]) => mockRows.system[column] === value,
                );
                if (!current) return { count: 0 };
                Object.assign(mockRows.system, query.data);
                return { count: 1 };
            },
        },
        userSettings: {
            findUnique: async (query: { where: { userId: string } }) =>
                mockRows.users.get(query.where.userId) ?? null,
            update: async (query: {
                where: { userId: string };
                data: MockRow;
            }) =>
                Object.assign(
                    mockRows.users.get(query.where.userId) ?? {},
                    query.data,
                ),
        },
    },
}));

import { inspect } from "node:util";
import express from "express";
import request from "supertest";
import {
    applyTidalSharingSettings,
    restartSharedTidalSession,
} from "../../services/tidalSharingSettings";
import { resolveRemoteTrackMetadataForRequest } from "../../services/remoteTrackMetadataResolver";
import { clearTidalSharingCache } from "../../services/tidalSharing";
import { tidalStreamingService } from "../../services/tidalStreaming";
import { encrypt } from "../../utils/encryption";
import { _resetTidalBrowseCache, tidalBrowse } from "../browseTidal";
import router from "../tidalStreaming";

function mockDescribe(value: unknown) {
    return inspect(value, { depth: 8 });
}

const SHARED = "shared-tidal-account";
const admin = {
    access: "planted-admin-access",
    refresh: "planted-admin-refresh",
    account: "900100200",
};
const secrets = new RegExp(
    [admin.access, admin.refresh, admin.account].join("|"),
);

const app = express();
app.use(express.json());
app.use("/tidal", router);
app.use((req, _res, next) => {
    req.user = { id: String(req.headers["x-listener"]) } as Request["user"];
    next();
});
app.get("/browse/home", tidalBrowse("home"));

/** A sidecar that serves only restored sessions and never returns credentials unasked. */
const sessions = new Map<string, { account: string; token: string }>();
const restores: Array<{ listener: string; body: MockRow }> = [];
let refreshedToken: string | null = null;

function listenerOf(url: string, params?: URLSearchParams) {
    const query = params ?? new URL(url, "http://sidecar").searchParams;
    return query.get("user_id") ?? "";
}

function requireSession(listener: string) {
    const session = sessions.get(listener);
    if (!session)
        throw Object.assign(new Error("No session"), {
            response: { status: 401, data: {} },
        });
    return session;
}

async function sidecarPost(url: string, body: MockRow) {
    const listener = listenerOf(url);
    if (url.startsWith("/user/auth/clear")) {
        sessions.delete(listener);
        return { data: { success: true } };
    }
    if (url.startsWith("/user/auth/restore")) {
        restores.push({ listener, body });
        const account = String(body.expected_user_id);
        const token = refreshedToken ?? String(body.access_token);
        sessions.set(listener, { account, token });
        return {
            data: {
                success: true,
                user_id: account,
                country_code: body.country_code,
                ...(refreshedToken && {
                    refreshed: true,
                    access_token: refreshedToken,
                }),
            },
        };
    }
    requireSession(listener);
    return { data: { tracks: [{ id: 1, title: listener }] } };
}

async function sidecarGet(url: string, options?: { params?: URLSearchParams }) {
    if (url === "/health") return { data: { status: "ok" } };
    const listener = listenerOf(url, options?.params);
    if (url.startsWith("/user/auth/status"))
        return {
            data: {
                authenticated: sessions.has(listener),
                user_id: listener,
                tidal_user_id: sessions.get(listener)?.account,
            },
        };
    const { account } = requireSession(listener);
    if (url.startsWith("/user/track/"))
        return { data: { title: "Real title" } };
    if (url.startsWith("/user/browse/home"))
        return {
            data: { shelves: [] },
            headers: {
                "x-soundspan-tidal-binding":
                    "account." +
                    Buffer.from(JSON.stringify([listener, account])).toString(
                        "base64url",
                    ),
            },
        };
    return {
        data: {
            trackId: 5,
            quality: options?.params?.get("quality"),
            acodec: "flac",
            content_type: "audio/flac",
            // The backend must drop fields that are not stream metadata.
            url: `https://cdn.example/${admin.access}`,
        },
    };
}

function signInAdmin(next: Partial<typeof admin> = {}) {
    const account = { ...admin, ...next };
    Object.assign(mockRows.system, {
        tidalAccessToken: encrypt(account.access),
        tidalRefreshToken: encrypt(account.refresh),
        tidalUserId: account.account,
        tidalCountryCode: "US",
    });
}

async function setSharing(shared: boolean) {
    const previous = { ...mockRows.system, connected: true };
    mockRows.system.tidalStreamingUseInstanceAccount = shared;
    await applyTidalSharingSettings(previous, mockRows.system);
}

function linkPersonalAccount(userId: string) {
    mockRows.users.set(userId, {
        userId,
        tidalStreamingQuality: "HIGH",
        tidalOAuthJson: encrypt(
            JSON.stringify({
                access_token: `${userId}-access`,
                refresh_token: `${userId}-refresh`,
                tidal_user_id: `${userId}-account`,
                country_code: "US",
            }),
        ),
    });
}

const as = (listener: string) => ({
    status: () => request(app).get("/tidal/status").set("x-listener", listener),
    search: () =>
        request(app)
            .post("/tidal/search")
            .set("x-listener", listener)
            .send({ query: "song" }),
    info: () =>
        request(app).get("/tidal/stream-info/5").set("x-listener", listener),
    browse: () => request(app).get("/browse/home").set("x-listener", listener),
    post: (path: string, body = {}) =>
        request(app)
            .post(`/tidal/auth/${path}`)
            .set("x-listener", listener)
            .send(body),
});

describe("shared TIDAL account", () => {
    beforeEach(async () => {
        mockSidecar.get.mockReset().mockImplementation(sidecarGet);
        mockSidecar.post.mockReset().mockImplementation(sidecarPost);
        refreshedToken = null;
        mockRows.unavailable = false;
        mockRows.system = {
            tidalEnabled: true,
            tidalStreamingUseInstanceAccount: false,
        };
        mockRows.users.clear();
        signInAdmin();
        await restartSharedTidalSession();
        await setSharing(true);
        sessions.clear();
        restores.length = 0;
        mockLogLines.length = 0;
        _resetTidalBrowseCache();
    });

    it("serves a listener without a personal link through the admin account", async () => {
        const status = await as("guest").status();
        expect(status.body).toEqual({
            enabled: true,
            available: true,
            authenticated: true,
            credentialsConfigured: true,
            sharedAccount: true,
        });
        expect(restores).toEqual([
            {
                listener: SHARED,
                body: {
                    access_token: admin.access,
                    refresh_token: admin.refresh,
                    user_id: admin.account,
                    expected_user_id: admin.account,
                    country_code: "US",
                },
            },
        ]);
        expect((await as("guest").search()).body.tracks[0].title).toBe(SHARED);
    });

    it("pauses personal links and restores them when sharing ends", async () => {
        linkPersonalAccount("linked");
        const saved = mockRows.users.get("linked")?.tidalOAuthJson;
        expect((await as("linked").search()).body.tracks[0].title).toBe(SHARED);
        expect(mockRows.users.get("linked")?.tidalOAuthJson).toBe(saved);

        await setSharing(false);
        expect(sessions.has(SHARED)).toBe(false);
        expect((await as("linked").search()).body.tracks[0].title).toBe(
            "linked",
        );
        expect((await as("linked").status()).body.sharedAccount).toBe(false);
        expect((await as("guest").search()).statusCode).toBe(401);
        expect((await as("guest").status()).body).toMatchObject({
            authenticated: false,
            sharedAccount: false,
        });
    });

    it.each([
        ["device-code", {}],
        ["device-code/poll", { deviceCode: "code" }],
        [
            "save-token",
            {
                oauthJson: JSON.stringify({
                    access_token: "mine",
                    refresh_token: "mine",
                }),
            },
        ],
    ])("refuses a personal sign-in through %s", async (path, body) => {
        const reply = await as("guest").post(path, body);
        expect(reply.statusCode).toBe(409);
        expect(mockRows.users.has("guest")).toBe(false);
        expect(sessions.has("guest")).toBe(false);
    });

    it("keeps the shared session when a listener disconnects", async () => {
        linkPersonalAccount("linked");
        await as("linked").status();
        const reply = await as("linked").post("clear");
        expect(reply.body).toEqual({ success: true });
        expect(sessions.has(SHARED)).toBe(true);
        expect(mockRows.system.tidalRefreshToken).toEqual(expect.any(String));
        expect((await as("linked").search()).statusCode).toBe(200);
    });

    it("never exposes the admin credentials in replies or logs", async () => {
        const listener = as("guest");
        const requests = [
            listener.status,
            listener.search,
            listener.info,
            listener.browse,
            () => listener.post("device-code"),
            () => listener.post("clear"),
        ];
        const replies = [];
        for (const send of requests) replies.push(await send());
        const failure = Object.assign(new Error(admin.access), {
            config: { data: JSON.stringify(admin) },
            response: { status: 500, data: { error: admin.refresh } },
        });
        for (const fail of [mockSidecar.get, mockSidecar.post]) {
            fail.mockImplementation(async (url: string) => {
                if (url === "/health") return { data: { status: "ok" } };
                throw failure;
            });
            _resetTidalBrowseCache();
            for (const send of requests) replies.push(await send());
        }
        expect(replies.some((reply) => reply.statusCode === 200)).toBe(true);
        expect(replies.some((reply) => reply.statusCode >= 500)).toBe(true);
        for (const reply of replies) {
            expect(reply.text).not.toMatch(secrets);
            expect(JSON.stringify(reply.headers)).not.toMatch(secrets);
        }
        expect(mockLogLines.join("\n")).not.toMatch(secrets);
    });

    it.each([
        ["original", "HI_RES_LOSSLESS"],
        ["high", "HIGH"],
        ["medium", "HIGH"],
        ["low", "LOW"],
        [undefined, "HIGH"],
    ])("maps Playback quality %s to %s", async (playbackQuality, tier) => {
        mockRows.users.set("guest", {
            userId: "guest",
            playbackQuality,
            tidalStreamingQuality: "LOSSLESS",
        });
        expect((await as("guest").info()).body.quality).toBe(tier);
    });

    it("opens the shared session for a first browse or metadata request", async () => {
        expect((await as("guest").browse()).statusCode).toBe(200);
        await restartSharedTidalSession();
        const metadata = await resolveRemoteTrackMetadataForRequest({
            provider: "tidal",
            tidalId: 5,
            userId: "guest",
            metadata: {},
        });
        expect(metadata.title).toBe("Real title");
    });

    it.each([true, false])(
        "rejects requests while the sharing mode cannot be read (%s)",
        async (shared) => {
            linkPersonalAccount("linked");
            await setSharing(shared);
            await as("linked").search();
            const searches = () =>
                mockSidecar.post.mock.calls.filter(([url]) =>
                    url.startsWith("/user/search"),
                ).length;
            const before = searches();
            clearTidalSharingCache();
            mockRows.unavailable = true;
            expect((await as("linked").search()).statusCode).toBe(500);
            expect((await as("linked").status()).statusCode).toBe(500);
            expect(searches()).toBe(before);
        },
    );

    it("keeps the session of a browse request when sharing starts during it", async () => {
        linkPersonalAccount("linked");
        await setSharing(false);
        await as("linked").status();
        const users = mockRows.users;
        mockRows.users = new Map(users);
        mockRows.users.get = (userId: string) => {
            mockRows.system.tidalStreamingUseInstanceAccount = true;
            clearTidalSharingCache();
            return users.get(userId);
        };
        expect((await as("linked").browse()).statusCode).toBe(200);
        const browsed = mockSidecar.get.mock.calls.filter(([url]) =>
            url.startsWith("/user/browse/home"),
        );
        expect(browsed).toHaveLength(1);
        expect(browsed[0][0]).toContain("user_id=linked");
        mockRows.users = new Map();
    });

    it("binds shared browse results to the current admin sign-in", async () => {
        const before = await tidalStreamingService.getBrowseContext(
            "guest",
            SHARED,
        );
        expect((await as("guest").browse()).statusCode).toBe(200);
        signInAdmin({ account: "second-account" });
        await restartSharedTidalSession();
        const after = await tidalStreamingService.getBrowseContext(
            "guest",
            SHARED,
        );
        expect(after?.listener).toBe(SHARED);
        expect(after?.scope).not.toBe(before?.scope);
        expect((await as("guest").browse()).statusCode).toBe(200);
    });

    it("rejects a browse reply that arrives after sharing ends", async () => {
        await as("guest").status();
        mockSidecar.get.mockImplementation(async (url: string) => {
            const reply = await sidecarGet(url);
            if (url.startsWith("/user/browse/home"))
                mockRows.system.tidalStreamingUseInstanceAccount = false;
            return reply;
        });
        const reply = await as("guest").browse();
        expect(reply.statusCode).toBe(403);
        expect(reply.body).not.toHaveProperty("shelves");
    });

    it("uses the new account after an admin signs in again", async () => {
        await as("guest").status();
        signInAdmin({ account: "second-account", access: "second-access" });
        await restartSharedTidalSession();
        expect((await as("guest").search()).statusCode).toBe(200);
        expect(sessions.get(SHARED)).toEqual({
            account: "second-account",
            token: "second-access",
        });
    });

    it("discards a pending reply when sharing ends", async () => {
        let finish!: () => void;
        const waiting = new Promise<void>((resolve) => {
            finish = resolve;
        });
        const started = new Promise<void>((resolve) => {
            mockSidecar.post.mockImplementation(async (url, body) => {
                if (!url.startsWith("/user/search"))
                    return sidecarPost(url, body);
                resolve();
                await waiting;
                return { data: { tracks: ["late"] } };
            });
        });
        const pending = as("guest")
            .search()
            .then((reply) => reply);
        await started;
        await setSharing(false);
        finish();
        expect((await pending).statusCode).toBe(401);
    });

    it("saves a renewed token without replacing the sign-in", async () => {
        const envelope = mockRows.system.tidalRefreshToken;
        refreshedToken = "renewed-access";
        expect((await as("guest").status()).body.authenticated).toBe(true);
        expect(mockRows.system.tidalRefreshToken).toBe(envelope);
        expect(mockRows.system.tidalAccessToken).toContain(
            Buffer.from("renewed-access").toString("base64"),
        );
    });

    it.each([null, "renewed-access"])(
        "opens the new account when another server replaces the sign-in during a restore (%s)",
        async (renewed) => {
            refreshedToken = renewed;
            mockSidecar.post.mockImplementationOnce(async (url, body) => {
                // Another API process saves a new sign-in and clears the session.
                signInAdmin({ account: "second-account" });
                sessions.delete(SHARED);
                const late = await sidecarPost(url, body);
                refreshedToken = null;
                return late;
            });
            expect((await as("guest").status()).body.authenticated).toBe(true);
            expect(sessions.get(SHARED)?.account).toBe("second-account");
        },
    );

    it("keeps a newer session that another server opened during a late restore", async () => {
        const newer = { account: "second-account", token: "by-other-server" };
        mockSidecar.post.mockImplementationOnce(async (url, body) => {
            const late = await sidecarPost(url, body);
            signInAdmin({ account: "second-account" });
            sessions.set(SHARED, newer);
            return late;
        });
        expect((await as("guest").status()).body.authenticated).toBe(true);
        expect(sessions.get(SHARED)).toBe(newer);
    });

    it("uses the session of another process that restores at the same time", async () => {
        mockSidecar.post.mockImplementationOnce(async (url, body) => {
            // The API and the worker both found no session. The later one wins.
            await sidecarPost(url, body);
            throw Object.assign(new Error("TIDAL session changed"), {
                response: { status: 409, data: {} },
            });
        });
        expect((await as("guest").status()).body.authenticated).toBe(true);
        expect(restores).toHaveLength(1);
    });

    it("replaces a session that opened with an outdated country", async () => {
        mockSidecar.post.mockImplementationOnce(async (url, body) => {
            mockRows.system.tidalCountryCode = "CA";
            return sidecarPost(url, body);
        });
        expect((await as("guest").status()).body.authenticated).toBe(true);
        expect(restores.map(({ body }) => body.country_code)).toEqual([
            "US",
            "CA",
        ]);
    });

    it("stops after two restores when the sign-in keeps changing", async () => {
        let account = 0;
        mockSidecar.post.mockImplementation(async (url, body) => {
            const reply = await sidecarPost(url, body);
            if (url.startsWith("/user/auth/restore"))
                signInAdmin({ account: `account-${++account}` });
            return reply;
        });
        expect((await as("guest").status()).body.authenticated).toBe(false);
        expect(restores).toHaveLength(2);
        expect(sessions.has(SHARED)).toBe(false);
    });

    it("does not keep a session that opens after sharing ends elsewhere", async () => {
        mockSidecar.post.mockImplementationOnce(async (url, body) => {
            mockRows.system.tidalStreamingUseInstanceAccount = false;
            return sidecarPost(url, body);
        });
        expect((await as("guest").status()).body.authenticated).toBe(false);
        expect(sessions.has(SHARED)).toBe(false);
    });

    it.each([
        ["a download renewed the same sign-in", false, 1],
        ["an admin signed in again", true, 2],
    ])(
        "handles a renewal that loses the race because %s",
        async (_reason, relinked, attempts) => {
            refreshedToken = "renewed-access";
            mockSidecar.post.mockImplementationOnce(async (url, body) => {
                const reply = await sidecarPost(url, body);
                refreshedToken = null;
                if (relinked) signInAdmin({ access: "newest-access" });
                else mockRows.system.tidalAccessToken = encrypt("by-download");
                return reply;
            });
            const { body } = await as("guest").status();
            expect(body.authenticated).toBe(true);
            expect(restores).toHaveLength(attempts);
            expect(mockRows.system.tidalAccessToken).toContain(
                Buffer.from(
                    relinked ? "newest-access" : "by-download",
                ).toString("base64"),
            );
        },
    );

    it("reports no connection when the sidecar opens a different account", async () => {
        mockSidecar.post.mockImplementation(async (url, body) =>
            url.startsWith("/user/auth/restore")
                ? { data: { success: true, user_id: "someone-else" } }
                : sidecarPost(url, body),
        );
        expect((await as("guest").status()).body).toMatchObject({
            authenticated: false,
            sharedAccount: true,
        });
    });

    it("reports sharing without a connection when the admin account is missing", async () => {
        mockRows.system.tidalAccessToken = null;
        mockRows.system.tidalRefreshToken = null;
        expect((await as("guest").status()).body).toMatchObject({
            authenticated: false,
            sharedAccount: true,
        });
        expect((await as("guest").search()).statusCode).toBe(401);
    });
});
