/**
 * Socket.IO client wrapper for Listen Together.
 *
 * Manages the connection lifecycle to the `/listen-together` namespace,
 * provides typed event helpers, and handles auto-reconnect.
 */

import { io, type Socket } from "socket.io-client";
import { api } from "./api";
import { frontendLogger } from "./logger";
import type {
    CanonicalMediaProviderIdentity,
    CanonicalMediaSource,
    RemoteMediaSource,
    ResolvedMediaSource,
} from "@soundspan/media-metadata-contract";

const log = frontendLogger.child("ListenTogetherSocket");

// ---------------------------------------------------------------------------
// Server → Client event types
// ---------------------------------------------------------------------------

export interface SyncQueueItem {
    id: string;
    title: string;
    duration: number;
    loudnessLufs?: number | null;
    truePeakDb?: number | null;
    artist: { id: string; name: string };
    album: {
        id: string;
        title: string;
        coverArt: string | null;
        albumLoudnessLufs?: number | null;
        albumTruePeakDb?: number | null;
    };
    mediaSource?: CanonicalMediaSource;
    provider?: CanonicalMediaProviderIdentity;
    streamSource?: RemoteMediaSource;
    tidalTrackId?: number;
    youtubeVideoId?: string;
    /** Audio container hint for "youtube-direct" streams (webm for opus, mp4 for AAC). */
    youtubeAudioFormat?: "mp4" | "webm";
    localTrackId?: string;
    trackTidalId?: string;
    trackYtMusicId?: string;
    trackMappingId?: string;
    originSource?: ResolvedMediaSource;
}

export interface GroupSnapshot {
    id: string;
    name: string;
    joinCode: string;
    groupType: "host-follower" | "collaborative";
    visibility: "public" | "private";
    isActive: boolean;
    hostUserId: string;
    /** Membership ordering token; absent on older servers. */
    membershipVersion?: number;
    syncState: "idle" | "waiting" | "playing" | "paused";
    playback: {
        queue: SyncQueueItem[];
        currentIndex: number;
        isPlaying: boolean;
        positionMs: number;
        serverTime: number;
        stateVersion: number;
        trackId: string | null;
    };
    members: Array<{
        userId: string;
        username: string;
        isHost: boolean;
        joinedAt: string;
        isConnected: boolean;
    }>;
}

export interface PlaybackDelta {
    isPlaying: boolean;
    positionMs: number;
    serverTime: number;
    stateVersion: number;
    currentIndex: number;
    trackId: string | null;
}

export interface QueueDelta {
    queue: SyncQueueItem[];
    currentIndex: number;
    trackId: string | null;
    stateVersion: number;
}

/** Counts acknowledged by the group queue for an append or insertion. */
export interface QueueMutationResult {
    acceptedCount: number;
    skippedCount: number;
    truncated: boolean;
}

export interface QueueTrackInput {
    trackId?: string;
    tidalTrackId?: number;
    youtubeVideoId?: string;
    title?: string;
    artist?: string;
    album?: string;
    duration?: number;
    thumbnailUrl?: string;
    isrc?: string;
}

export interface AvailabilityItem {
    queueIndex: number;
    available: boolean;
    source?: ResolvedMediaSource;
    localTrackId?: string;
    tidalTrackId?: number;
    youtubeVideoId?: string;
    reason?:
        | "no-provider"
        | "no-mapping"
        | "duration-mismatch"
        | "low-confidence"
        | "stale";
}

export interface GroupAvailabilityEvent {
    availability: AvailabilityItem[];
    stateVersion: number;
}

export interface WaitingEvent {
    trackId: string | null;
    currentIndex: number;
}

export interface PlayAtEvent {
    positionMs: number;
    serverTime: number;
    stateVersion: number;
}

export interface MemberEvent {
    userId: string;
    username: string;
    /** Originating group; absent on older servers. */
    groupId?: string;
    /** Membership ordering token; absent on older servers. */
    membershipVersion?: number;
}

/** Presence-only update that does not carry playback state. */
export interface MemberPresenceEvent {
    userId: string;
    isConnected: boolean;
    /** Originating group; absent on older servers. */
    groupId?: string;
    /** Membership ordering token; absent on older servers. */
    membershipVersion?: number;
}

