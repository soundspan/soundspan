import { frontendLogger as sharedFrontendLogger } from "@/lib/logger";
/**
 * Howler.js Audio Engine
 *
 * Singleton manager for audio playback using Howler.js
 * Handles: play, pause, seek, volume, track changes, events
 */

import { Howl, type HowlOptions, Howler } from "howler";
import { streamFailureHint } from "@/lib/audio-engine/audioPlaybackTrackPolicy";
import { detectAndroidWebView } from "@/lib/audio-engine/engineSelectionPolicy";
import { DEFAULT_AUDIO_VOLUME, clampAudioVolume } from "@/lib/audio-volume";

interface ExtendedHowlOptions extends HowlOptions {
    xhr?: {
        method?: string;
        headers?: Record<string, string>;
        withCredentials?: boolean;
        timeout?: number;
    };
}

/** Optional transport settings for a Web Audio request. */
export interface HowlerRequestOptions {
    withCredentials?: boolean;
    requestHeaders?: Record<string, string>;
    timeoutMs?: number;
}

/** Engine events forwarded to the direct playback adapter. */
export type HowlerEventType =
    | "play"
    | "pause"
    | "stop"
    | "end"
    | "seek"
    | "positionleave"
    | "volume"
    | "load"
    | "loaderror"
    | "playerror"
    | "timeupdate";

/** Listener for a single engine event. */
export type HowlerEventCallback = (data?: unknown) => void;

interface HowlerEngineState {
    currentSrc: string | null;
    isPlaying: boolean;
    currentTime: number;
    duration: number;
    volume: number;
    isMuted: boolean;
}

interface NavigatorAudioSession {
    type?: string;
}

const log = sharedFrontendLogger.child("HowlerEngine");

// A Howl can report the media element code or an arbitrary transport error.
// Listeners forward this payload to playback telemetry.
function playbackFailure(error: unknown, fallback: string) {
    if (error === 1 || error === 2 || error === 3 || error === 4) {
        return { error, code: String(error) };
    }
    return { error: streamFailureHint(error) ?? fallback };
}

interface PlaybackSource {
    src: string;
    android: boolean;
    format?: string;
    options?: HowlerRequestOptions;
}

function playbackSource(
    src: string,
    format?: string,
    options?: HowlerRequestOptions,
): PlaybackSource {
    const userAgent =
        typeof navigator === "undefined" ? "" : navigator.userAgent;
    const headers = options?.requestHeaders;
    return {
        src,
        format,
        android: detectAndroidWebView(userAgent),
        options: options
            ? {
                  ...options,
                  requestHeaders: headers ? { ...headers } : undefined,
              }
            : undefined,
    };
}

// Unload also releases the HTML audio node. A failed stop must not bypass it.
function unload(howl: Howl): void {
    try {
        howl.stop();
    } catch {
        log.warn("Sound could not stop");
    }
    try {
        howl.unload();
    } catch {
        log.warn("Sound could not unload");
    }
}

/** Owns one Howler playback attempt and one independent next-track preload. */
class HowlerEngine {
    private howl: Howl | null = null;
    private timeUpdateInterval: NodeJS.Timeout | null = null;
    private eventListeners: Map<HowlerEventType, Set<HowlerEventCallback>> =
        new Map();
    private state: HowlerEngineState = {
        currentSrc: null,
        isPlaying: false,
        currentTime: 0,
        duration: 0,
        volume: DEFAULT_AUDIO_VOLUME,
        isMuted: false,
    };
    private source: PlaybackSource | null = null;
    private isLoading = false;
    private wantsPlayback = false;
    private playPending = false;
    private retryCount = 0;
    private readonly maxRetries = 3;
    private playRetryCount = 0;
    private readonly maxPlayRetries = 1;
    private loadRetry: NodeJS.Timeout | null = null;
    private playRetryTimeoutId: NodeJS.Timeout | null = null;
    private unlockRetry: (() => void) | null = null;
    private audioSessionConfigured: boolean = false;
    private nativeEndedCleanup: (() => void) | null = null; // Cleanup for native <audio> ended listener

    // Seek state management - prevents stale timeupdate events during seeks
    private isSeeking: boolean = false;
    private seekTargetTime: number | null = null;
    private seekTimeoutId: NodeJS.Timeout | null = null;

