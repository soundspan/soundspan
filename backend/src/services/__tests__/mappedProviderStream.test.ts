import { EventEmitter } from "node:events";
import { Readable, Writable } from "node:stream";
import type { Request, Response } from "express";

const mockTidalStream = jest.fn();
const mockYtMusicStream = jest.fn();

const mockTidalEnabled = jest.fn();
const mockAvailable = jest.fn();
const mockSettings = jest.fn();
const mockListener = jest.fn();
const mockTidalStatus = jest.fn();
const mockYtStatus = jest.fn();
const mockDrop = jest.fn();

jest.mock("../../utils/db", () => ({
    prisma: {
        systemSettings: { findUnique: async () => null },
        userSettings: {
            findUnique: mockListener,
            update: mockDrop,
            upsert: mockDrop,
        },
    },
}));
jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: mockSettings,
}));
jest.mock("../../config", () => ({ config: { nodeEnv: "test" } }));
jest.mock("../../utils/encryption", () => ({
    decrypt: () => "fixture",
    encrypt: () => "fixture",
}));
jest.mock("../../utils/logger", () => ({
    logger: {
        child: () => ({
            debug: jest.fn(),
            info: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
        }),
    },
}));

jest.mock("../tidalStreaming", () => ({
    tidalStreamingService: {
        getStreamProxy: mockTidalStream,
        isEnabled: mockTidalEnabled,
        isAvailable: mockAvailable,
        checkSidecarAuthStatus: mockTidalStatus,
        clearAuth: mockDrop,
        restoreOAuth: mockDrop,
    },
}));
jest.mock("../youtubeMusic", () => ({
    ytMusicService: {
        getStreamProxy: mockYtMusicStream,
        getAuthStatus: mockYtStatus,
        clearAuth: mockDrop,
        restoreOAuthWithCredentials: mockDrop,
    },
}));

import { serveMappedProviderStream } from "../mappedProviderStream";

function responseSink(): Response {
    const sink = new Writable({
        write(_chunk, _encoding, callback) {
            callback();
        },
    }) as Writable & Partial<Response>;
    sink.headersSent = false;
    sink.status = jest.fn(() => sink as unknown as Response);
    sink.setHeader = jest.fn();
    return sink as unknown as Response;
}

function failingBody(res: Response, afterBytes: boolean): Readable {
    let read = false;
    return new Readable({
        read() {
            if (read) return;
            read = true;
            if (afterBytes) {
                (res as Response & { headersSent: boolean }).headersSent = true;
                this.push(Buffer.from("audio"));
            }
            this.destroy(new Error("upstream body failed"));
        },
    });
}

const tidal = { source: "tidal", tidalTrackId: 42 } as const;
const youtube = { source: "ytmusic", youtubeVideoId: "video-12345" } as const;

function mapped(fallback: typeof tidal | typeof youtube, res = responseSink()) {
    return serveMappedProviderStream({
        req: { headers: { range: "bytes=0-99" } } as Request,
        res,
        userId: "user-1",
        quality: "low",
        fallback,
    });
}

function readyProvider() {
    jest.clearAllMocks();
    mockListener.mockResolvedValue({
        userId: "user-1",
        tidalOAuthJson: "fixture",
        ytMusicOAuthJson: "fixture",
    });
    mockTidalEnabled.mockResolvedValue(true);
    mockSettings.mockResolvedValue({ ytMusicEnabled: true });
    mockAvailable.mockResolvedValue(true);
    mockTidalStatus.mockResolvedValue(true);
    mockYtStatus.mockResolvedValue({ authenticated: true });
    mockDrop.mockResolvedValue(true);
    mockTidalStream.mockReset().mockResolvedValue(null);
    mockYtMusicStream.mockReset().mockResolvedValue(null);
}

function audio() {
    return {
        status: 206,
        headers: {
            "content-range": "bytes 0-4/20",
            "content-type": "audio/webm",
        },
        data: Readable.from([Buffer.from("audio")]),
    };
}