/** Apply a presence-only event to an existing client snapshot. */
export function applyGroupMemberPresence(
    snapshot: GroupSnapshot | null,
    event: MemberPresenceEvent,
): GroupSnapshot | null {
    if (!snapshot) return null;
    return {
        ...snapshot,
        members: snapshot.members.map((member) =>
            member.userId === event.userId
                ? { ...member, isConnected: event.isConnected }
                : member,
        ),
    };
}

export interface MemberLeftEvent extends MemberEvent {
    newHostUserId?: string;
    newHostUsername?: string;
}

/** Direct signal that this socket's authoritative membership was revoked. */
export interface MembershipRevokedEvent {
    groupId: string;
    /** Membership ordering token; absent on older servers. */
    membershipVersion?: number;
}

export interface GroupEndedEvent {
    reason: string;
}

export interface SocketRouteProbeResult {
    ok: boolean;
    reason?: string;
    status?: number;
    sample?: string;
}

/** Format a socket-route probe failure for the Listen Together UI. */
export function formatListenTogetherSocketRouteError(
    result: SocketRouteProbeResult,
): string {
    switch (result.reason) {
        case "frontend-route":
            return "Listen Together is blocked: /socket.io/listen-together is not reaching the backend Socket.IO service. Verify frontend socket proxy routing or direct backend path routing.";
        case "http-error":
            return `Listen Together socket probe failed with HTTP ${result.status ?? "error"}. Ensure /socket.io/listen-together reaches backend Socket.IO and websocket upgrades are enabled.`;
        case "timeout":
            return "Listen Together socket probe timed out. Verify your proxy/tunnel forwards /socket.io/listen-together correctly.";
        case "network-error":
            return "Listen Together socket probe could not reach the server. Check public URL, proxy/tunnel routing, and backend reachability.";
        case "unexpected-response":
            return "Listen Together socket probe received an unexpected response. /socket.io/listen-together must terminate on the backend Socket.IO service.";
        default:
            return "Listen Together websocket routing is not configured correctly. Ensure /socket.io/listen-together reaches backend Socket.IO.";
    }
}

// ---------------------------------------------------------------------------
// Callback interface
// ---------------------------------------------------------------------------

export interface ListenTogetherSocketCallbacks {
    onGroupState: (snapshot: GroupSnapshot) => void;
    onPlaybackDelta: (delta: PlaybackDelta) => void;
    onQueueDelta: (delta: QueueDelta) => void;
    onAvailability?: (data: GroupAvailabilityEvent) => void;
    onWaiting: (data: WaitingEvent) => void;
    onPlayAt: (data: PlayAtEvent) => void;
    onMemberJoined: (data: MemberEvent) => void;
    onMemberPresence?: (data: MemberPresenceEvent) => void;
    onMemberLeft: (data: MemberLeftEvent) => void;
    onMembershipRevoked?: (data: MembershipRevokedEvent) => boolean | void;
    onGroupEnded: (data: GroupEndedEvent) => void;
    onConnect: () => void;
    onReconnect?: (attempt: number) => void;
    onReconnectAttempt?: (attempt: number) => void;
    onReconnectError?: (error: Error) => void;
    onReconnectFailed?: () => void;
    onRejoinFailed?: (error: Error) => void;
    onDisconnect: (reason: string) => void;
    onError: (error: Error) => void;
}

// ---------------------------------------------------------------------------
// Connection manager
// ---------------------------------------------------------------------------

/**
 * Compute the Socket.IO server URL.
 * Listen Together sockets always connect to the same origin. In split
 * frontend/backend deployments, the frontend runtime proxies this path
 * to backend automatically.
 */
function getSocketUrl(): string {
    if (typeof window === "undefined") return "";
    return window.location.origin;
}

const LISTEN_TOGETHER_ALLOW_POLLING =
    process.env.NEXT_PUBLIC_LISTEN_TOGETHER_ALLOW_POLLING === "true";
const LISTEN_TOGETHER_SOCKET_TRANSPORTS: Array<"websocket" | "polling"> =
    LISTEN_TOGETHER_ALLOW_POLLING ? ["websocket", "polling"] : ["websocket"];
