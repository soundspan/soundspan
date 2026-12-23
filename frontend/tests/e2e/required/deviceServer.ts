import { createHash, randomUUID } from "node:crypto";
import {
    createServer,
    request as forward,
    type IncomingMessage,
    type Server,
    type ServerResponse,
} from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { silence } from "../fixtures/audio";

/**
 * One origin with a fixture API in front of the production Next server. A
 * test takes it down by closing its socket. Request interception cannot do
 * this, because it can still answer a page that is offline.
 */

const NEXT_PORT = 41820;
const PART_SIZE = 64 * 1024;
const VERSION = `${"a".repeat(32)}-${"b".repeat(32)}`;
const PART_COUNT = Math.ceil(silence.length / PART_SIZE);

export const album = {
    id: "device-album",
    title: "Saved album",
    owned: true,
    source: "local",
    coverArt: "device-cover",
    artist: { id: "artist", name: "Artist" },
};
export const albumTracks = ["Opening", "Middle", "Closing"].map(
    (title, at) => ({
        id: `device-${at}`,
        title,
        trackNo: at + 1,
        discNo: 1,
        duration: 30,
        artist: album.artist,
        filePath: `device-${at}.wav`,
        source: "local",
    }),
);

/** One transparent pixel. */
const cover = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
);

interface PlayReport {
    playId: string;
    trackId: string;
    playedAt?: string;
}

interface Reply {
    status?: number;
    json?: unknown;
    bytes?: Buffer;
    headers?: Record<string, string>;
}

const profile = (username: string) => ({
    id: username,
    username,
    role: "user",
    onboardingComplete: true,
});

async function readJson(request: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString();
    return text ? JSON.parse(text) : null;
}

export class DeviceServer {
    readonly password = randomUUID();
    readonly plays: PlayReport[] = [];
    /** Parts that were requested, as "<track id>/<index>". */
    readonly parts: string[] = [];
    /** Part that answers with a server error, or null. */
    failingPart: string | null = null;
    private readonly sessions = new Map<string, string>();
    private readonly sockets = new Set<Socket>();
    private server: Server | null = null;
    private port = 0;

    get url(): string {
        return `http://127.0.0.1:${this.port}`;
    }

    async start(): Promise<void> {
        const server = createServer((request, response) => {
            void this.handle(request, response).catch(() => response.destroy());
        });
        server.on("connection", (socket) => {
            this.sockets.add(socket);
            socket.on("close", () => this.sockets.delete(socket));
        });
        server.on("upgrade", (_request, socket) => socket.destroy());
        await new Promise<void>((resolve) =>
            server.listen(this.port, "127.0.0.1", resolve),
        );
        this.port = (server.address() as AddressInfo).port;
        this.server = server;
    }

    async stop(): Promise<void> {
        const { server } = this;
        this.server = null;
        if (!server) return;
        const closed = new Promise((resolve) => server.close(resolve));
        for (const socket of this.sockets) socket.destroy();
        await closed;
    }

    private async handle(
        request: IncomingMessage,
        response: ServerResponse,
    ): Promise<void> {
        const url = new URL(request.url ?? "/", this.url);
        if (!url.pathname.startsWith("/api/")) {
            return this.proxy(request, response);
        }
        const body = await readJson(request);
        const reply = this.answer(request, url, body);
        const { status = 200, json, bytes, headers } = reply;
        response.writeHead(status, {
            "Content-Type": bytes
                ? "application/octet-stream"
                : "application/json",
            ...headers,
        });
        response.end(bytes ?? JSON.stringify(json ?? null));
    }

    /** Enforces the content policy that Next only reports by default. */
    private proxy(request: IncomingMessage, response: ServerResponse): void {
        const upstream = forward(
            {
                host: "127.0.0.1",
                port: NEXT_PORT,
                path: request.url,
                method: request.method,
                headers: request.headers,
            },
            (answer) => {
                const headers = { ...answer.headers };
                const policy = headers["content-security-policy-report-only"];
                delete headers["content-security-policy-report-only"];
                if (policy) headers["content-security-policy"] = policy;
                response.writeHead(answer.statusCode ?? 502, headers);
                answer.pipe(response);
            },
        );
        upstream.on("error", () => response.destroy());
        request.pipe(upstream);
    }

    private answer(request: IncomingMessage, url: URL, body: unknown): Reply {
        const path = url.pathname.slice("/api".length);
        const user = this.sessions.get(request.headers.authorization ?? "");
        if (path === "/auth/login") return this.signIn(body);
        if (path === "/auth/logout") return { json: { ok: true } };
        if (path === "/auth/config") {
            return { json: { localLoginEnabled: true, oidcEnabled: false } };
        }
        if (path === "/onboarding/status")
            return { json: { hasAccount: true } };
        if (path.includes("/cover-art")) {
            // Only a request for this device carries the bearer token.
            return user
                ? { bytes: cover, headers: { "Content-Type": "image/png" } }
                : { status: 404 };
        }
        if (!user) return { status: 401, json: { code: "AUTH_REQUIRED" } };
        if (path === "/auth/me") return { json: profile(user) };
        if (path.endsWith("/stream")) {
            return { bytes: silence, headers: { "Content-Type": "audio/wav" } };
        }
        if (path === "/plays" && request.method === "POST") {
            this.plays.push(body as PlayReport);
            return { json: {} };
        }
        return this.answerLibrary(path, url, body);
    }

    private signIn(body: unknown): Reply {
        const { username, password } = body as Record<string, string>;
        if (password !== this.password) {
            return { status: 401, json: { error: "Invalid credentials" } };
        }
        const token = randomUUID();
        this.sessions.set(`Bearer ${token}`, username);
        return {
            json: {
                token,
                refreshToken: randomUUID(),
                user: profile(username),
            },
        };
    }

    private answerLibrary(path: string, url: URL, body: unknown): Reply {
        if (path === `/library/albums/${album.id}`) {
            return { json: { ...album, tracks: albumTracks } };
        }
        if (path === "/system/features") return { json: {} };
        if (path === "/playback-state") return { json: null };
        if (path === "/offline/reconcile") {
            const { tracks } = body as { tracks: { trackId: string }[] };
            return {
                json: {
                    tracks: tracks.map((row) => ({ ...row, status: "ok" })),
                },
            };
        }
        const [, trackId, action, index] =
            /^\/offline\/tracks\/([^/]+)\/(prepare|parts)(?:\/(\d+))?$/.exec(
                path,
            ) ?? [];
        if (action === "prepare") return { json: describeFile(trackId) };
        if (action === "parts") return this.answerPart(trackId, index, url);
        return { json: [] };
    }

    private answerPart(trackId: string, index: string, url: URL): Reply {
        const name = `${trackId}/${index}`;
        this.parts.push(name);
        if (name === this.failingPart) return { status: 404 };
        if (url.searchParams.get("version") !== VERSION) return { status: 409 };
        const start = Number(index) * PART_SIZE;
        const bytes = silence.subarray(start, start + PART_SIZE);
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        return { bytes, headers: { "X-Content-SHA256": sha256 } };
    }
}

export const partsPerTrack = PART_COUNT;

function describeFile(trackId: string) {
    return {
        trackId,
        version: VERSION,
        byteLength: silence.length,
        mimeType: "audio/wav",
        quality: "original",
        partSize: PART_SIZE,
        partCount: PART_COUNT,
    };
}
