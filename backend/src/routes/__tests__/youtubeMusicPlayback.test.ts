import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { Request, Response } from "express";
import request from "supertest";

const mockProxy = jest.fn();
const mockInfo = jest.fn();
const mockDetail = jest.fn();
const mockSettings = jest.fn();
const mockRead = jest.fn();
const mockClear = jest.fn();
const mockStatus = jest.fn();
const mockLog = jest.fn();

jest.mock("../../middleware/auth", () => {
    const auth = (req: Request, _res: Response, next: () => void) => {
        req.user = { id: "listener", username: "listener", role: "user" };
        next();
    };
    return { requireAuth: auth, requireAuthOrToken: auth };
});

jest.mock("../../middleware/rateLimiter", () => {
    const next = (_req: Request, _res: Response, step: () => void) => step();
    return { ytMusicStreamLimiter: next, ytMusicSearchLimiter: next };
});

jest.mock("../../config", () => ({ config: { nodeEnv: "test" } }));
jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: () => mockSettings(),
}));
jest.mock("../../utils/logger", () => {
    const record = (...args: unknown[]) => mockLog(...args);
    const logger = {
        warn: record,
        error: record,
        debug: record,
        info: record,
        child: () => logger,
    };
    return { logger };
});
jest.mock("../../utils/db", () => ({
    prisma: {
        userSettings: {
            findUnique: (arg: unknown) => mockRead(arg),
            upsert: jest.fn(),
        },
    },
}));
jest.mock("../../utils/encryption", () => ({
    decrypt: () => "fixture",
    encrypt: () => "saved",
}));
jest.mock("../../services/trackMappingService", () => ({
    trackMappingService: {},
}));
jest.mock("../../services/youtubeMusic", () => ({
    normalizeYtMusicStreamQuality: jest.requireActual(
        "../../services/remoteProviders/streamInput",
    ).normalizeYtMusicStreamQuality,
    ytMusicService: {
        getAuthStatus: (id: string) => mockStatus(id),
        clearAuth: (id: string) => mockClear(id),
        restoreOAuthWithCredentials: jest.fn(),
        getStreamProxy: (...args: unknown[]) => mockProxy(...args),
        getStreamInfo: (...args: unknown[]) => mockInfo(...args),
        getAlbum: (...args: unknown[]) => mockDetail(...args),
        getArtist: (...args: unknown[]) => mockDetail(...args),
        getSong: (...args: unknown[]) => mockDetail(...args),
    },
}));

import {
    clearYtUserOAuth,
    saveYtOAuth,
} from "../../services/youtubeMusicCredentials";
import router from "../youtubeMusic";
import { createRouteTestApp } from "./helpers/createRouteTestApp";

const app = createRouteTestApp("/api/ytmusic", router);
const VIDEO = "vid00000001";
const AUDIO = ["stream", "stream-public"];
const privateMarker = "private-fixture";
const path = (route: string) => `/api/ytmusic/${route}/${VIDEO}`;

function barrier() {
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
        release = resolve;
    });
    return { ready, release };
}

function media() {
    const data = new PassThrough();
    return { status: 200, data, headers: { "content-type": "audio/webm" } };
}

beforeEach(() => {
    jest.clearAllMocks();
    mockProxy.mockReset();
    mockInfo.mockReset().mockResolvedValue(recording);
    mockDetail.mockReset().mockResolvedValue({ title: "Test" });
    mockRead.mockResolvedValue({
        userId: "listener",
        ytMusicOAuthJson: "stored",
    });
    mockStatus.mockResolvedValue({ authenticated: true });
    mockSettings.mockResolvedValue({ ytMusicEnabled: true });
});

it.each(AUDIO)(
    "rejects an invalid %s video before reading private state",
    async (route) => {
        mockProxy.mockRejectedValueOnce(new Error(privateMarker));
        const result = await request(app).get(`/api/ytmusic/${route}/short`);
        expect(result.status).toBe(400);
        expect(mockProxy).not.toHaveBeenCalled();
        expect(mockRead).not.toHaveBeenCalled();
        expect(mockLog.mock.calls.flat().join(" ")).not.toContain(
            privateMarker,
        );
        mockProxy.mockReset();
    },
);

it.each(AUDIO)("stops %s when disabled", async (route) => {
    mockSettings.mockResolvedValueOnce({ ytMusicEnabled: false });
    const result = await request(app).get(path(route));
    expect(result.status).toBe(403);
    expect(mockRead).not.toHaveBeenCalled();
    expect(mockProxy).not.toHaveBeenCalled();
});