    // Preload state - for gapless playback
    private preloadHowl: Howl | null = null;
    private preloadSrc: string | null = null;
    private isPreloading: boolean = false;

    constructor() {
        // Initialize event listener maps
        const events: HowlerEventType[] = [
            "play",
            "pause",
            "stop",
            "end",
            "seek",
            "positionleave",
            "volume",
            "load",
            "loaderror",
            "playerror",
            "timeupdate",
        ];
        events.forEach((event) => this.eventListeners.set(event, new Set()));
        this.applyHowlerGlobalPlaybackConfig();
    }

    /**
     * Load and optionally play a new audio source
     * @param src - Audio URL
     * @param autoplay - Whether to auto-play after loading
     * @param format - Audio format hint (mp3, flac, etc.) - required for URLs without extensions
     * @param requestOptions - Optional request headers/credentials/timeout for fetch-backed loads
     */
    load(
        src: string,
        autoplay: boolean = false,
        format?: string,
        isRetry: boolean = false,
        requestOptions?: HowlerRequestOptions,
    ): void {
        if (!src) throw new Error("Playback requires a source");
        if (this.source?.src === src && (this.howl || this.isLoading)) {
            if (autoplay) this.play();
            return;
        }

        const promoted = this.getPreloadedHowl(src);
        const source = playbackSource(src, format, requestOptions);
        this.releaseAttempt();
        this.cancelPreload();
        this.state.currentSrc = src;
        this.source = source;
        this.wantsPlayback = autoplay;
        if (!isRetry) this.retryCount = 0;
        this.startLoad(source, promoted);
    }

    private startLoad(source: PlaybackSource, promoted: Howl | null): void {
        this.isLoading = true;
        const howl: Howl =
            promoted ??
            new Howl({
                ...this.howlOptions(source),
                onload: () => this.finishLoad(howl),
                onloaderror: (_id, error) => this.loadFailed(howl, error),
            });
        this.howl = howl;
        this.bindPlaybackEvents(howl);
        if (!promoted) return;

        howl.on("loaderror", (_id, error) => this.loadFailed(howl, error));
        howl.volume(this.state.isMuted ? 0 : this.state.volume);
        // Give the caller time to attach listeners, just as for a fresh load.
        queueMicrotask(() => this.finishLoad(howl));
    }

    private finishLoad(howl: Howl): void {
        if (this.howl !== howl || !this.isLoading) return;
        this.isLoading = false;
        this.state.duration = howl.duration() || 0;
        this.emit("load", { duration: this.state.duration });
        // A load listener may have already played, paused or changed the source.
        if (this.howl === howl && this.wantsPlayback && !this.playPending)
            this.play();
    }

    private loadFailed(howl: Howl, error: unknown): void {
        const source = this.source;
        if (!source || this.howl !== howl) return;
        log.error("Load failed", { attempt: this.retryCount + 1 });
        const retry = source.android && this.retryCount < this.maxRetries;
        this.releaseAttempt();
        if (retry) {
            this.retryCount++;
            this.isLoading = true;
            const timer = setTimeout(() => {
                if (this.source !== source || this.loadRetry !== timer) return;
                this.loadRetry = null;
                this.startLoad(source, null);
            }, 500 * this.retryCount);
            this.loadRetry = timer;
            return;
        }
        this.source = null;
        this.state.currentSrc = null;
        this.wantsPlayback = false;
        this.emit("loaderror", playbackFailure(error, "Load failed"));
    }

    private howlOptions(source: PlaybackSource): ExtendedHowlOptions {
        const { src, format, android, options } = source;
        const xhr = this.buildXhrOptions(android, options);
        // Long-form media needs HTTP Range seeking. Web Audio avoids pops
        // between tracks in Android WebView.
        const longForm =
            src.includes("/api/podcasts/") || src.includes("/api/audiobooks/");
        return {
            src: [src],
            // Web Audio reads its source with a request, and the content
            // security policy forbids requests to saved files (blob URLs).
            html5: longForm || !android || src.startsWith("blob:"),
            autoplay: false,
            preload: true,
            volume: this.state.isMuted ? 0 : this.state.volume,
            ...(format ? { format: [format] } : {}),
            ...(xhr ? { xhr } : {}),
        };
    }