const CLOCK_OFFSET_SAMPLE_INTERVAL_MS = 60_000;
const CLOCK_OFFSET_SAMPLE_LIMIT = 5;
const MAX_ABSOLUTE_CLOCK_OFFSET_MS = 5 * 60_000;
const TRANSIENT_CONFLICT_MAX_RETRIES = 3;
const TRANSIENT_CONFLICT_BASE_DELAY_MS = 60;
const TRANSIENT_CONFLICT_MAX_DELAY_MS = 300;
const TRANSIENT_CONFLICT_JITTER_FACTOR = 0.35;
const LISTEN_TOGETHER_ACK_TIMEOUT_MS = 5_000;

interface ListenTogetherAckResponse {
    ok?: boolean;
    error?: string;
    code?: string;
    transient?: boolean;
    retryable?: boolean;
    retryAfterMs?: number;
    acceptedCount?: number;
    skippedCount?: number;
    truncated?: boolean;
}

/** Information retained when a Listen Together acknowledgement rejects a request. */
export type ListenTogetherAckError = Error &
    Pick<
        ListenTogetherAckResponse,
        "code" | "transient" | "retryable" | "retryAfterMs"
    >;

interface EmitRetryPolicy {
    maxRetries: number;
    baseDelayMs: number;
    maxDelayMs: number;
    jitterFactor: number;
}

const TRANSIENT_CONFLICT_RETRY_POLICY: EmitRetryPolicy = {
    maxRetries: TRANSIENT_CONFLICT_MAX_RETRIES,
    baseDelayMs: TRANSIENT_CONFLICT_BASE_DELAY_MS,
    maxDelayMs: TRANSIENT_CONFLICT_MAX_DELAY_MS,
    jitterFactor: TRANSIENT_CONFLICT_JITTER_FACTOR,
};

interface ListenTogetherSocketDependencies {
    createSocket: typeof io;
    getToken: () => string | null;
    now: () => number;
    setInterval: (
        callback: () => void,
        intervalMs: number,
    ) => ReturnType<typeof setInterval>;
    clearInterval: (handle: ReturnType<typeof setInterval>) => void;
    setTimeout: (
        callback: () => void,
        timeoutMs: number,
    ) => ReturnType<typeof setTimeout>;
    clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
}

const DEFAULT_SOCKET_DEPENDENCIES: ListenTogetherSocketDependencies = {
    createSocket: io,
    getToken: () => api.getToken(),
    now: () => Date.now(),
    setInterval: (callback, intervalMs) =>
        globalThis.setInterval(callback, intervalMs),
    clearInterval: (handle) => globalThis.clearInterval(handle),
    setTimeout: (callback, timeoutMs) =>
        globalThis.setTimeout(callback, timeoutMs),
    clearTimeout: (handle) => globalThis.clearTimeout(handle),
};

let serverClockOffsetSamplesMs: number[] = [];
let serverClockOffsetMs = 0;

function resetServerClockOffset(): void {
    serverClockOffsetSamplesMs = [];
    serverClockOffsetMs = 0;
}

function recordServerClockOffsetSample(serverMinusClientMs: number): void {
    if (!Number.isFinite(serverMinusClientMs)) return;
    const clientMinusServerMs = -serverMinusClientMs;
    const boundedSampleMs = Math.max(
        -MAX_ABSOLUTE_CLOCK_OFFSET_MS,
        Math.min(MAX_ABSOLUTE_CLOCK_OFFSET_MS, clientMinusServerMs),
    );
    serverClockOffsetSamplesMs = [
        ...serverClockOffsetSamplesMs,
        boundedSampleMs,
    ].slice(-CLOCK_OFFSET_SAMPLE_LIMIT);
    const sortedSamples = [...serverClockOffsetSamplesMs].sort(
        (left, right) => left - right,
    );
    const middleIndex = Math.floor(sortedSamples.length / 2);
    serverClockOffsetMs =
        sortedSamples.length % 2 === 0
            ? (sortedSamples[middleIndex - 1] + sortedSamples[middleIndex]) / 2
            : sortedSamples[middleIndex];
}

/** Return how far the client wall clock is ahead of the server clock. */
export function getServerClockOffsetMs(): number {
    return serverClockOffsetMs;
}

/**
 * Represents the ListenTogetherSocket class.
 */