it.each(["disconnect", "replace"])(
    "discards a reply after listener %s",
    async (action) => {
        const stream = media();
        const entered = barrier(),
            finish = barrier();
        mockProxy.mockImplementationOnce(async () => {
            entered.release();
            await finish.ready;
            stream.data.end(privateMarker);
            return stream;
        });
        const pending = request(app)
            .get(path("stream") + "?quality=high")
            .then((res) => res);
        try {
            await entered.ready;
            if (action === "disconnect") await clearYtUserOAuth("listener");
            else await saveYtOAuth("listener", "fixture");
        } finally {
            finish.release();
        }
        const result = await pending;
        expect(result.status).toBe(401);
        expect(stream.data.destroyed).toBe(true);
        expect(JSON.stringify(result.body)).not.toContain(privateMarker);
    },
);

it("an earlier settings read cannot resume as a replacement listener", async () => {
    const entered = barrier(),
        finish = barrier();
    mockSettings.mockImplementationOnce(async () => {
        entered.release();
        await finish.ready;
        return { ytMusicEnabled: true };
    });
    mockProxy.mockImplementationOnce(async () => {
        const stream = media();
        stream.data.end("bytes");
        return stream;
    });
    const pending = request(app)
        .get(path("stream"))
        .then((res) => res);
    try {
        await entered.ready;
        await clearYtUserOAuth("listener");
    } finally {
        finish.release();
    }
    const result = await pending;
    expect(result.status).toBe(401);
    expect(mockProxy).not.toHaveBeenCalled();
    mockProxy.mockReset();
});

function routeHandler(route: string) {
    const layer = router.stack.find(
        (entry) => entry.route?.path === "/" + route + "/:videoId",
    );
    const handle = layer?.route?.stack.at(-1)?.handle;
    if (!handle) throw new Error("Missing YouTube Music route");
    return handle;
}

function pendingTransport(route: string) {
    const req = Object.assign(new EventEmitter(), {
        params: { videoId: VIDEO },
        user: { id: "listener" },
        query: { quality: "low" },
        headers: {},
    });
    const res = Object.assign(new EventEmitter(), {
        status: jest.fn().mockReturnThis(),
        setHeader: jest.fn(),
        json: jest.fn(),
        end: jest.fn(),
        destroy: jest.fn(),
        headersSent: false,
        removeHeader: jest.fn(),
    });
    const upstream = media();
    const entered = barrier(),
        finish = barrier();
    mockProxy.mockImplementationOnce(async () => {
        entered.release();
        await finish.ready;
        return upstream;
    });
    const next = jest.fn();
    const done = routeHandler(route)(
        req as unknown as Request,
        res as unknown as Response,
        next,
    );
    return { req, res, upstream, entered, finish, done, next };
}

it.each(AUDIO)(
    "aborts %s and releases a late response on disconnect",
    async (route) => {
        const op = pendingTransport(route);
        await op.entered.ready;
        const signal = mockProxy.mock.calls[0][4] as AbortSignal | undefined;
        op.res.emit("close");
        op.finish.release();
        await op.done;
        expect(signal?.aborted).toBe(true);
        expect(op.req.listenerCount("aborted")).toBe(0);
        expect(op.res.listenerCount("close")).toBe(0);
        expect(op.upstream.data.destroyed).toBe(true);
        expect(op.res.status).not.toHaveBeenCalled();
        expect(op.next).not.toHaveBeenCalled();
    },
);

it.each(AUDIO)(
    "keeps %s transport diagnostics out of errors and logs",
    async (route) => {
        mockProxy.mockRejectedValueOnce(new Error(privateMarker));
        const result = await request(app).get(path(route) + "?quality=medium");
        expect(result.status).toBe(500);
        expect(result.text).not.toContain(privateMarker);
        expect(mockLog.mock.calls.flat().join(" ")).not.toContain(
            privateMarker,
        );
    },
);

it.each(AUDIO)(
    "refuses an unexpected %s response before sending headers",
    async (route) => {
        const stream = media();
        stream.data.end("unusable");
        mockProxy.mockResolvedValueOnce({ ...stream, status: 201 });
        const result = await request(app).get(path(route) + "?quality=high");
        expect(result.status).toBe(502);
        expect(result.body).toEqual({ error: "Upstream stream failed" });
        expect(stream.data.destroyed).toBe(true);
    },
);