    /** Play when ready, including an explicit replay after stop. */
    play(): void {
        const source = this.source;
        if (!source) return;
        this.wantsPlayback = true;
        if (this.isLoading || this.playPending) return;
        const howl = this.howl;
        if (!howl) {
            this.retryCount = 0;
            this.startLoad(source, null);
            return;
        }
        if (this.state.isPlaying || howl.playing()) {
            this.state.isPlaying = true;
            return;
        }
        this.clearPlayRetry();
        this.applyHowlerGlobalPlaybackConfig();
        this.resumeAudioContextIfNeeded();
        this.configureAudioSessionForPlayback();
        howl.volume(this.state.isMuted ? 0 : this.state.volume);
        this.playPending = true;
        howl.play();
        // Repeat-one can reuse a sound whose native ended listener fired.
        if (this.howl === howl) this.bindNativeEndedEvent(howl);
    }

    /** Cancel pending autoplay, including unlock and timer retries. */
    pause(): void {
        this.wantsPlayback = false;
        this.clearPlayRetry();
        if (!this.howl || this.isLoading) return;
        if (this.playPending || this.state.isPlaying || this.howl.playing())
            this.howl.pause();
        this.playPending = false;
        this.state.isPlaying = false;
        this.stopTimeUpdates();
    }

    /** Retire the current attempt. A separately buffered next track can still be promoted. */
    stop(): void {
        if (!this.howl && !this.isLoading) return;
        this.wantsPlayback = false;
        this.releaseAttempt();
        this.emit("stop");
    }

    /**
     * Seek to a specific time
     * Includes seek locking to prevent stale timeupdate events from causing UI flicker
     */
    seek(time: number): void {
        if (!this.howl) return;
        this.announceLeave();

        // Set seek lock - this prevents timeupdate from emitting stale values
        this.isSeeking = true;
        this.seekTargetTime = time;

        // Clear any existing seek timeout
        if (this.seekTimeoutId) {
            clearTimeout(this.seekTimeoutId);
        }

        this.state.currentTime = time;
        this.howl.seek(time);
        // Arm before dispatch. A listener may start a new seek or load.
        this.seekTimeoutId = setTimeout(() => this.clearSeek(), 300);
        this.emit("seek", { time });
    }

    /** Lets listeners read the position that the engine is about to leave. */
    private announceLeave(): void {
        if (this.howl)
            this.emit("positionleave", { time: this.getActualCurrentTime() });
    }

    /**
     * Check if currently in a seek operation
     */
    isCurrentlySeeking(): boolean {
        return this.isSeeking;
    }

    /**
     * Get the target seek position (if seeking)
     */
    getSeekTarget(): number | null {
        return this.seekTargetTime;
    }

    /** Reload without autoplay so the caller can seek after the load event. */
    reload(): void {
        const source = this.source;
        if (!source) return;
        this.releaseAttempt();
        this.wantsPlayback = false;
        this.retryCount = 0;
        this.startLoad(source, null);
    }

    /** Warm at most one next track. Its callbacks only own that preload. */
    preload(
        src: string,
        format?: string,
        requestOptions?: HowlerRequestOptions,
    ): void {
        if (!src || this.source?.src === src || this.preloadSrc === src) return;
        this.cancelPreload();
        this.isPreloading = true;
        this.preloadSrc = src;
        const source = playbackSource(src, format, requestOptions);
        const howl: Howl = new Howl({
            ...this.howlOptions(source),
            volume: 0,
            onload: () => {
                if (this.preloadHowl === howl) this.isPreloading = false;
            },
            onloaderror: () => {
                if (this.preloadHowl !== howl) return;
                log.error("Preload failed");
                this.cancelPreload();
            },
        });
        this.preloadHowl = howl;
    }

    /** Release the pending or buffered next sound. */
    cancelPreload(): void {
        const howl = this.preloadHowl;
        this.preloadHowl = null;
        this.preloadSrc = null;
        this.isPreloading = false;
        if (howl) unload(howl);
    }

    /**
     * Check if a source is preloaded and ready
     * @param src - Audio URL to check
     */
    isPreloaded(src: string): boolean {
        return (
            this.preloadSrc === src &&
            this.preloadHowl !== null &&
            !this.isPreloading
        );
    }

