import { resolveApiBaseUrl } from "../api-base-url";
import { frontendLogger as sharedFrontendLogger } from "@/lib/logger";
import {
    discardResponse,
    parseRetryAfterMs,
    readApiJson,
    withRequestDeadline,
    type RequestLifetime,
} from "./requestLifetime";
import { DEVICE_ACCOUNT_KEY } from "../deviceLibrary/accountKey";
import { isOfflineLibrary } from "../deviceLibrary/connection";

// The API documentation page (backend/src/routes/apiDocs.ts) reads this key too.
const AUTH_TOKEN_KEY = "auth_token";
const REFRESH_TOKEN_KEY = "refresh_token";
const PLAYBACK_DEVICE_ID_KEY = "soundspan_playback_device_id";
const DEFAULT_API_TIMEOUT_MS = 15_000;
const AUTH_REFRESH_TIMEOUT_MS = 30_000;
/** Both playlist preview endpoints receive a minute to resolve the input. */
export const IMPORT_PREVIEW_TIMEOUT_MS = 60_000;
const MAX_AUTH_RETRIES = 2;
const PROACTIVE_REFRESH_LIFETIME_RATIO = 0.8;
const INITIAL_PROACTIVE_REFRESH_BACKOFF_MS = 60_000;
const MAX_PROACTIVE_REFRESH_BACKOFF_MS = 10 * 60_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

interface ApiError extends Error {
    status?: number;
    retryAfterMs?: number;
    data?: Record<string, unknown>;
    /** The session may still be valid. Its token could not be renewed yet. */
    isRefreshUnavailable?: boolean;
}

interface ApiRequestOptions extends RequestInit {
    silent404?: boolean;
    timeoutMs?: number;
    /** Reads a successful response that is not JSON. */
    readBody?: (response: Response) => Promise<unknown>;
    /** Sends the request even while only saved music is available. */
    isReconnect?: boolean;
}

interface ApiOperation {
    endpoint: string;
    generation: number;
    options: RequestInit;
    silent404?: boolean;
    readBody?: ApiRequestOptions["readBody"];
    lifetime: RequestLifetime;
}

function sharedGetKey(
    endpoint: string,
    generation: number,
    options: ApiRequestOptions,
): string | null {
    const {
        method = "GET",
        signal,
        silent404,
        timeoutMs: budget = DEFAULT_API_TIMEOUT_MS,
        ...overrides
    } = options;
    if (
        method.toUpperCase() !== "GET" ||
        signal ||
        !Number.isInteger(budget) ||
        Object.keys(overrides).length > 0
    )
        return null;
    return JSON.stringify([endpoint, budget, generation, Boolean(silent404)]);
}

function isJson(response: Response): boolean {
    const type = response.headers.get("Content-Type") ?? "";
    return /^application\/json\b/i.test(type);
}

function asErrorData(
    value: unknown,
    statusText: string,
): Record<string, unknown> {
    if (value && typeof value === "object" && !Array.isArray(value)) {
        return value as Record<string, unknown>;
    }
    return { error: statusText };
}

/** Validate credentials before a login or rotation can change local storage. */
export function parseSessionTokens(value: unknown) {
    if (!value || typeof value !== "object" || !("token" in value)) return null;
    const { token } = value;
    if (typeof token !== "string" || !token.trim()) return null;
    const refreshToken =
        "refreshToken" in value ? value.refreshToken : undefined;
    if (
        refreshToken !== undefined &&
        (typeof refreshToken !== "string" || !refreshToken.trim())
    ) {
        return null;
    }
    return { token, refreshToken };
}

/** "refused" means that something in front of soundspan denied the request. */
type TokenRefreshResult = "ok" | "rejected" | "refused" | "unavailable";

/** Sent on `window` when the client dropped the tokens of its session. */
export const SESSION_EXPIRED_EVENT = "auth:session-expired";

/** What ended a session. Only soundspan itself can reject an account. */
export interface SessionExpiry {
    isRejected: boolean;
}

/** Narrow an unknown failure to an API error with the requested HTTP status. */
export function hasApiErrorStatus(
    error: unknown,
    status: number,
): error is Error & { status: number } {
    return (
        error instanceof Error &&
        "status" in error &&
        typeof error.status === "number" &&
        error.status === status
    );
}

/**
 * True when the server rejected the session. A 401 from a proxy, or one whose
 * token could not be renewed yet, is no rejection.
 */