it.each(AUDIO)(
    "clears audio headers on a pre-body %s failure",
    async (route) => {
        const stream = media();
        mockProxy.mockResolvedValueOnce({
            ...stream,
            status: 206,
            headers: {
                "content-type": "audio/webm",
                "content-range": "bytes 0-3/4",
                "accept-ranges": "bytes",
            },
        });
        stream.data._read = () => stream.data.destroy(new Error(privateMarker));
        const response = await request(app).get(path(route));
        expect(response.status).toBe(502);
        expect(response.headers["content-range"]).toBeUndefined();
        expect(response.headers["accept-ranges"]).toBeUndefined();
        expect(response.headers["content-type"]).toContain("application/json");
        expect(response.body).toEqual({ error: "Upstream stream failed" });
        expect(mockLog.mock.calls.flat().join(" ")).not.toContain(
            privateMarker,
        );
    },
);

it.each(AUDIO)(
    "rejects a non-media %s response without sending its contents",
    async (route) => {
        const stream = media();
        stream.data.end(privateMarker);
        mockProxy.mockResolvedValueOnce({
            ...stream,
            headers: { "content-type": "text/html" },
        });
        const response = await request(app).get(path(route));
        expect(response.status).toBe(502);
        expect(response.text).not.toContain(privateMarker);
    },
);

it.each(AUDIO)(
    "rejects ambiguous %s quality parameters before playback",
    async (route) => {
        const stream = media();
        stream.data.end("data");
        mockProxy.mockResolvedValueOnce(stream);
        const result = await request(app).get(
            path(route) + "?quality=high&quality=low",
        );
        expect(result.status).toBe(400);
        expect(mockProxy).not.toHaveBeenCalled();
    },
);

it("limits quality fallback logs to the operation", async () => {
    mockRead
        .mockImplementationOnce(async () => ({
            userId: "listener",
            ytMusicOAuthJson: "stored",
        }))
        .mockRejectedValueOnce(new Error(privateMarker));
    const stream = media();
    stream.data.end("data");
    mockProxy.mockResolvedValueOnce(stream);
    expect((await request(app).get(path("stream"))).status).toBe(200);
    expect(mockProxy.mock.calls[0][2]).toBe("high");
    expect(mockLog.mock.calls.flat().join(" ")).not.toContain(privateMarker);
});

it.each(AUDIO)(
    "cleans up a %s response transport error after handoff",
    async (route) => {
        const op = pendingTransport(route);
        await op.entered.ready;
        op.finish.release();
        await op.done;
        expect(op.req.listenerCount("aborted")).toBe(0);
        expect(op.res.status).toHaveBeenCalledWith(200);
        op.res.emit("error", new Error(privateMarker));
        expect(op.upstream.data.destroyed).toBe(true);
        expect(op.res.json).not.toHaveBeenCalled();
        expect(op.res.listenerCount("close")).toBe(0);
        expect(op.res.listenerCount("error")).toBe(0);
        expect(op.next).not.toHaveBeenCalled();
        expect(mockLog.mock.calls.flat().join(" ")).not.toContain(
            privateMarker,
        );
    },
);

it.each(AUDIO)("does not pipe a retired %s body", async (route) => {
    const op = pendingTransport(route);
    await op.entered.ready;
    op.upstream.data.destroy();
    op.finish.release();
    await op.done;
    expect(op.res.status).toHaveBeenCalledWith(502);
    expect(op.next).not.toHaveBeenCalled();
});

it.each([false, true])(
    "handles a silent premature close with headersSent=%s",
    async (sent) => {
        const op = pendingTransport("stream");
        await op.entered.ready;
        op.finish.release();
        await op.done;
        op.res.headersSent = sent;
        const closed = new Promise<void>((resolve) =>
            op.upstream.data.once("close", resolve),
        );
        op.upstream.data.destroy();
        await closed;
        expect(op.res.end).not.toHaveBeenCalled();
        if (sent) {
            expect(op.res.destroy).toHaveBeenCalledTimes(1);
            expect(op.res.json).not.toHaveBeenCalled();
            return;
        }
        expect(op.res.status).toHaveBeenLastCalledWith(502);
        expect(op.res.json).toHaveBeenCalledTimes(1);
    },
);