function testDisabled() {
    it.each([tidal, youtube])(
        "skips disabled $source without restoring any listener",
        async (fallback) => {
            mockTidalEnabled.mockResolvedValue(false);
            mockSettings.mockResolvedValue({ ytMusicEnabled: false });
            const result = await mapped(fallback);
            expect(result.status).toBe("unavailable");
            expect(mockListener).not.toHaveBeenCalled();
            expect(mockTidalStream).not.toHaveBeenCalled();
            expect(mockYtMusicStream).not.toHaveBeenCalled();
        },
    );

    it("requires a saved TIDAL grant even when a sidecar still has a session", async () => {
        mockListener.mockResolvedValue(null);
        const result = await mapped(tidal);
        expect(result.status).toBe("unavailable");
        expect(mockTidalStatus).not.toHaveBeenCalled();
        expect(mockTidalStream).not.toHaveBeenCalled();
    });

    it("leaves original quality to the YouTube Music sidecar default", async () => {
        mockYtMusicStream.mockResolvedValueOnce(audio());
        const result = await serveMappedProviderStream({
            req: { headers: {} } as Request,
            res: responseSink(),
            quality: "original",
            userId: "user-1",
            fallback: youtube,
        });
        expect(result.status).toBe("served");
        expect(mockYtMusicStream.mock.calls[0][2]).toBeUndefined();
    });

    it("can still play a public YouTube Music replacement without a link", async () => {
        mockListener.mockResolvedValue(null);
        mockYtMusicStream.mockResolvedValueOnce(audio());
        expect((await mapped(youtube)).status).toBe("served");
        expect(mockYtMusicStream.mock.calls[0]?.[0]).toBe("__public__");
        expect(mockYtStatus).not.toHaveBeenCalled();
    });

    it("plays mapped TIDAL audio despite a failed health probe", async () => {
        mockAvailable.mockResolvedValue(false);
        mockTidalStream.mockResolvedValueOnce(audio());
        expect((await mapped(tidal)).status).toBe("served");
        expect(mockAvailable).not.toHaveBeenCalled();
    });
}

async function retire(
    fallback: typeof tidal | typeof youtube,
    replace: boolean,
) {
    if (fallback.source === "tidal") {
        const service = await import("../tidalCredentials");
        if (replace)
            await service.saveTidalOAuth("user-1", "fixture", async () => true);
        else await service.clearTidalUserOAuth("user-1");
    } else {
        const service = await import("../youtubeMusicCredentials");
        if (replace) await service.saveYtOAuth("user-1", "fixture");
        else await service.clearYtUserOAuth("user-1");
    }
}

// The regular test instance disables the connection cache. Exercise the production
// cache lifetime in an isolated module registry with the same synthetic providers.
function checkCachedPlayback(mode: "linked" | "public" | "retired") {
    return jest.isolateModulesAsync(async () => {
        const { config } = jest.requireMock<{ config: { nodeEnv: string } }>(
            "../../config",
        );
        config.nodeEnv = "production";
        const { saveYtOAuth } =
            await import("../youtubeMusicCredentials").finally(() => {
                config.nodeEnv = "test";
            });
        const { serveMappedProviderStream: serve } =
            await import("../mappedProviderStream");
        const play = () =>
            serve({
                req: { headers: {} } as Request,
                res: responseSink(),
                quality: "low",
                userId: "user-1",
                fallback: youtube,
            });
        if (mode === "public") mockListener.mockResolvedValue(null);
        mockYtMusicStream.mockImplementationOnce(async () => {
            if (mode === "retired") await saveYtOAuth("user-1", "fixture");
            throw Object.assign(new Error("Unauthorized"), {
                response: { status: 401 },
            });
        });
        expect((await play()).status).toBe(
            mode === "retired" ? "unavailable" : "failed",
        );
        mockYtMusicStream.mockResolvedValueOnce(audio());
        expect((await play()).status).toBe("served");
        expect(mockListener).toHaveBeenCalledTimes(mode === "linked" ? 2 : 1);
        expect(mockYtMusicStream.mock.calls[1]?.[0]).toBe(
            mode === "public" ? "__public__" : "user-1",
        );
    });
}

function testSessionLifetime() {
    it.each(["linked", "public", "retired"] as const)(
        "rechecks only an active linked account after a %s 401",
        checkCachedPlayback,
    );
    it.each([
        { fallback: tidal, replace: true, provider: "TIDAL" },
        { fallback: tidal, replace: false, provider: "TIDAL" },
        { fallback: youtube, replace: true, provider: "YouTube" },
        { fallback: youtube, replace: false, provider: "YouTube" },
    ])(
        "closes a late $provider stream after retiring the account (replace=$replace)",
        async ({ fallback, replace }) => {
            const open =
                fallback.source === "tidal"
                    ? mockTidalStream
                    : mockYtMusicStream;
            const res = responseSink();
            const stream = audio();
            open.mockImplementationOnce(async () => {
                await retire(fallback, replace);
                return stream;
            });
            const result = await mapped(fallback, res);
            expect(open).toHaveBeenCalledTimes(1);
            expect(mockDrop).toHaveBeenCalled();
            expect(stream.data.destroyed).toBe(true);
            expect(result.status).toBe("unavailable");
            expect(res.status).not.toHaveBeenCalled();
            expect(res.listenerCount("error")).toBe(0);
        },
    );

    it.each([tidal, youtube])(
        "retires a delayed $source setting after disconnect",
        async (fallback) => {
            const enabled =
                fallback.source === "tidal" ? mockTidalEnabled : mockSettings;
            enabled.mockImplementationOnce(async () => {
                await retire(fallback, false);
                return fallback.source === "tidal"
                    ? true
                    : { ytMusicEnabled: true };
            });
            expect((await mapped(fallback)).status).toBe("unavailable");
            expect(mockDrop).toHaveBeenCalled();
            expect(mockListener).not.toHaveBeenCalled();
            expect(mockTidalStream).not.toHaveBeenCalled();
            expect(mockYtMusicStream).not.toHaveBeenCalled();
        },
    );
}