export function isSessionRejection(error: unknown): boolean {
    if (!hasApiErrorStatus(error, 401)) return false;
    const { data, isRefreshUnavailable }: ApiError = error;
    return data?.code === "AUTH_REQUIRED" && !isRefreshUnavailable;
}

/** Compares the machine-readable code that only soundspan sends. */
export function hasApiErrorCode(error: unknown, code: string): boolean {
    if (!(error instanceof Error)) return false;
    const { data }: ApiError = error;
    return data?.code === code;
}

/** Optional status fields returned by service connection tests. */
export interface ServiceTestResult {
    success?: boolean;
    version?: string;
    /** The Last.fm key works, but its owner has no Pro subscription. */
    needsPro?: boolean;
    error?: string;
}

/** Unvalidated API payload for legacy domain methods with loose responses. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ApiData = any;

/** Base constructor for domain clients. TypeScript mixins require an any[] rest parameter. */
export type ApiClientConstructor = abstract new (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ...args: any[]
) => ApiClientCore;

/** Serialize defined request parameters while preserving false and zero. */
export function toSearchParams(
    params: Record<string, string | number | boolean | undefined>,
): URLSearchParams {
    const entries: Record<string, string> = {};
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined) {
            entries[key] = String(value);
        }
    }
    return new URLSearchParams(entries);
}

const getApiBaseUrl = () => {
    if (typeof window === "undefined") {
        return resolveApiBaseUrl({
            isServer: true,
            backendUrl: process.env.BACKEND_URL,
        });
    }

    return resolveApiBaseUrl({
        isServer: false,
        configuredApiUrl: process.env.NEXT_PUBLIC_API_URL,
        apiPathMode: process.env.NEXT_PUBLIC_API_PATH_MODE,
        browserLocation: window.location,
    });
};

/** Session state and authenticated JSON transport shared by domain clients. */
export abstract class ApiClientCore {
    private baseUrl: string;
    protected token: string | null = null;
    protected tokenInitialized: boolean = false;
    private readonly inFlightGetRequests = new Map<string, Promise<unknown>>();
    private refreshPromise: Promise<TokenRefreshResult> | null = null;
    private sessionExpiry: SessionExpiry | null = null;
    private sessionGeneration = 0;
    private proactiveRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    private proactiveRefreshAtMs: number | null = null;
    private proactiveRefreshBackoffMs = INITIAL_PROACTIVE_REFRESH_BACKOFF_MS;

    private readonly handleVisibilityChange = (): void => {
        if (
            typeof window === "undefined" ||
            typeof document === "undefined" ||
            document.visibilityState !== "visible" ||
            this.proactiveRefreshAtMs === null ||
            Date.now() < this.proactiveRefreshAtMs
        ) {
            return;
        }

        this.cancelProactiveRefreshTimer();
        void this.refreshAccessToken();
    };

    constructor(baseUrl?: string) {
        // Don't set baseUrl in constructor - determine it dynamically on each request
        this.baseUrl = baseUrl || "";

        // Try to load token synchronously
        if (typeof window !== "undefined") {
            this.token = localStorage.getItem(AUTH_TOKEN_KEY);
            if (this.token) {
                this.tokenInitialized = true;
                this.scheduleProactiveTokenRefresh(this.token);
            }
            // Note: Refresh token is loaded on-demand via getRefreshToken()
        }
    }

    /**
     * Initialize the auth token from storage
     * Call this early in the app lifecycle to ensure the token is loaded
     */
    async initToken(): Promise<string | null> {
        if (typeof window === "undefined") {
            return null;
        }

        const storedToken = localStorage.getItem(AUTH_TOKEN_KEY);
        if (storedToken !== this.token) {
            // Another tab rotated the credentials. Its refresh supersedes ours.
            this.refreshPromise = null;
            this.token = storedToken;
            if (!storedToken) this.clearProactiveRefreshSchedule();
        }
        if (storedToken) this.scheduleProactiveTokenRefresh(storedToken);

        this.tokenInitialized = true;
        return this.token;
    }

    /**
     * Check if token has been initialized
     */
    isTokenInitialized(): boolean {
        return this.tokenInitialized;
    }

    /**
     * Get the current token (may be null)
     */
    getToken(): string | null {
        return this.token;
    }

    // Refresh the base URL from configuration
    refreshBaseUrl(): void {
        this.baseUrl = "";
    }

    /** Replace the session. Only a same-session refresh may retain a refresh token. */
    setToken(token: string, refreshToken?: string) {
        this.clearToken();
        this.storeTokensForCurrentSession(token, refreshToken);
    }