    /**
     * Get the preloaded Howl instance and transfer ownership
     * After calling this, the caller owns the Howl and must manage its lifecycle
     * @param src - Audio URL to get preloaded Howl for
     * @returns The preloaded Howl instance or null if not preloaded
     */
    getPreloadedHowl(src: string): Howl | null {
        if (!this.isPreloaded(src)) {
            return null;
        }

        const howl = this.preloadHowl;
        // Transfer ownership - clear preload state without unloading
        this.preloadHowl = null;
        this.preloadSrc = null;
        this.isPreloading = false;

        return howl;
    }

    /**
     * Set volume (0-1)
     */
    setVolume(volume: number): void {
        this.state.volume = clampAudioVolume(volume);

        if (this.howl && !this.state.isMuted) {
            this.howl.volume(this.state.volume);
        }

        this.emit("volume", { volume: this.state.volume });
    }

    /**
     * Mute/unmute
     */
    setMuted(muted: boolean): void {
        this.state.isMuted = muted;

        if (this.howl) {
            this.howl.volume(muted ? 0 : this.state.volume);
        }
    }

    /**
     * Get current playback state
     */
    getState(): Readonly<HowlerEngineState> {
        return { ...this.state };
    }

    /**
     * Get current time (from Howler's state)
     */
    getCurrentTime(): number {
        if (this.howl) {
            const seek = this.howl.seek();
            return typeof seek === "number" ? seek : 0;
        }
        return 0;
    }

    /**
     * Get the ACTUAL current time from the HTML5 audio element
     * This is more accurate than Howler's reported position after failed seeks.
     * Web Audio nodes have no clock, so Howler's own position is used there.
     */
    getActualCurrentTime(): number {
        if (!this.howl) return 0;

        try {
            // Access the underlying HTML5 audio element
            const sounds = (
                this.howl as unknown as {
                    _sounds?: Array<{ _node?: { currentTime?: unknown } }>;
                }
            )._sounds;
            const nodeTime = sounds?.[0]?._node?.currentTime;
            if (typeof nodeTime === "number") return nodeTime || 0;
        } catch {
            // Fallback to Howler's reported time
        }

        return this.getCurrentTime();
    }

    /**
     * Get duration
     */
    getDuration(): number {
        return this.howl?.duration() || 0;
    }

    /**
     * Check if currently playing
     */
    isPlaying(): boolean {
        return this.howl?.playing() || false;
    }

    /**
     * Subscribe to events
     */
    on(event: HowlerEventType, callback: HowlerEventCallback): void {
        this.eventListeners.get(event)?.add(callback);
    }

    /**
     * Unsubscribe from events
     */
    off(event: HowlerEventType, callback: HowlerEventCallback): void {
        this.eventListeners.get(event)?.delete(callback);
    }

    /**
     * Check whether the underlying HTML5 audio element has reached its end.
     * Uses the native `ended` property which is set by the browser's media
     * pipeline regardless of JS timer throttling.
     */
    hasTrackEnded(): boolean {
        if (!this.howl) return false;
        try {
            const sounds = (
                this.howl as unknown as {
                    _sounds?: Array<{ _node?: HTMLAudioElement }>;
                }
            )._sounds;
            const node = sounds?.[0]?._node;
            if (node && node instanceof HTMLMediaElement) {
                return node.ended;
            }
        } catch {
            // Fallback below
        }
        // For Web Audio or inaccessible nodes, use time heuristic
        const duration = this.getDuration();
        const position = this.getActualCurrentTime();
        return duration > 0 && position >= duration - 0.1;
    }

    /**
     * Synthesize a track-end event. Used by foreground recovery when
     * the track finished while the page was hidden but its earlier end
     * delivery was not handled by the orchestrator.
     */
    notifyTrackEnded(): void {
        if (!this.hasTrackEnded()) return;
        this.state.isPlaying = false;
        this.stopTimeUpdates();
        this.emit("end");
    }

    /**
     * Emit event to all listeners
     */
    private emit(event: HowlerEventType, data?: unknown): void {
        const owner = this.howl;
        this.eventListeners.get(event)?.forEach((callback) => {
            if (this.howl !== owner) return;
            try {
                callback(data);
            } catch {
                log.error("Event listener failed", { event });
            }
        });
    }