function testClosed() {
    it("stops further fallbacks when the request was already aborted", async () => {
        const res = responseSink();
        const result = await serveMappedProviderStream({
            req: { headers: {}, aborted: true } as Request,
            res,
            userId: "user-1",
            quality: "high",
            fallback: tidal,
        });
        expect(result).toMatchObject({
            status: "failed",
            responseState: { destroyed: true },
        });
        expect(res.destroyed).toBe(true);
        expect(mockTidalEnabled).not.toHaveBeenCalled();
        expect(mockTidalStream).not.toHaveBeenCalled();
    });

    it.each([tidal, youtube])(
        "skips an already closed response for $source",
        async (fallback) => {
            const res = responseSink();
            res.destroy();
            const result = await mapped(fallback, res);
            expect(result).toMatchObject({
                status: "failed",
                responseState: { destroyed: true },
            });
            expect(mockTidalStream).not.toHaveBeenCalled();
            expect(mockYtMusicStream).not.toHaveBeenCalled();
            expect(mockSettings).not.toHaveBeenCalled();
            expect(mockTidalEnabled).not.toHaveBeenCalled();
        },
    );
}

function testSetupCancellation() {
    it.each([tidal, youtube])(
        "stops when the client closes during $source settings",
        async (fallback) => {
            const res = responseSink();
            const enabled =
                fallback.source === "tidal" ? mockTidalEnabled : mockSettings;
            enabled.mockImplementationOnce(async () => {
                res.destroy();
                await new Promise<void>((resolve) =>
                    res.once("close", resolve),
                );
                return fallback.source === "tidal"
                    ? true
                    : { ytMusicEnabled: true };
            });
            const result = await mapped(fallback, res);
            expect(result).toMatchObject({
                status: "failed",
                responseState: { destroyed: true },
            });
            expect(mockListener).not.toHaveBeenCalled();
            expect(mockAvailable).not.toHaveBeenCalled();
            expect(mockTidalStream).not.toHaveBeenCalled();
            expect(mockYtMusicStream).not.toHaveBeenCalled();
        },
    );

    it("ends an aborted request even when the audio service rejects before headers", async () => {
        const req = Object.assign(new EventEmitter(), {
            headers: {},
        }) as Request;
        const res = responseSink();
        mockYtMusicStream.mockImplementationOnce(async () => {
            req.emit("aborted");
            throw new Error("gone");
        });
        const result = await serveMappedProviderStream({
            req,
            res,
            userId: "user-1",
            quality: "low",
            fallback: youtube,
        });
        expect(result).toMatchObject({
            status: "failed",
            responseState: { destroyed: true },
        });
        expect(req.listenerCount("aborted")).toBe(0);
        expect(res.listenerCount("error")).toBe(0);
        expect(res.status).not.toHaveBeenCalled();
    });
}

function testAudioHeaders() {
    it("excludes malformed headers before setting status or sending any other headers", async () => {
        const res = responseSink();
        const stream = audio();
        mockTidalStream.mockResolvedValueOnce({
            ...stream,
            headers: {
                "content-type": "audio/flac",
                "content-range": "broken\nline",
            },
        });
        const result = await mapped(tidal, res);
        expect(result.status).toBe("failed");
        expect(stream.data.destroyed).toBe(true);
        expect(res.setHeader).not.toHaveBeenCalled();
        expect(res.status).not.toHaveBeenCalled();
    });

    it.each([204, 401, 502])(
        "rejects a non-stream status %i",
        async (status) => {
            const res = responseSink();
            const stream = audio();
            mockYtMusicStream.mockResolvedValueOnce({ ...stream, status });
            const result = await mapped(youtube, res);
            expect(result.status).toBe("failed");
            expect(stream.data.destroyed).toBe(true);
            expect(res.status).not.toHaveBeenCalled();
        },
    );

    it("forwards only media headers on a partial response", async () => {
        const res = responseSink();
        const stream = audio();
        mockTidalStream.mockResolvedValueOnce({
            ...stream,
            headers: {
                ...stream.headers,
                "content-length": 5,
                "x-debug": "private-marker",
                "set-cookie": "private-marker",
            },
        });
        expect((await mapped(tidal, res)).status).toBe("served");
        expect(res.status).toHaveBeenCalledWith(206);
        expect(res.setHeader).toHaveBeenCalledWith(
            "content-range",
            "bytes 0-4/20",
        );
        expect(res.setHeader).toHaveBeenCalledWith("content-length", "5");
        expect(res.setHeader).toHaveBeenCalledWith(
            "content-type",
            "audio/webm",
        );
        expect(res.setHeader).toHaveBeenCalledTimes(3);
    });
}