    private storeTokensForCurrentSession(
        token: string,
        refreshToken?: string,
    ): void {
        this.token = token;
        this.proactiveRefreshBackoffMs = INITIAL_PROACTIVE_REFRESH_BACKOFF_MS;
        if (typeof window !== "undefined") {
            localStorage.setItem(AUTH_TOKEN_KEY, token);
            if (refreshToken) {
                localStorage.setItem(REFRESH_TOKEN_KEY, refreshToken);
            }
        }
        this.scheduleProactiveTokenRefresh(token);
    }

    // Get refresh token from storage
    getRefreshToken(): string | null {
        if (typeof window === "undefined") {
            return null;
        }
        return localStorage.getItem(REFRESH_TOKEN_KEY);
    }

    // Clear both JWT tokens
    clearToken() {
        this.sessionGeneration += 1;
        this.sessionExpiry = null;
        this.refreshPromise = null;
        this.inFlightGetRequests.clear();
        this.token = null;
        this.proactiveRefreshBackoffMs = INITIAL_PROACTIVE_REFRESH_BACKOFF_MS;
        this.clearProactiveRefreshSchedule();
        if (typeof window !== "undefined") {
            localStorage.removeItem(AUTH_TOKEN_KEY);
            localStorage.removeItem(REFRESH_TOKEN_KEY);
            localStorage.removeItem(DEVICE_ACCOUNT_KEY);
        }
    }

    /**
     * How the last session ended, until another one starts. A stored session
     * can end before the app listens for the event.
     */
    getSessionExpiry(): SessionExpiry | null {
        return this.sessionExpiry;
    }

    private expireSession(
        status: number,
        data: Record<string, unknown>,
    ): ApiError {
        this.endSession(data.code === "AUTH_REQUIRED");
        return this.createAuthError(status, data);
    }

    private endSession(isRejected: boolean): void {
        this.clearToken();
        const detail: SessionExpiry = { isRejected };
        this.sessionExpiry = detail;
        if (typeof window === "undefined") return;
        window.dispatchEvent(
            new CustomEvent(SESSION_EXPIRED_EVENT, { detail }),
        );
    }

    private createAuthError(
        status: number,
        data: Record<string, unknown>,
    ): ApiError {
        const authError = new Error("Not authenticated") as ApiError;
        authError.status = status;
        authError.data = data;
        return authError;
    }

    private decodeTokenExpiryMs(token: string): number | null {
        const payloadSegment = token.split(".")[1];
        if (!payloadSegment || typeof atob !== "function") {
            return null;
        }

        try {
            const base64Payload = payloadSegment
                .replace(/-/g, "+")
                .replace(/_/g, "/");
            const paddedPayload = base64Payload.padEnd(
                Math.ceil(base64Payload.length / 4) * 4,
                "=",
            );
            const payload: unknown = JSON.parse(atob(paddedPayload));
            if (!payload || typeof payload !== "object") {
                return null;
            }

            const expiresAtSeconds = (payload as Record<string, unknown>).exp;
            const expiresAtMs = Number(expiresAtSeconds) * 1000;
            return typeof expiresAtSeconds === "number" &&
                Number.isFinite(expiresAtMs) &&
                expiresAtMs > 0
                ? expiresAtMs
                : null;
        } catch {
            return null;
        }
    }

    private scheduleProactiveTokenRefresh(token: string): void {
        this.clearProactiveRefreshSchedule();
        if (typeof window === "undefined") {
            return;
        }

        const expiresAtMs = this.decodeTokenExpiryMs(token);
        if (expiresAtMs === null) {
            return;
        }

        const nowMs = Date.now();
        const remainingLifetimeMs = Math.max(0, expiresAtMs - nowMs);
        const refreshDelayMs = Math.min(
            Math.floor(remainingLifetimeMs * PROACTIVE_REFRESH_LIFETIME_RATIO),
            MAX_TIMER_DELAY_MS,
        );
        this.watchProactiveRefresh(nowMs + refreshDelayMs);
        this.proactiveRefreshTimer = setTimeout(() => {
            this.proactiveRefreshTimer = null;
            void this.refreshAccessToken();
        }, refreshDelayMs);
    }

    private watchProactiveRefresh(deadline: number) {
        this.proactiveRefreshAtMs = deadline;
        if (typeof document !== "undefined")
            document.addEventListener(
                "visibilitychange",
                this.handleVisibilityChange,
            );
    }