export class ListenTogetherSocket {
    private socket: Socket | null = null;
    private callbacks: ListenTogetherSocketCallbacks | null = null;
    private membership: { groupId: string | null } = { groupId: null };
    private routeProbeCache: {
        at: number;
        result: SocketRouteProbeResult;
    } | null = null;
    private routeProbeInFlight: Promise<SocketRouteProbeResult> | null = null;
    private clockOffsetInterval: ReturnType<typeof setInterval> | null = null;
    private clockOffsetSamplingGeneration = 0;
    private clockOffsetSampleInFlightGeneration: number | null = null;
    private readonly dependencies: ListenTogetherSocketDependencies;

    constructor(dependencies: Partial<ListenTogetherSocketDependencies> = {}) {
        this.dependencies = {
            ...DEFAULT_SOCKET_DEPENDENCIES,
            ...dependencies,
        };
    }

    async probeRoute(force: boolean = false): Promise<SocketRouteProbeResult> {
        if (typeof window === "undefined") return { ok: true };

        const cached = this.routeProbeCache;
        const ttlMs = cached?.result.ok ? 30_000 : 3_000;
        if (!force && cached && Date.now() - cached.at < ttlMs) {
            return cached.result;
        }

        if (this.routeProbeInFlight) return this.routeProbeInFlight;

        this.routeProbeInFlight = this.runRouteProbe()
            .then((result) => {
                this.routeProbeCache = { at: Date.now(), result };
                return result;
            })
            .finally(() => {
                this.routeProbeInFlight = null;
            });

        return this.routeProbeInFlight;
    }

    connect(callbacks: ListenTogetherSocketCallbacks): void {
        this.callbacks = callbacks;
        const token = this.dependencies.getToken();
        if (!token) {
            callbacks.onError(new Error("No auth token available"));
            return;
        }

        // Reuse an existing socket instance to prevent parallel sockets and
        // duplicate event delivery after reconnect churn.
        if (this.socket) {
            this.socket.auth = { token };
            if (!this.socket.connected) {
                this.socket.connect();
            }
            return;
        }

        const url = getSocketUrl();

        this.socket = this.dependencies.createSocket(`${url}/listen-together`, {
            path: "/socket.io/listen-together",
            auth: { token },
            transports: LISTEN_TOGETHER_SOCKET_TRANSPORTS,
            reconnection: true,
            reconnectionDelay: 1000,
            reconnectionDelayMax: 10000,
            randomizationFactor: 0.5,
            reconnectionAttempts: Infinity,
            timeout: 20000,
        });

        this.socket.on("connect", () => {
            this.restartClockOffsetSampling();
            this.callbacks?.onConnect();
            // Re-join group on reconnect
            const groupId = this.activeGroupId;
            if (groupId) {
                const isCurrent = this.captureMembership();
                void this.joinGroup(groupId).catch((error: unknown) => {
                    if (!isCurrent()) return;
                    const normalizedError =
                        error instanceof Error
                            ? error
                            : new Error("Listen Together rejoin failed");
                    log.warn("Reconnect rejoin failed", {
                        groupId,
                        error: normalizedError,
                    });
                    this.callbacks?.onRejoinFailed?.(normalizedError);
                    this.callbacks?.onError(normalizedError);
                });
            }
        });

        this.socket.on("disconnect", (reason) => {
            this.stopClockOffsetSampling();
            this.callbacks?.onDisconnect(reason);
        });

        this.socket.on("connect_error", (err) => {
            this.callbacks?.onError(err);
        });

        this.socket.io.on("reconnect_attempt", (attempt: number) => {
            this.callbacks?.onReconnectAttempt?.(attempt);
        });

        this.socket.io.on("reconnect", (attempt: number) => {
            this.callbacks?.onReconnect?.(attempt);
        });

        this.socket.io.on("reconnect_error", (error: Error) => {
            this.callbacks?.onReconnectError?.(error);
        });

        this.socket.io.on("reconnect_failed", () => {
            this.callbacks?.onReconnectFailed?.();
        });

        // Server → Client events
        this.socket.on("group:state", (snapshot: GroupSnapshot) => {
            this.callbacks?.onGroupState(snapshot);
        });

        this.socket.on("group:playback-delta", (delta: PlaybackDelta) => {
            this.callbacks?.onPlaybackDelta(delta);
        });

        this.socket.on("group:queue-delta", (delta: QueueDelta) => {
            this.callbacks?.onQueueDelta(delta);
        });

        this.socket.on("group:availability", (data: GroupAvailabilityEvent) => {
            this.callbacks?.onAvailability?.(data);
        });

        this.socket.on("group:waiting", (data: WaitingEvent) => {
            this.callbacks?.onWaiting(data);
        });

        this.socket.on("group:play-at", (data: PlayAtEvent) => {
            this.callbacks?.onPlayAt(data);
        });

        this.socket.on("group:member-joined", (data: MemberEvent) => {
            this.callbacks?.onMemberJoined(data);
        });

        this.socket.on("group:member-presence", (data: MemberPresenceEvent) => {
            this.callbacks?.onMemberPresence?.(data);
        });

        this.socket.on("group:member-left", (data: MemberLeftEvent) => {
            this.callbacks?.onMemberLeft(data);
        });

        this.socket.on(
            "group:membership-revoked",
            (data: MembershipRevokedEvent) => {
                if (data.groupId !== this.activeGroupId) return;
                const revoked = this.membership;
                this.membership = { groupId: null };
                const accepted = this.callbacks?.onMembershipRevoked?.(data);
                if (accepted === false) this.membership = revoked;
            },
        );

        this.socket.on("group:ended", (data: GroupEndedEvent) => {
            this.membership = { groupId: null };
            this.callbacks?.onGroupEnded(data);
        });
    }