    /**
     * Start time update interval
     */
    private startTimeUpdates(): void {
        this.stopTimeUpdates();

        this.timeUpdateInterval = setInterval(() => {
            if (this.howl && this.state.isPlaying) {
                const seek = this.howl.seek();
                if (typeof seek === "number") {
                    // During a seek operation, ignore timeupdate events that report stale positions
                    // This prevents the UI flicker where old position briefly shows during seek
                    if (this.isSeeking && this.seekTargetTime !== null) {
                        const isNearTarget =
                            Math.abs(seek - this.seekTargetTime) < 2;
                        if (!isNearTarget) {
                            // Stale position - don't emit, use target instead
                            return;
                        }
                        // Position is near target, seek completed - clear seek state
                        this.clearSeek();
                    }

                    this.state.currentTime = seek;
                    this.emit("timeupdate", { time: seek });
                }
            }
        }, 250); // Update 4 times per second
    }

    /**
     * Stop time update interval
     */
    private stopTimeUpdates(): void {
        if (this.timeUpdateInterval) {
            clearInterval(this.timeUpdateInterval);
            this.timeUpdateInterval = null;
        }
    }

    // Howler dispatches queued events even after unload. Match the instance
    // on every callback so reloading the very same URL is safe.
    private bindPlaybackEvents(howl: Howl): void {
        howl.on("play", () => {
            if (this.howl !== howl) return;
            this.playPending = false;
            // Howler may have queued the pause behind a pending browser
            // play promise. The sound is unlocked when this event arrives.
            if (!this.wantsPlayback) {
                if (howl.playing()) howl.pause();
                return;
            }
            this.state.isPlaying = true;
            this.playRetryCount = 0;
            this.clearPlayRetry();
            this.startTimeUpdates();
            this.emit("play");
        });
        howl.on("pause", () => this.finishPlayback(howl, "pause"));
        howl.on("stop", () => this.finishPlayback(howl, "stop"));
        howl.on("end", () => this.finishPlayback(howl, "end"));
        // Howler's own seek event is not forwarded. It can arrive much later,
        // and seek() has already announced every seek of this engine.
        howl.on("playerror", (_id, error) => {
            if (this.howl === howl && this.wantsPlayback)
                this.handlePlayError(howl, error);
        });
        this.bindNativeEndedEvent(howl);
    }

    private finishPlayback(howl: Howl, event: "end" | "pause" | "stop"): void {
        if (this.howl !== howl) return;
        // A resume may already have superseded this queued pause.
        if (
            event === "pause" &&
            this.wantsPlayback &&
            (this.playPending || howl.playing())
        )
            return;
        if (event === "end" && !this.state.isPlaying) return;
        if (event === "stop") this.state.currentTime = 0;
        this.state.isPlaying = false;
        this.playPending = false;
        this.wantsPlayback = false;
        this.clearPlayRetry();
        this.stopTimeUpdates();
        this.emit(event);
    }

    /**
     * Bind the native HTML5 <audio> element's 'ended' event as a fallback
     * for Howler's timer-polled end detection. Browsers throttle JS timers
     * when the page is hidden (Android lock screen, background tabs), so
     * Howler's onend may never fire. The native event is driven by the
     * media pipeline and fires reliably even when timers are frozen.
     */
    private bindNativeEndedEvent(howl: Howl): void {
        // Remove any previous native ended listener (e.g. from a prior load)
        this.removeNativeEndedListener();

        const sounds = (
            howl as unknown as { _sounds?: Array<{ _node?: HTMLAudioElement }> }
        )._sounds;
        const node = sounds?.[0]?._node;
        if (!node || !(node instanceof HTMLMediaElement)) return;

        const handler = () => {
            if (this.howl !== howl) return;
            this.nativeEndedCleanup = null;
            this.finishPlayback(howl, "end");
        };

        node.addEventListener("ended", handler, { once: true });
        this.nativeEndedCleanup = () => {
            node.removeEventListener("ended", handler);
            this.nativeEndedCleanup = null;
        };
    }

    private removeNativeEndedListener(): void {
        if (this.nativeEndedCleanup) {
            this.nativeEndedCleanup();
        }
    }