    private cancelProactiveRefreshTimer(): void {
        if (this.proactiveRefreshTimer === null) {
            return;
        }
        clearTimeout(this.proactiveRefreshTimer);
        this.proactiveRefreshTimer = null;
    }

    private clearProactiveRefreshSchedule(): void {
        this.cancelProactiveRefreshTimer();
        this.proactiveRefreshAtMs = null;
        if (typeof document !== "undefined")
            document.removeEventListener(
                "visibilitychange",
                this.handleVisibilityChange,
            );
    }

    private scheduleProactiveRefreshRetry(retryAfterMs: number | null): void {
        this.cancelProactiveRefreshTimer();
        const retryDelayMs = Math.min(
            MAX_PROACTIVE_REFRESH_BACKOFF_MS,
            Math.max(this.proactiveRefreshBackoffMs, retryAfterMs ?? 0),
        );
        this.watchProactiveRefresh(Date.now() + retryDelayMs);
        this.proactiveRefreshTimer = setTimeout(() => {
            this.proactiveRefreshTimer = null;
            void this.refreshAccessToken();
        }, retryDelayMs);
        this.proactiveRefreshBackoffMs = Math.min(
            retryDelayMs * 2,
            MAX_PROACTIVE_REFRESH_BACKOFF_MS,
        );
    }

    /** Capture a session boundary for delayed work without retaining credentials. */
    captureSession(): () => boolean {
        const generation = this.sessionGeneration;
        return () => this.isCurrentSession(generation);
    }

    private isCurrentSession(generation: number): boolean {
        return (
            generation === this.sessionGeneration &&
            (typeof window === "undefined" ||
                this.token === localStorage.getItem(AUTH_TOKEN_KEY))
        );
    }

    private unavailableRefresh(
        generation: number,
        response?: Response,
    ): TokenRefreshResult {
        if (!this.isCurrentSession(generation)) {
            return "unavailable";
        }
        const retryAfterMs =
            response?.status === 429
                ? parseRetryAfterMs(response.headers.get("Retry-After"))
                : null;
        this.scheduleProactiveRefreshRetry(retryAfterMs);
        return "unavailable";
    }

    // Get the base URL dynamically to support switching between localhost and IP
    protected getBaseUrl(): string {
        if (this.baseUrl) {
            return this.baseUrl;
        }
        return getApiBaseUrl();
    }

    protected toAbsoluteApiUrl(pathOrUrl: string): string {
        if (/^https?:\/\//i.test(pathOrUrl)) {
            return pathOrUrl;
        }
        const normalizedPath = pathOrUrl.startsWith("/")
            ? pathOrUrl
            : `/${pathOrUrl}`;
        return `${this.getBaseUrl()}${normalizedPath}`;
    }

    /** Ends the session after a denied refresh. Only soundspan sends the code. */
    private denyRefresh(
        data: Record<string, unknown> | null,
    ): TokenRefreshResult {
        const isRejected = data?.code === "AUTH_REQUIRED";
        this.endSession(isRejected);
        return isRejected ? "rejected" : "refused";
    }

    private async applyRefreshResponse(
        response: Response,
        generation: number,
        isCurrent: () => boolean,
        lifetime: RequestLifetime,
    ): Promise<TokenRefreshResult> {
        const isDenied = response.status === 401 || response.status === 403;
        // soundspan answers in JSON. The page of a proxy needs no reading.
        const isReadable = response.ok || (isDenied && isJson(response));
        if (!isCurrent() || !isReadable) {
            discardResponse(response);
            lifetime.check();
            if (!isCurrent()) return "unavailable";
            return isDenied
                ? this.denyRefresh(null)
                : this.unavailableRefresh(generation, response);
        }

        const data = await readApiJson(response, lifetime);
        lifetime.check();
        if (!isCurrent()) return "unavailable";
        if (isDenied) {
            return this.denyRefresh(asErrorData(data, response.statusText));
        }
        const pair = parseSessionTokens(data);
        if (!pair) return this.unavailableRefresh(generation, response);
        this.storeTokensForCurrentSession(pair.token, pair.refreshToken);
        return "ok";
    }