    private async runRouteProbe(): Promise<SocketRouteProbeResult> {
        const maxAttempts = 3;
        let lastResult: SocketRouteProbeResult = {
            ok: false,
            reason: "network-error",
        };

        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
            lastResult = !LISTEN_TOGETHER_ALLOW_POLLING
                ? await this.runWebSocketRouteProbe()
                : await this.runPollingRouteProbe();

            if (lastResult.ok || !this.shouldRetryProbe(lastResult)) {
                return lastResult;
            }

            if (attempt < maxAttempts) {
                await new Promise((resolve) =>
                    setTimeout(resolve, 250 * attempt),
                );
            }
        }

        return lastResult;
    }

    private shouldRetryProbe(result: SocketRouteProbeResult): boolean {
        if (result.ok) return false;

        if (result.reason === "network-error" || result.reason === "timeout") {
            return true;
        }

        if (result.reason === "http-error") {
            const status = result.status ?? 0;
            return status >= 500 || status === 429;
        }

        return false;
    }

    private async runPollingRouteProbe(): Promise<SocketRouteProbeResult> {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 6000);

        try {
            const baseUrl = getSocketUrl().replace(/\/+$/, "");
            const probeUrl = `${baseUrl}/socket.io/listen-together/?EIO=4&transport=polling&t=${Date.now().toString(36)}`;
            const response = await fetch(probeUrl, {
                method: "GET",
                credentials: "include",
                cache: "no-store",
                headers: { Accept: "*/*" },
                signal: controller.signal,
            });

            const text = (await response.text()).trim();
            const contentType =
                response.headers.get("content-type")?.toLowerCase() ?? "";
            const sample = text.slice(0, 120);
            const isEnginePayload =
                (text.includes('"sid"') && text.includes('"upgrades"')) ||
                text.startsWith("0{") ||
                text.includes(":0{");

            if (!response.ok) {
                return {
                    ok: false,
                    reason: "http-error",
                    status: response.status,
                    sample,
                };
            }

            if (isEnginePayload) {
                return { ok: true };
            }

            const isHtml =
                contentType.includes("text/html") ||
                /^<!doctype html|^<html/i.test(text);
            return {
                ok: false,
                reason: isHtml ? "frontend-route" : "unexpected-response",
                status: response.status,
                sample,
            };
        } catch (err) {
            if (err instanceof DOMException && err.name === "AbortError") {
                return { ok: false, reason: "timeout" };
            }
            return { ok: false, reason: "network-error" };
        } finally {
            clearTimeout(timeout);
        }
    }

    private async runWebSocketRouteProbe(): Promise<SocketRouteProbeResult> {
        return await new Promise<SocketRouteProbeResult>((resolve) => {
            const baseUrl = getSocketUrl().replace(/\/+$/, "");
            if (!baseUrl) {
                resolve({ ok: false, reason: "network-error" });
                return;
            }

            const wsBaseUrl = baseUrl.startsWith("https://")
                ? `wss://${baseUrl.slice("https://".length)}`
                : baseUrl.startsWith("http://")
                  ? `ws://${baseUrl.slice("http://".length)}`
                  : `wss://${baseUrl.replace(/^\/+/, "")}`;

            const probeUrl = `${wsBaseUrl}/socket.io/listen-together/?EIO=4&transport=websocket&t=${Date.now().toString(36)}`;
            let settled = false;
            let timeoutId: ReturnType<typeof setTimeout> | null = null;
            let ws: WebSocket | null = null;

            const settle = (result: SocketRouteProbeResult) => {
                if (settled) return;
                settled = true;
                if (timeoutId) {
                    clearTimeout(timeoutId);
                    timeoutId = null;
                }
                if (ws) {
                    try {
                        ws.close();
                    } catch {
                        // ignore close failures
                    }
                    ws = null;
                }
                resolve(result);
            };

            timeoutId = setTimeout(() => {
                settle({ ok: false, reason: "timeout" });
            }, 6000);

            try {
                ws = new WebSocket(probeUrl);
                ws.onopen = () => settle({ ok: true });
                ws.onerror = () =>
                    settle({ ok: false, reason: "network-error" });
                ws.onclose = () =>
                    settle({ ok: false, reason: "network-error" });
            } catch {
                settle({ ok: false, reason: "network-error" });
            }
        });
    }

    disconnect(): void {
        this.membership = { groupId: null };
        this.stopClockOffsetSampling();
        resetServerClockOffset();
        if (this.socket) {
            this.socket.removeAllListeners();
            this.socket.disconnect();
            this.socket = null;
        }
        this.callbacks = null;
    }

    get isConnected(): boolean {
        return this.socket?.connected ?? false;
    }

    get activeGroupId(): string | null {
        return this.membership.groupId;
    }

    get hasActiveGroup(): boolean {
        return Boolean(this.activeGroupId);
    }

    /** Reconnects keep the same membership. Leaving and rejoining the same group starts a new one. */
    captureMembership(): () => boolean {
        const membership = this.membership;
        return () => membership === this.membership;
    }

    // -----------------------------------------------------------------------
    // Client → Server commands
    // -----------------------------------------------------------------------

    joinGroup(groupId: string): Promise<void> {
        if (groupId !== this.activeGroupId) this.membership = { groupId };
        return this.emit(
            "join-group",
            { groupId },
            TRANSIENT_CONFLICT_RETRY_POLICY,
        );
    }

    leaveGroup(): Promise<void> {
        this.membership = { groupId: null };
        return this.emit("leave-group");
    }

    play(): Promise<void> {
        return this.emit("playback", { action: "play" });
    }

    pause(): Promise<void> {
        return this.emit("playback", { action: "pause" });
    }

    seek(positionMs: number, stateVersion?: number): Promise<void> {
        const payload =
            stateVersion === undefined
                ? { action: "seek", positionMs }
                : { action: "seek", positionMs, stateVersion };
        return this.emit("playback", payload, TRANSIENT_CONFLICT_RETRY_POLICY);
    }

    next(): Promise<void> {
        return this.emit(
            "playback",
            { action: "next" },
            TRANSIENT_CONFLICT_RETRY_POLICY,
        );
    }

    previous(): Promise<void> {
        return this.emit(
            "playback",
            { action: "previous" },
            TRANSIENT_CONFLICT_RETRY_POLICY,
        );
    }

    setTrack(index: number): Promise<void> {
        return this.emit(
            "playback",
            { action: "set-track", index },
            TRANSIENT_CONFLICT_RETRY_POLICY,
        );
    }

    /** Append tracks and return the acknowledged queue counts. */
    async addToQueue(
        tracks: string[] | QueueTrackInput[],
    ): Promise<QueueMutationResult> {
        const response = await this.emitWithResponse(
            "queue",
            this.buildQueuePayload("add", tracks),
        );
        return this.resolveQueueMutationResult(response, tracks.length);
    }

    /** Insert tracks after the current item and report the acknowledged counts. */
    async insertNext(
        tracks: string[] | QueueTrackInput[],
    ): Promise<QueueMutationResult> {
        const response = await this.emitWithResponse(
            "queue",
            this.buildQueuePayload("insert-next", tracks),
        );
        return this.resolveQueueMutationResult(response, tracks.length);
    }

    removeFromQueue(index: number): Promise<void> {
        return this.emit("queue", { action: "remove", index });
    }

    reorderQueue(fromIndex: number, toIndex: number): Promise<void> {
        return this.emit("queue", { action: "reorder", fromIndex, toIndex });
    }

    clearQueue(): Promise<void> {
        return this.emit("queue", { action: "clear" });
    }

    reportReady(): Promise<void> {
        return this.emit("ready", undefined, TRANSIENT_CONFLICT_RETRY_POLICY);
    }

    reportPlaybackFailed(queueIndex: number): Promise<void> {
        return this.emit(
            "track:playback-failed",
            { queueIndex },
            TRANSIENT_CONFLICT_RETRY_POLICY,
        );
    }

    /** Measure round-trip time. Returns server's Date.now(). */
    async ping(): Promise<number> {
        return new Promise((resolve, reject) => {
            if (!this.socket?.connected) {
                reject(new Error("Not connected"));
                return;
            }
            this.socket.emit(
                "lt-ping",
                (res: { serverTime?: number; error?: string }) => {
                    if (res?.error) reject(new Error(res.error));
                    else if (
                        typeof res?.serverTime === "number" &&
                        Number.isFinite(res.serverTime)
                    ) {
                        resolve(res.serverTime);
                    } else {
                        reject(new Error("Invalid Listen Together ping ack"));
                    }
                },
            );
        });
    }

    // -----------------------------------------------------------------------
    // Internal
    // -----------------------------------------------------------------------

    private restartClockOffsetSampling(): void {
        this.stopClockOffsetSampling();
        resetServerClockOffset();
        const generation = this.clockOffsetSamplingGeneration;
        void this.sampleServerClockOffset(generation);
        this.clockOffsetInterval = this.dependencies.setInterval(() => {
            void this.sampleServerClockOffset(generation);
        }, CLOCK_OFFSET_SAMPLE_INTERVAL_MS);
    }

    private stopClockOffsetSampling(): void {
        this.clockOffsetSamplingGeneration += 1;
        this.clockOffsetSampleInFlightGeneration = null;
        if (this.clockOffsetInterval === null) return;
        this.dependencies.clearInterval(this.clockOffsetInterval);
        this.clockOffsetInterval = null;
    }

    private async sampleServerClockOffset(generation: number): Promise<void> {
        if (this.clockOffsetSampleInFlightGeneration === generation) return;
        this.clockOffsetSampleInFlightGeneration = generation;
        const sendTimeMs = this.dependencies.now();
        try {
            const serverTimeMs = await this.ping();
            const receiveTimeMs = this.dependencies.now();
            if (
                generation !== this.clockOffsetSamplingGeneration ||
                receiveTimeMs < sendTimeMs
            ) {
                return;
            }
            const clientMidpointMs =
                sendTimeMs + (receiveTimeMs - sendTimeMs) / 2;
            recordServerClockOffsetSample(serverTimeMs - clientMidpointMs);
        } catch {
            // The next periodic sample or reconnect will retry.
        } finally {
            if (this.clockOffsetSampleInFlightGeneration === generation) {
                this.clockOffsetSampleInFlightGeneration = null;
            }
        }
    }

    private async emit(
        event: string,
        data?: unknown,
        retryPolicy?: EmitRetryPolicy,
    ): Promise<void> {
        await this.emitWithResponse(event, data, retryPolicy);
    }

    private async emitWithResponse(
        event: string,
        data?: unknown,
        retryPolicy?: EmitRetryPolicy,
    ): Promise<ListenTogetherAckResponse> {
        const isCurrent = this.captureMembership();
        let response = await this.emitOnce(event, data);
        for (
            let retry = 0;
            retryPolicy && retry < retryPolicy.maxRetries;
            retry++
        ) {
            if (!response.error || !this.isTransientConflictAck(response))
                break;
            await this.delay(
                this.computeRetryDelayMs(
                    retry,
                    retryPolicy,
                    response.retryAfterMs,
                ),
            );
            if (!isCurrent()) break;
            response = await this.emitOnce(event, data);
        }
        if (response.error) throw this.createAckError(response);
        return response;
    }

    private emitOnce(
        event: string,
        data?: unknown,
    ): Promise<ListenTogetherAckResponse> {
        return new Promise((resolve, reject) => {
            if (!this.socket?.connected) {
                reject(new Error("Not connected"));
                return;
            }

            let settled = false;
            let timeout: ReturnType<typeof setTimeout> | null = null;
            const clearAckTimeout = () => {
                if (timeout === null) return;
                this.dependencies.clearTimeout(timeout);
                timeout = null;
            };
            const onAck = (res: ListenTogetherAckResponse) => {
                if (settled) return;
                settled = true;
                clearAckTimeout();
                resolve(res ?? {});
            };

            if (data === undefined) {
                this.socket.emit(event, onAck);
            } else {
                this.socket.emit(event, data, onAck);
            }
            if (settled) return;
            timeout = this.dependencies.setTimeout(() => {
                if (settled) return;
                settled = true;
                clearAckTimeout();
                reject(
                    new Error(
                        `Listen Together acknowledgement timed out for ${event}`,
                    ),
                );
            }, LISTEN_TOGETHER_ACK_TIMEOUT_MS);
        });
    }

    private buildQueuePayload(
        action: "add" | "insert-next",
        tracks: string[] | QueueTrackInput[],
    ): {
        action: "add" | "insert-next";
        trackIds?: string[];
        tracks?: QueueTrackInput[];
    } {
        if (tracks.length === 0) {
            return { action, trackIds: [] };
        }

        const first = tracks[0];
        if (typeof first === "string") {
            return { action, trackIds: tracks as string[] };
        }
        return { action, tracks: tracks as QueueTrackInput[] };
    }

    private resolveQueueMutationResult(
        response: ListenTogetherAckResponse,
        requestedCount: number,
    ): QueueMutationResult {
        const acceptedCount =
            typeof response.acceptedCount === "number" &&
            Number.isFinite(response.acceptedCount)
                ? Math.max(0, Math.trunc(response.acceptedCount))
                : requestedCount;
        const skippedCount =
            typeof response.skippedCount === "number" &&
            Number.isFinite(response.skippedCount)
                ? Math.max(0, Math.trunc(response.skippedCount))
                : Math.max(0, requestedCount - acceptedCount);
        return {
            acceptedCount,
            skippedCount,
            truncated: response.truncated === true,
        };
    }

    private isTransientConflictAck(
        response: ListenTogetherAckResponse,
    ): boolean {
        return (
            response.code === "CONFLICT" &&
            response.transient === true &&
            response.retryable === true
        );
    }

    private createAckError(response: ListenTogetherAckResponse): Error {
        const ackError: ListenTogetherAckError = new Error(
            response.error || "Listen Together request failed",
        );
        if (response.code) {
            ackError.code = response.code;
        }
        if (response.transient === true) {
            ackError.transient = true;
        }
        if (response.retryable === true) {
            ackError.retryable = true;
        }
        if (
            typeof response.retryAfterMs === "number" &&
            Number.isFinite(response.retryAfterMs)
        ) {
            ackError.retryAfterMs = response.retryAfterMs;
        }
        return ackError;
    }

    private computeRetryDelayMs(
        retryAttempt: number,
        policy: EmitRetryPolicy,
        retryAfterMs?: number,
    ): number {
        const exponentialDelay = Math.min(
            policy.maxDelayMs,
            policy.baseDelayMs * 2 ** retryAttempt,
        );
        const serverHintDelay =
            typeof retryAfterMs === "number" &&
            Number.isFinite(retryAfterMs) &&
            retryAfterMs > 0
                ? Math.min(policy.maxDelayMs, retryAfterMs)
                : 0;
        const baselineDelay = Math.max(exponentialDelay, serverHintDelay);
        const jitterWindow = Math.max(
            1,
            Math.floor(baselineDelay * policy.jitterFactor),
        );
        const jitter = Math.floor(Math.random() * (jitterWindow + 1));

        return Math.min(policy.maxDelayMs, baselineDelay + jitter);
    }

    private async delay(ms: number): Promise<void> {
        await new Promise((resolve) => setTimeout(resolve, ms));
    }
}

/** Singleton instance. */
export const listenTogetherSocket = new ListenTogetherSocket();