    private handlePlayError(howl: Howl, error: unknown): void {
        log.error("Playback failed");
        this.state.isPlaying = false;
        this.playPending = false;
        this.stopTimeUpdates();
        this.clearPlayRetry();
        const retry = () => {
            if (
                this.howl !== howl ||
                this.unlockRetry !== retry ||
                !this.wantsPlayback
            )
                return;
            this.clearPlayRetry();
            this.play();
        };
        this.unlockRetry = retry;
        howl.once("unlock", retry);
        if (this.playRetryCount < this.maxPlayRetries) {
            this.playRetryCount++;
            this.playRetryTimeoutId = setTimeout(retry, 250);
        }
        this.emit("playerror", playbackFailure(error, "Playback failed"));
    }

    private clearPlayRetry(): void {
        if (this.playRetryTimeoutId) clearTimeout(this.playRetryTimeoutId);
        this.playRetryTimeoutId = null;
        if (this.unlockRetry) this.howl?.off("unlock", this.unlockRetry);
        this.unlockRetry = null;
    }

    private resumeAudioContextIfNeeded(): void {
        if (typeof window === "undefined") return;

        const ctx = (Howler as unknown as { ctx?: AudioContext }).ctx;
        if (!ctx) return;
        if (ctx.state === "running") return;

        void ctx.resume().catch(() => {
            log.warn("Audio context could not resume");
        });
    }

    private applyHowlerGlobalPlaybackConfig(): void {
        Howler.autoUnlock = true;
        Howler.autoSuspend = false;
    }

    private configureAudioSessionForPlayback(): void {
        if (this.audioSessionConfigured || typeof navigator === "undefined") {
            return;
        }

        const audioSession = (
            navigator as Navigator & { audioSession?: NavigatorAudioSession }
        ).audioSession;
        if (!audioSession) {
            return;
        }

        try {
            audioSession.type = "playback";
            this.audioSessionConfigured = true;
        } catch {
            log.warn("Playback session could not be configured");
        }
    }

    private buildXhrOptions(
        isAndroidWebView: boolean,
        requestOptions?: HowlerRequestOptions,
    ): ExtendedHowlOptions["xhr"] | undefined {
        const timeoutOverride =
            typeof requestOptions?.timeoutMs === "number" &&
            Number.isFinite(requestOptions.timeoutMs) &&
            requestOptions.timeoutMs > 0
                ? requestOptions.timeoutMs
                : undefined;
        const timeout =
            timeoutOverride ?? (isAndroidWebView ? 30000 : undefined);
        const hasHeaders =
            Boolean(requestOptions?.requestHeaders) &&
            Object.keys(requestOptions?.requestHeaders ?? {}).length > 0;
        const hasWithCredentials =
            typeof requestOptions?.withCredentials === "boolean";

        if (!hasHeaders && !hasWithCredentials && typeof timeout !== "number") {
            return undefined;
        }

        return {
            ...(hasHeaders
                ? {
                      headers: {
                          ...requestOptions?.requestHeaders,
                      },
                  }
                : {}),
            ...(hasWithCredentials
                ? { withCredentials: requestOptions?.withCredentials }
                : {}),
            ...(typeof timeout === "number" ? { timeout } : {}),
        };
    }

    private clearSeek(): void {
        if (this.seekTimeoutId) clearTimeout(this.seekTimeoutId);
        this.seekTimeoutId = null;
        this.isSeeking = false;
        this.seekTargetTime = null;
    }

    private releaseAttempt(): void {
        this.announceLeave();
        if (this.loadRetry) clearTimeout(this.loadRetry);
        this.loadRetry = null;
        this.clearPlayRetry();
        this.clearSeek();
        this.removeNativeEndedListener();
        this.stopTimeUpdates();
        const howl = this.howl;
        this.howl = null;
        this.isLoading = false;
        this.playPending = false;
        this.playRetryCount = 0;
        this.state.isPlaying = false;
        this.state.currentTime = 0;
        this.state.duration = 0;
        if (howl) unload(howl);
    }

    /** Release both sounds, pending operations and all listener registrations. */
    destroy(): void {
        this.releaseAttempt();
        this.cancelPreload();
        this.source = null;
        this.state.currentSrc = null;
        this.wantsPlayback = false;
        this.eventListeners.clear();
    }
}

/** Shared instance used by the Howler playback adapter. */
export const howlerEngine = new HowlerEngine();

// Also export class for testing
export { HowlerEngine };