    private async performTokenRefresh(
        generation: number,
    ): Promise<TokenRefreshResult> {
        const accessToken = this.token;
        const isCurrent = () =>
            this.token === accessToken && this.isCurrentSession(generation);
        if (!isCurrent()) return "unavailable";
        const refreshToken = this.getRefreshToken();
        if (!refreshToken) {
            this.clearProactiveRefreshSchedule();
            return "unavailable";
        }

        // Rotation is a shared write. Give it its own deadline and never replay it on timeout.
        try {
            return await withRequestDeadline(
                AUTH_REFRESH_TIMEOUT_MS,
                null,
                async (lifetime) => {
                    const response = await fetch(
                        `${this.getBaseUrl()}/api/auth/refresh`,
                        {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ refreshToken }),
                            credentials: "include",
                            priority: "high",
                            signal: lifetime.signal,
                        },
                    );
                    return this.applyRefreshResponse(
                        response,
                        generation,
                        isCurrent,
                        lifetime,
                    );
                },
            );
        } catch {
            if (!isCurrent()) return "unavailable";
            sharedFrontendLogger.child("API").error("Token refresh failed");
            return this.unavailableRefresh(generation);
        }
    }

    /**
     * Refresh the access token using the refresh token.
     * Single-flight: concurrent callers share one in-flight refresh so N
     * simultaneous 401s trigger exactly one POST /api/auth/refresh (mirrors the
     * inFlightGetRequests dedup pattern). The shared promise is always cleared
     * in `finally`, on both success and failure.
     * @returns the shared tri-state refresh outcome.
     */
    private async refreshAccessToken(): Promise<TokenRefreshResult> {
        if (this.refreshPromise) {
            return this.refreshPromise;
        }
        const refreshPromise = this.performTokenRefresh(this.sessionGeneration);
        this.refreshPromise = refreshPromise;
        try {
            return await refreshPromise;
        } finally {
            if (this.refreshPromise === refreshPromise) {
                this.refreshPromise = null;
            }
        }
    }

    private dispatch(request: ApiOperation): Promise<Response> {
        const { endpoint, options, lifetime } = request;
        lifetime.check();
        // A rotation can finish just before another listener signs in.
        if (!this.isCurrentSession(request.generation)) {
            throw new Error("Session changed");
        }
        const headers = new Headers(options.headers);
        if (!headers.has("Content-Type")) {
            headers.set("Content-Type", "application/json");
        }
        if (this.token) headers.set("Authorization", `Bearer ${this.token}`);
        return fetch(`${this.getBaseUrl()}/api${endpoint}`, {
            ...options,
            headers,
            credentials: "include",
            signal: lifetime.signal,
        });
    }

    private apiFailure(
        response: Response,
        data: Record<string, unknown>,
    ): ApiError {
        const message =
            typeof data.error === "string" && data.error
                ? data.error
                : "An error occurred";
        const failure: ApiError = Object.assign(new Error(message), {
            status: response.status,
            data,
        });
        if (response.status === 429 || response.status === 503) {
            failure.retryAfterMs =
                parseRetryAfterMs(response.headers.get("Retry-After")) ??
                undefined;
        }
        return failure;
    }

    private async resolveHttpFailure(
        request: ApiOperation,
        response: Response,
        raw: unknown,
        rotations: number,
    ): Promise<ApiError | null> {
        const { endpoint, generation, lifetime } = request;
        const data = asErrorData(raw, response.statusText);
        const marked = response.status === 401 && data.code === "AUTH_REQUIRED";
        const current = this.isCurrentSession(generation);
        if (!current && endpoint !== "/auth/logout") {
            if (marked) {
                return this.createAuthError(401, { code: "AUTH_REQUIRED" });
            }
            throw new Error("Session changed");
        }
        if (
            endpoint === "/auth/refresh" &&
            response.status === 401 &&
            current
        ) {
            return this.expireSession(response.status, data);
        }
        const error = this.apiFailure(response, data);
        if (!marked || !current || rotations >= MAX_AUTH_RETRIES) return error;

        const refresh = await this.refreshAccessToken();
        lifetime.check();
        if (refresh === "rejected") {
            return this.createAuthError(response.status, data);
        }
        const canRenewLater = this.getRefreshToken() !== null;
        const isStillCurrent = this.isCurrentSession(generation);
        // Nothing can renew this session, so the answer is final. A call
        // without a token has no session to end.
        if (
            refresh === "unavailable" &&
            !canRenewLater &&
            isStillCurrent &&
            this.token
        ) {
            return this.expireSession(response.status, data);
        }
        // A proxy that refused the renewal says nothing about the session.
        error.isRefreshUnavailable =
            refresh === "refused" ||
            (refresh === "unavailable" && canRenewLater);
        return refresh === "ok" && isStillCurrent ? null : error;
    }

    private reportFailure(
        error: ApiError,
        request: ApiOperation,
        attempts: number,
    ): never {
        if (!(request.silent404 && error.status === 404)) {
            sharedFrontendLogger
                .child("API")
                .error("Request failed", { status: error.status, attempts });
        }
        throw error;
    }

    private async performRequest<T>(request: ApiOperation): Promise<T> {
        const { lifetime, endpoint, generation } = request;
        for (let attempt = 0; attempt <= MAX_AUTH_RETRIES; attempt++) {
            const response = await this.dispatch(request);
            const data =
                response.ok && request.readBody
                    ? await request.readBody(response)
                    : await readApiJson(response, lifetime);
            lifetime.check();
            if (!response.ok) {
                const failure = await this.resolveHttpFailure(
                    request,
                    response,
                    data,
                    attempt,
                );
                lifetime.check();
                if (failure) this.reportFailure(failure, request, attempt + 1);
                continue;
            }
            if (
                endpoint !== "/auth/logout" &&
                !this.isCurrentSession(generation)
            ) {
                throw new Error("Session changed");
            }
            return data as T;
        }
        throw new Error("Request retry limit reached");
    }

    /** Send JSON under one deadline. Only identical, uncancelled GETs share work. */
    async request<T>(
        endpoint: string,
        options: ApiRequestOptions = {},
    ): Promise<T> {
        const {
            silent404,
            timeoutMs = DEFAULT_API_TIMEOUT_MS,
            readBody,
            isReconnect = false,
            ...init
        } = options;
        // Same error type as a failed fetch, so callers need no new case.
        if (isOfflineLibrary() && !isReconnect) {
            throw new TypeError("The server is unreachable");
        }
        const generation = this.sessionGeneration;
        const key = sharedGetKey(endpoint, generation, options);
        const existing = key && this.inFlightGetRequests.get(key);
        if (existing) return existing as Promise<T>;
        const request = withRequestDeadline(
            timeoutMs,
            init.signal,
            (lifetime) =>
                this.performRequest<T>({
                    endpoint,
                    generation,
                    lifetime,
                    silent404,
                    readBody,
                    options: init,
                }),
        );
        if (!key) return request;
        this.inFlightGetRequests.set(key, request);
        try {
            return await request;
        } finally {
            if (this.inFlightGetRequests.get(key) === request) {
                this.inFlightGetRequests.delete(key);
            }
        }
    }

    // Generic POST method for convenience
    async post<T = unknown>(endpoint: string, data?: unknown): Promise<T> {
        return this.request<T>(endpoint, {
            method: "POST",
            body: data ? JSON.stringify(data) : undefined,
        });
    }

    // Generic GET method for convenience
    async get<T = unknown>(endpoint: string): Promise<T> {
        return this.request<T>(endpoint, {
            method: "GET",
        });
    }

    // Generic DELETE method for convenience
    async delete<T = unknown>(endpoint: string): Promise<T> {
        return this.request<T>(endpoint, {
            method: "DELETE",
        });
    }

    // Generic PATCH method for convenience
    async patch<T = unknown>(endpoint: string, data?: unknown): Promise<T> {
        return this.request<T>(endpoint, {
            method: "PATCH",
            body: data ? JSON.stringify(data) : undefined,
        });
    }

    /**
     * Get the current token, lazily loading from localStorage if needed.
     * This handles the case where the singleton was created during SSR
     * and this.token wasn't set from localStorage.
     */
    protected getCurrentToken(): string | null {
        // If we already have a token, use it
        if (this.token) {
            return this.token;
        }
        // Try to load from localStorage if on client
        if (typeof window !== "undefined") {
            const storedToken = localStorage.getItem(AUTH_TOKEN_KEY);
            if (storedToken) {
                this.token = storedToken;
                this.tokenInitialized = true;
                this.scheduleProactiveTokenRefresh(storedToken);
                return storedToken;
            }
        }
        return null;
    }

    protected getPlaybackDeviceId(): string {
        if (typeof window === "undefined") {
            return "server";
        }

        try {
            const existing = localStorage.getItem(PLAYBACK_DEVICE_ID_KEY);
            if (existing) {
                return existing;
            }

            const generated =
                typeof crypto !== "undefined" && crypto.randomUUID
                    ? crypto.randomUUID()
                    : `device-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
            localStorage.setItem(PLAYBACK_DEVICE_ID_KEY, generated);
            return generated;
        } catch {
            return "unknown-device";
        }
    }
}