it.each([
    "audio/webm",
    "audio/mp4",
    "application/octet-stream",
    "multipart/byteranges; boundary=example",
])("keeps the sidecar response media type %s", async (contentType) => {
    const op = pendingTransport("stream-public");
    await op.entered.ready;
    op.upstream.headers["content-type"] = contentType;
    op.finish.release();
    await op.done;
    expect(op.res.setHeader).toHaveBeenCalledWith("content-type", contentType);
    op.res.emit("finish");
    expect(op.upstream.data.destroyed).toBe(true);
    expect(op.res.json).not.toHaveBeenCalled();
});

it.each(AUDIO)("rejects untyped audio from %s", async (route) => {
    const stream = media();
    stream.data.end(privateMarker);
    mockProxy.mockResolvedValueOnce({ ...stream, headers: {} });
    const response = await request(app).get(path(route));
    expect(response.status).toBe(502);
    expect(stream.data.destroyed).toBe(true);
});

it.each(AUDIO)(
    "rejects unsupported %s quality before accessing settings",
    async (route) => {
        const stream = media();
        stream.data.end("bytes");
        mockProxy.mockResolvedValueOnce(stream);
        const response = await request(app).get(
            path(route) + "?quality=invalid",
        );
        expect(response.status).toBe(400);
        expect(mockSettings).not.toHaveBeenCalled();
        expect(mockProxy).not.toHaveBeenCalled();
    },
);

it.each(AUDIO)("honors quality case and spaces on %s", async (route) => {
    const stream = media();
    stream.data.end("bytes");
    mockProxy.mockResolvedValueOnce(stream);
    const response = await request(app).get(path(route) + "?quality=%20LoW%20");
    expect(response.status).toBe(200);
    expect(mockProxy.mock.calls[0][2]).toBe("low");
});

it.each(AUDIO)(
    "skips %s transport work when the request has already ended",
    async (route) => {
        const req = Object.assign(new EventEmitter(), {
            aborted: true,
            user: { id: "listener" },
        });
        const res = Object.assign(new EventEmitter(), { status: jest.fn() });
        const next = jest.fn();
        await routeHandler(route)(
            req as unknown as Request,
            res as unknown as Response,
            next,
        );
        expect(mockSettings).not.toHaveBeenCalled();
        expect(mockRead).not.toHaveBeenCalled();
        expect(mockProxy).not.toHaveBeenCalled();
        expect(res.status).not.toHaveBeenCalled();
        expect(res.listenerCount("close")).toBe(0);
        expect(next).not.toHaveBeenCalled();
    },
);

const META = ["stream-info", "stream-info-public"];
const DETAILS = ["album", "artist", "song"];
const recording = {
    videoId: VIDEO,
    abr: 170,
    acodec: "opus",
    duration: 200,
    content_type: "webm",
};

it.each(META)(
    "rejects an invalid %s ID before personal reads",
    async (route) => {
        const result = await request(app).get(
            "/api/ytmusic/" + route + "/short",
        );
        expect(result.status).toBe(400);
        expect(mockSettings).not.toHaveBeenCalled();
        expect(mockRead).not.toHaveBeenCalled();
        expect(mockInfo).not.toHaveBeenCalled();
    },
);

it.each(META)(
    "rejects a repeated %s quality before accessing settings",
    async (route) => {
        const result = await request(app).get(
            path(route) + "?quality=high&quality=low",
        );
        expect(result.status).toBe(400);
        expect(mockSettings).not.toHaveBeenCalled();
        expect(mockInfo).not.toHaveBeenCalled();
    },
);

it.each(META)(
    "uses the active identity for %s and returns display fields alone",
    async (route) => {
        mockInfo.mockResolvedValueOnce({
            ...recording,
            url: privateMarker,
            expires_at: 999,
        });
        const result = await request(app).get(path(route) + "?quality=low");
        const identity = route === "stream-info" ? "listener" : "__public__";
        expect(result.status).toBe(200);
        expect(result.body).toStrictEqual(recording);
        expect(mockInfo).toHaveBeenCalledWith(
            identity,
            VIDEO,
            "low",
            expect.any(AbortSignal),
        );
        if (identity === "__public__") expect(mockRead).not.toHaveBeenCalled();
    },
);

it.each(META)("sanitizes errors from %s", async (route) => {
    mockInfo.mockRejectedValueOnce(new Error(privateMarker));
    const result = await request(app).get(path(route) + "?quality=low");
    expect(result.status).toBe(500);
    expect(result.body).toStrictEqual({ error: "Failed to get stream info" });
    expect(mockLog.mock.calls.flat().join(" ")).not.toContain(privateMarker);
});