function testPending() {
    it.each([tidal, youtube])(
        "cancels pending $source setup and disposes a late body",
        async (fallback) => {
            const open =
                fallback.source === "tidal"
                    ? mockTidalStream
                    : mockYtMusicStream;
            const res = responseSink();
            const stream = audio();
            let started!: () => void;
            const entered = new Promise<void>((resolve) => {
                started = resolve;
            });
            let done!: () => void;
            const wait = new Promise<void>((resolve) => {
                done = resolve;
            });
            open.mockImplementationOnce(async () => {
                started();
                await wait;
                return stream;
            });
            const pending = mapped(fallback, res);
            await entered;
            res.destroy();
            await new Promise<void>((resolve) => res.once("close", resolve));
            done();
            const result = await pending;
            expect(open.mock.calls[0]?.[4]?.aborted).toBe(true);
            expect(stream.data.destroyed).toBe(true);
            expect(res.status).not.toHaveBeenCalled();
            expect(result).toMatchObject({
                status: "failed",
                responseState: { destroyed: true },
            });
            expect(res.listenerCount("error")).toBe(0);
        },
    );

    it("never forwards a provider error body or its diagnostics to the route logger", async () => {
        mockTidalStream.mockRejectedValueOnce(new Error("private-marker"));
        const result = await mapped(tidal);
        expect(result.status).toBe("failed");
        if (result.status === "failed")
            expect(String(result.failure)).not.toContain("private-marker");
    });
}

function testBody() {
    it("disposes the body when a response header is rejected", async () => {
        const response = audio();
        mockYtMusicStream.mockResolvedValueOnce(response);
        const res = responseSink();
        res.setHeader = jest.fn(() => {
            throw new Error("private-marker");
        });
        const result = await mapped(youtube, res);
        expect(result.status).toBe("failed");
        expect(response.data.destroyed).toBe(true);
    });

    it.each([false, true])(
        "reports a destroyed response when the body fails afterBytes=%s",
        async (afterBytes) => {
            const res = responseSink();
            mockTidalStream.mockResolvedValueOnce({
                status: 200,
                headers: { "content-type": "audio/flac" },
                data: failingBody(res, afterBytes),
            });

            const result = await serveMappedProviderStream({
                req: { headers: {} } as Request,
                res,
                userId: "user-1",
                quality: "high",
                fallback: { source: "tidal", tidalTrackId: 42 },
            });

            expect(result).toMatchObject({
                status: "failed",
                responseState: {
                    headersSent: afterBytes,
                    destroyed: true,
                },
            });
            expect(mockTidalStream).toHaveBeenCalledWith(
                "user-1",
                42,
                "high",
                undefined,
                expect.any(AbortSignal),
            );
        },
    );
}

describe("mapped provider stream", () => {
    beforeEach(readyProvider);
    describe("availability and account", testDisabled);
    describe("account lifetime", testSessionLifetime);
    describe("closed connections", testClosed);
    describe("cancelled setup", testSetupCancellation);
    describe("status and headers", testAudioHeaders);
    describe("late replies", testPending);
    describe("failed handoff", testBody);

    it.each(["text/html", undefined])(
        "discards invalid YouTube content type %s before sending headers",
        async (contentType) => {
            const res = responseSink();
            const stream = audio();
            mockYtMusicStream.mockResolvedValueOnce({
                ...stream,
                headers: { "content-type": contentType },
            });
            expect((await mapped(youtube, res)).status).toBe("failed");
            expect(stream.data.destroyed).toBe(true);
            expect(res.status).not.toHaveBeenCalled();
            expect(res.setHeader).not.toHaveBeenCalled();
        },
    );

    it("passes the selected YouTube identity and quality", async () => {
        const res = responseSink();
        mockYtMusicStream.mockResolvedValueOnce({
            status: 200,
            headers: { "content-type": "audio/mp4" },
            data: Readable.from([Buffer.from("audio")]),
        });

        await serveMappedProviderStream({
            req: { headers: { range: "bytes=0-99" } } as Request,
            res,
            userId: "user-1",
            quality: "low",
            fallback: { source: "ytmusic", youtubeVideoId: "video-12345" },
        });

        expect(mockYtMusicStream).toHaveBeenCalledWith(
            "user-1",
            "video-12345",
            "low",
            "bytes=0-99",
            expect.any(AbortSignal),
        );
    });
});