it.each([400, 503, 504])(
    "keeps metadata status %i without provider details",
    async (status) => {
        mockInfo.mockRejectedValueOnce({
            response: { status, data: privateMarker },
        });
        const result = await request(app).get(path("stream-info"));
        expect(result.status).toBe(status);
        expect(result.text).not.toContain(privateMarker);
    },
);

it.each(["disconnect", "replace"])(
    "retires pending metadata on listener %s",
    async (action) => {
        const entered = barrier();
        const finish = barrier();
        mockInfo.mockImplementationOnce(async () => {
            entered.release();
            await finish.ready;
            return recording;
        });
        const pending = request(app)
            .get(path("stream-info") + "?quality=high")
            .then((res) => res);
        try {
            await entered.ready;
            if (action === "disconnect") await clearYtUserOAuth("listener");
            else await saveYtOAuth("listener", "fixture");
        } finally {
            finish.release();
        }
        const result = await pending;
        expect(result.status).toBe(401);
        expect(result.body.videoId).toBeUndefined();
        expect(mockInfo.mock.calls[0][3]?.aborted).toBe(true);
    },
);

it.each([...META, "song"])(
    "cancels an abandoned %s request before the sidecar responds",
    async (route) => {
        const entered = barrier();
        const finish = barrier();
        const req = Object.assign(new EventEmitter(), {
            user: { id: "listener" },
            params: { videoId: VIDEO },
            query: { quality: "low" },
            headers: {},
        });
        const res = Object.assign(new EventEmitter(), {
            status: jest.fn().mockReturnThis(),
            json: jest.fn(),
        });
        const lookup = route === "song" ? mockDetail : mockInfo;
        lookup.mockImplementationOnce(async () => {
            entered.release();
            await finish.ready;
            return recording;
        });
        const next = jest.fn();
        const done = routeHandler(route)(
            req as unknown as Request,
            res as unknown as Response,
            next,
        );
        await entered.ready;
        const signal = lookup.mock.calls[0].at(-1) as AbortSignal | undefined;
        res.emit("close");
        finish.release();
        await done;
        expect(signal?.aborted).toBe(true);
        expect(res.json).not.toHaveBeenCalled();
        expect(next).not.toHaveBeenCalled();
        expect(req.listenerCount("aborted")).toBe(0);
        expect(res.listenerCount("close")).toBe(0);
    },
);

it.each(["song/short", "album/one%2Ftwo", "artist/one%5Ctwo", "artist/%0A"])(
    "rejects malformed %s before settings and account reads",
    async (tail) => {
        const result = await request(app).get("/api/ytmusic/" + tail);
        expect(result.status).toBe(400);
        expect(mockSettings).not.toHaveBeenCalled();
        expect(mockRead).not.toHaveBeenCalled();
        expect(mockDetail).not.toHaveBeenCalled();
    },
);

it.each(DETAILS)(
    "discards listener-specific %s data after disconnect",
    async (route) => {
        mockDetail.mockImplementationOnce(async () => {
            await clearYtUserOAuth("listener");
            return { title: privateMarker };
        });
        const result = await request(app).get(path(route));
        expect(result.status).toBe(401);
        expect(result.text).not.toContain(privateMarker);
        expect(mockDetail.mock.calls[0][2]?.aborted).toBe(true);
    },
);

it.each(DETAILS)(
    "retires a pending %s settings check on account replacement",
    async (route) => {
        mockSettings.mockImplementationOnce(async () => {
            await saveYtOAuth("listener", "fixture");
            return { ytMusicEnabled: true };
        });
        const result = await request(app).get(path(route));
        expect(result.status).toBe(401);
        expect(mockDetail).not.toHaveBeenCalled();
    },
);

it.each([404, 429, 503, 504])(
    "keeps catalog status %i private diagnostics out of replies and logs",
    async (status) => {
        mockDetail.mockRejectedValueOnce(
            Object.assign(new Error(privateMarker), {
                response: { status, data: privateMarker },
            }),
        );
        const result = await request(app).get(path("song"));
        expect(result.status).toBe(status);
        expect(result.text).not.toContain(privateMarker);
        expect(mockLog.mock.calls.flat().join(" ")).not.toContain(
            privateMarker,
        );
    },
);

it("logs an internal catalog failure without its provider error", async () => {
    mockDetail.mockRejectedValueOnce(new Error(privateMarker));
    const result = await request(app).get(path("artist"));
    expect(result.status).toBe(500);
    expect(result.text).not.toContain(privateMarker);
    expect(mockLog.mock.calls.flat().join(" ")).not.toContain(privateMarker);
});
