import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
    buildEpisodeQueueItem,
    type EpisodeQueueItem,
} from "../../lib/queue-item";
import {
    readPendingTrackStart,
    setPendingTrackStart,
} from "../../lib/audio/pendingTrackStart";
import * as realPlaybackRecoveryPolicy from "../../lib/audio-engine/playbackRecoveryPolicy";
import {
    isPlaybackAutoRestartSuppressed,
    markRemoteTrackChange,
    playbackAdvanceOriginRef,
    setPlaybackAutoRestartSuppressed,
    writePlaybackAdvanceOrigin,
} from "../../lib/audio-engine/playbackAdvanceOrigin";
import {
    afterEach,
    before,
    beforeEach,
    mock,
    test,
    type TestContext,
} from "node:test";

type PlaybackType = "track" | "audiobook" | "podcast" | null;

type Track = {
    id: string;
    title: string;
    duration?: number;
    filePath?: string;
    streamSource?: "local" | "peer" | "tidal" | "youtube" | "youtube-direct";
    tidalTrackId?: number;
    youtubeVideoId?: string;
    artist?: { name?: string };
    album?: { title?: string };
    displayTitle?: string;
    mediaSource?: unknown;
    provider?: {
        providerTrackId?: string;
        tidalTrackId?: number;
        youtubeVideoId?: string;
    };
};

type Podcast = {
    id: string;
    title?: string;
    podcastTitle?: string;
    duration?: number;
    progress?: { currentTime?: number };
};

type Audiobook = {
    id: string;
    duration?: number;
    progress?: { currentTime?: number };
};

class FakeAudioEngine {
    public readonly loadCalls: Array<{ args: unknown[] }> = [];
    public readonly onCalls: Array<{ event: string }> = [];
    public readonly offCalls: Array<{ event: string }> = [];
    public readonly seekCalls: number[] = [];
    public readonly setVolumeCalls: number[] = [];
    public readonly setMutedCalls: boolean[] = [];
    public readonly preloadCalls: Array<{ url: string; format: string }> = [];

    public playCalls = 0;
    public pauseCalls = 0;
    public stopCalls = 0;
    public reloadCalls = 0;
    public notifyTrackEndedCalls = 0;

    public currentTime = 0;
    public actualCurrentTime = 0;
    public duration = 240;
    public playing = false;
    public trackEnded = false;

    private handlers = new Map<string, Set<(payload?: unknown) => void>>();

    reset(): void {
        this.loadCalls.length = 0;
        this.onCalls.length = 0;
        this.offCalls.length = 0;
        this.seekCalls.length = 0;
        this.setVolumeCalls.length = 0;
        this.setMutedCalls.length = 0;
        this.preloadCalls.length = 0;
        this.playCalls = 0;
        this.pauseCalls = 0;
        this.stopCalls = 0;
        this.reloadCalls = 0;
        this.notifyTrackEndedCalls = 0;
        this.currentTime = 0;
        this.actualCurrentTime = 0;
        this.duration = 240;
        this.playing = false;
        this.trackEnded = false;
        this.handlers.clear();
    }

    emit(event: string, payload?: unknown): void {
        const listeners = this.handlers.get(event);
        if (!listeners) return;
        for (const handler of listeners) {
            handler(payload);
        }
    }

    // Both real engines announce a position before they leave it.
    private announceLeave(): void {
        this.emit("positionleave", { timeSec: this.actualCurrentTime });
    }

    load(...args: unknown[]): void {
        this.announceLeave();
        this.loadCalls.push({ args });
    }

    play(): void {
        this.playing = true;
        this.playCalls += 1;
    }

    pause(): void {
        this.playing = false;
        this.pauseCalls += 1;
    }

    stop(): void {
        this.announceLeave();
        this.playing = false;
        this.stopCalls += 1;
    }

    seek(timeSec: number): void {
        this.announceLeave();
        this.currentTime = timeSec;
        this.actualCurrentTime = timeSec;
        this.seekCalls.push(timeSec);
        this.emit("seek", { timeSec });
    }

    reload(): void {
        this.announceLeave();
        this.reloadCalls += 1;
    }

    preload(url: string, format: string): void {
        this.preloadCalls.push({ url, format });
    }

    setVolume(value: number): void {
        this.setVolumeCalls.push(value);
    }

    setMuted(value: boolean): void {
        this.setMutedCalls.push(Boolean(value));
    }

    getCurrentTime(): number {
        return this.currentTime;
    }

    getActualCurrentTime(): number {
        return this.actualCurrentTime;
    }

    getDuration(): number {
        return this.duration;
    }

    isPlaying(): boolean {
        return this.playing;
    }

    hasTrackEnded(): boolean {
        return this.trackEnded;
    }

    notifyTrackEnded(): void {
        this.notifyTrackEndedCalls += 1;
    }

    // Mirrors HybridRuntimeAudioEngine.getActiveEngineDescriptor() (GH #42
    // native-engine soak): this fake has one slot, so it keys off the same
    // runtimeEngineMode the engineMode mock uses.
    getActiveEngineDescriptor(): "howler" | "native" {
        return runtimeEngineMode === "native" ? "native" : "howler";
    }

    on(event: string, handler: (payload?: unknown) => void): void {
        let listeners = this.handlers.get(event);
        if (!listeners) {
            listeners = new Set();
            this.handlers.set(event, listeners);
        }
        listeners.add(handler);
        this.onCalls.push({ event });
    }

    off(event: string, handler: (payload?: unknown) => void): void {
        this.handlers.get(event)?.delete(handler);
        this.offCalls.push({ event });
    }

    destroy(): void {
        this.handlers.clear();
    }
}

type EffectCallback = () => void | (() => void);

type HookSlot =
    | { kind: "ref"; value: { current: unknown } }
    | {
          kind: "callback";
          deps: readonly unknown[] | undefined;
          fn: (...args: unknown[]) => unknown;
      }
    | {
          kind: "effect" | "layout";
          deps: readonly unknown[] | undefined;
          cleanup: (() => void) | null;
      };

class HookRuntime {
    private slots: HookSlot[] = [];
    private cursor = 0;
    private pendingLayouts: Array<{
        index: number;
        callback: EffectCallback;
        deps: readonly unknown[] | undefined;
    }> = [];
    private pendingEffects: Array<{
        index: number;
        callback: EffectCallback;
        deps: readonly unknown[] | undefined;
    }> = [];

    render(component: () => unknown): void {
        this.cursor = 0;
        this.pendingLayouts = [];
        this.pendingEffects = [];

        component();

        this.flush(this.pendingLayouts, "layout");
        this.flush(this.pendingEffects, "effect");
    }

    unmount(): void {
        for (const slot of this.slots) {
            if (
                (slot.kind === "effect" || slot.kind === "layout") &&
                slot.cleanup
            ) {
                slot.cleanup();
                slot.cleanup = null;
            }
        }
        this.slots = [];
        this.cursor = 0;
        this.pendingLayouts = [];
        this.pendingEffects = [];
    }

    useRef<T>(initialValue: T): { current: T } {
        const index = this.cursor;
        this.cursor += 1;

        const slot = this.slots[index];
        if (!slot) {
            const value = { current: initialValue };
            this.slots[index] = { kind: "ref", value };
            return value;
        }
        assert.equal(slot.kind, "ref");
        return slot.value as { current: T };
    }

    useCallback<T extends (...args: unknown[]) => unknown>(
        fn: T,
        deps: readonly unknown[] | undefined,
    ): T {
        const index = this.cursor;
        this.cursor += 1;

        const slot = this.slots[index];
        if (!slot) {
            this.slots[index] = { kind: "callback", deps, fn };
            return fn;
        }

        assert.equal(slot.kind, "callback");
        if (!areDepsEqual(slot.deps, deps)) {
            slot.deps = deps;
            slot.fn = fn;
        }
        return slot.fn as T;
    }

    useEffect(
        callback: EffectCallback,
        deps: readonly unknown[] | undefined,
    ): void {
        this.registerEffect("effect", callback, deps);
    }

    useLayoutEffect(
        callback: EffectCallback,
        deps: readonly unknown[] | undefined,
    ): void {
        this.registerEffect("layout", callback, deps);
    }

    private registerEffect(
        kind: "effect" | "layout",
        callback: EffectCallback,
        deps: readonly unknown[] | undefined,
    ): void {
        const index = this.cursor;
        this.cursor += 1;

        const slot = this.slots[index];
        if (!slot) {
            this.slots[index] = { kind, deps, cleanup: null };
            this.enqueue(kind, index, callback, deps);
            return;
        }

        assert.equal(slot.kind, kind);
        if (!areDepsEqual(slot.deps, deps)) {
            this.enqueue(kind, index, callback, deps);
        }
    }

    private enqueue(
        kind: "effect" | "layout",
        index: number,
        callback: EffectCallback,
        deps: readonly unknown[] | undefined,
    ): void {
        const queue =
            kind === "layout" ? this.pendingLayouts : this.pendingEffects;
        queue.push({ index, callback, deps });
    }

    private flush(
        queue: Array<{
            index: number;
            callback: EffectCallback;
            deps: readonly unknown[] | undefined;
        }>,
        expectedKind: "effect" | "layout",
    ): void {
        for (const entry of queue) {
            const slot = this.slots[entry.index];
            assert.ok(
                slot && (slot.kind === "effect" || slot.kind === "layout"),
            );
            assert.equal(slot.kind, expectedKind);
            if (slot.cleanup) {
                slot.cleanup();
                slot.cleanup = null;
            }
            const cleanup = entry.callback();
            slot.deps = entry.deps;
            slot.cleanup = typeof cleanup === "function" ? cleanup : null;
        }
    }
}

const areDepsEqual = (
    previous: readonly unknown[] | undefined,
    next: readonly unknown[] | undefined,
): boolean => {
    if (!previous || !next) return false;
    if (previous.length !== next.length) return false;
    for (let index = 0; index < previous.length; index += 1) {
        if (!Object.is(previous[index], next[index])) return false;
    }
    return true;
};

const hookRuntime = new HookRuntime();
const engine = new FakeAudioEngine();

const seekSubscribers = new Set<(time: number) => void | Promise<void>>();
const emitSeek = (time: number): void => {
    for (const handler of seekSubscribers) {
        void handler(time);
    }
};

const audioState = {
    currentTrack: null as Track | null,
    currentAudiobook: null as Audiobook | null,
    currentPodcast: null as Podcast | null,
    playbackType: "track" as PlaybackType,
    volume: 0.8,
    isMuted: false,
    repeatMode: "off" as "off" | "one" | "all",
    queue: [] as (Track | EpisodeQueueItem)[],
    currentIndex: 0,
    playOccurrence: 0,
    isShuffle: false,
    shuffleIndices: [] as number[],
};

const playbackState = {
    isPlaying: false,
    currentTime: 0,
    duration: 0,
    isBuffering: false,
    canSeek: true,
};

const playbackCalls = {
    setCurrentTime: [] as number[],
    setCurrentTimeFromEngine: [] as number[],
    setDuration: [] as number[],
    setIsPlaying: [] as boolean[],
    setIsBuffering: [] as boolean[],
    setTargetSeekPosition: [] as Array<number | null>,
    setCanSeek: [] as boolean[],
    setDownloadProgress: [] as Array<number | null>,
    setStreamProfile: [] as Array<unknown>,
};

const audioStateSetterCalls = {
    setCurrentTrack: [] as Array<Track | null>,
    setCurrentAudiobook: [] as Array<Audiobook | null>,
    setCurrentPodcast: [] as Array<Podcast | null>,
    setPlaybackType: [] as Array<PlaybackType>,
};

const controlCalls = {
    pause: 0,
    next: 0,
    nextPodcastEpisode: 0,
    startVibeMode: 0,
};

const apiCalls = {
    getStreamUrl: [] as string[],
    getPodcastEpisodeCacheStatus: [] as Array<{
        podcastId: string;
        episodeId: string;
        signal?: AbortSignal;
    }>,
    updatePodcastProgress: [] as Array<{
        podcastId: string;
        episodeId: string;
        positionSec: number;
        durationSec: number;
        isFinished: boolean;
    }>,
    reportPlaybackClientMetric: [] as Array<Record<string, unknown>>,
    logPlay: [] as Array<Record<string, unknown> & { playId: string }>,
    completePlay: [] as string[],
};
let logPlayFailures = 0;
let sessionGeneration = 0;

const preemptChecks: Array<{
    currentMediaId: string | null;
    previousMediaId: string | null;
    isLoading: boolean;
}> = [];

const toastErrors: string[] = [];
const deviceMessages: string[] = [];
const selectedQueueIndices: number[] = [];
const listenTogetherHostTrackOperations: string[] = [];
const listenTogetherResyncCalls: string[] = [];
const migratingStorageItems = new Map<string, string>();

let runtimeEngineMode: "howler" | "native" = "howler";
let listenTogetherSnapshot: {
    groupId?: string;
    isHost?: boolean;
} | null = null;
let podcastCacheStatus = {
    cached: true,
    downloading: false,
    downloadProgress: null as number | null,
};
let cacheReply: Promise<typeof podcastCacheStatus> | undefined;
let seekToleranceOverride: boolean | null = null;
/** Episode progress on the server. Accepted saves and other devices change it. */
let serverEpisode = { currentTime: 0, isFinished: false };
let mirrorMachineIntentToPlaybackState = false;
const loggerCalls = {
    info: [] as Array<unknown[]>,
    warn: [] as Array<unknown[]>,
    error: [] as Array<unknown[]>,
};

class FakeVisibilityDocument {
    public visibilityState: "hidden" | "visible" = "visible";
    private readonly listeners = new Set<() => void>();

    addEventListener(event: string, listener: () => void): void {
        if (event === "visibilitychange") {
            this.listeners.add(listener);
        }
    }

    removeEventListener(event: string, listener: () => void): void {
        if (event === "visibilitychange") {
            this.listeners.delete(listener);
        }
    }

    dispatchVisibility(state: "hidden" | "visible"): void {
        this.visibilityState = state;
        for (const listener of this.listeners) {
            listener();
        }
    }
}

const installVisibilityDocument = (): FakeVisibilityDocument => {
    const fakeDocument = new FakeVisibilityDocument();
    (globalThis as unknown as { document: FakeVisibilityDocument }).document =
        fakeDocument;
    return fakeDocument;
};

const makeTrack = (id: string, overrides: Partial<Track> = {}): Track => ({
    id,
    title: `Track ${id}`,
    duration: 210,
    filePath: `${id}.mp3`,
    streamSource: "local",
    ...overrides,
});

const resetRecordedCalls = (): void => {
    for (const values of Object.values(playbackCalls)) {
        values.length = 0;
    }
    for (const values of Object.values(audioStateSetterCalls)) {
        values.length = 0;
    }

    controlCalls.pause = 0;
    controlCalls.next = 0;
    controlCalls.nextPodcastEpisode = 0;
    controlCalls.startVibeMode = 0;

    for (const values of Object.values(apiCalls)) {
        values.length = 0;
    }
    preemptChecks.length = 0;
    toastErrors.length = 0;
    deviceMessages.length = 0;
    selectedQueueIndices.length = 0;
    listenTogetherHostTrackOperations.length = 0;
    listenTogetherResyncCalls.length = 0;
    migratingStorageItems.clear();
};

const resetHarnessState = (): void => {
    engine.reset();
    hookRuntime.unmount();
    heartbeatInstances.length = 0;
    resetRecordedCalls();
    resetPlaybackEnvironment();

    audioState.currentTrack = makeTrack("track-1");
    audioState.currentAudiobook = null;
    audioState.currentPodcast = null;
    audioState.playbackType = "track";
    audioState.volume = 0.8;
    audioState.isMuted = false;
    audioState.repeatMode = "off";
    audioState.queue = [audioState.currentTrack, makeTrack("track-2")];
    audioState.currentIndex = 0;
    audioState.isShuffle = false;
    audioState.shuffleIndices = [0, 1];

    playbackState.isPlaying = false;
    playbackState.currentTime = 0;
    playbackState.duration = 0;
    playbackState.isBuffering = false;
    playbackState.canSeek = true;
};

const resetPlaybackEnvironment = (): void => {
    runtimeEngineMode = "howler";
    listenTogetherSnapshot = null;
    playbackAdvanceOriginRef.current = null;
    setPlaybackAutoRestartSuppressed(false);
    podcastCacheStatus = {
        cached: true,
        downloading: false,
        downloadProgress: null,
    };
    cacheReply = undefined;
    seekToleranceOverride = null;
    serverEpisode = { currentTime: 0, isFinished: false };
    logPlayFailures = 0;
    mirrorMachineIntentToPlaybackState = false;
    loggerCalls.info.length = 0;
    loggerCalls.warn.length = 0;
    loggerCalls.error.length = 0;
    seekSubscribers.clear();
};

const applyValue = <T>(incoming: T | ((previous: T) => T), previous: T): T => {
    if (typeof incoming === "function") {
        return (incoming as (value: T) => T)(previous);
    }
    return incoming;
};

mock.module("react", {
    exports: {
        default: {
            createElement: (..._args: unknown[]) => ({ __mocked: true }),
            createContext: <T>(defaultValue: T) => ({
                __defaultValue: defaultValue,
            }),
            useContext: (context: { __defaultValue: unknown } | null) =>
                context?.__defaultValue ?? {
                    prefetchQuery: async () => undefined,
                },
            useRef: <T>(value: T) => hookRuntime.useRef(value),
            useCallback: <T extends (...args: unknown[]) => unknown>(
                fn: T,
                deps?: readonly unknown[],
            ) => hookRuntime.useCallback(fn, deps),
            useEffect: (effect: EffectCallback, deps?: readonly unknown[]) =>
                hookRuntime.useEffect(effect, deps),
            useLayoutEffect: (
                effect: EffectCallback,
                deps?: readonly unknown[],
            ) => hookRuntime.useLayoutEffect(effect, deps),
            useState: <T>(initial: T | (() => T)) => [
                typeof initial === "function"
                    ? (initial as () => T)()
                    : initial,
                () => undefined,
            ],
            useMemo: <T>(factory: () => T) => factory(),
            memo: <T>(component: T) => component,
            forwardRef: <T>(render: T) => render,
            Fragment: "mock-fragment",
        },
        memo: <T>(component: T) => component,
        createContext: <T>(defaultValue: T) => ({
            __defaultValue: defaultValue,
        }),
        useContext: (context: { __defaultValue: unknown } | null) =>
            context?.__defaultValue ?? { prefetchQuery: async () => undefined },
        useRef: <T>(value: T) => hookRuntime.useRef(value),
        useCallback: <T extends (...args: unknown[]) => unknown>(
            fn: T,
            deps?: readonly unknown[],
        ) => hookRuntime.useCallback(fn, deps),
        useEffect: (effect: EffectCallback, deps?: readonly unknown[]) =>
            hookRuntime.useEffect(effect, deps),
        useLayoutEffect: (effect: EffectCallback, deps?: readonly unknown[]) =>
            hookRuntime.useLayoutEffect(effect, deps),
    },
});

mock.module("react/jsx-runtime", {
    exports: {
        Fragment: "mock-fragment",
        jsx: (..._args: unknown[]) => ({ __mocked: true }),
        jsxs: (..._args: unknown[]) => ({ __mocked: true }),
    },
});

mock.module("@/components/player/PlaybackProgressSnapshot", {
    exports: {
        PlaybackProgressSnapshot: () => null,
    },
});

mock.module("@/lib/audio-engine", {
    exports: {
        createRuntimeAudioEngine: () => engine,
    },
});

mock.module("@/lib/audio-state-context", {
    exports: {
        useAudioState: () => ({
            currentTrack: audioState.currentTrack,
            currentAudiobook: audioState.currentAudiobook,
            currentPodcast: audioState.currentPodcast,
            playbackType: audioState.playbackType,
            volume: audioState.volume,
            isMuted: audioState.isMuted,
            repeatMode: audioState.repeatMode,
            setCurrentAudiobook: (
                value:
                    | Audiobook
                    | null
                    | ((previous: Audiobook | null) => Audiobook | null),
            ) => {
                audioState.currentAudiobook = applyValue(
                    value,
                    audioState.currentAudiobook,
                );
                audioStateSetterCalls.setCurrentAudiobook.push(
                    audioState.currentAudiobook,
                );
            },
            setCurrentTrack: (
                value:
                    Track | null | ((previous: Track | null) => Track | null),
            ) => {
                audioState.currentTrack = applyValue(
                    value,
                    audioState.currentTrack,
                );
                audioStateSetterCalls.setCurrentTrack.push(
                    audioState.currentTrack,
                );
            },
            setCurrentPodcast: (
                value:
                    | Podcast
                    | null
                    | ((previous: Podcast | null) => Podcast | null),
            ) => {
                audioState.currentPodcast = applyValue(
                    value,
                    audioState.currentPodcast,
                );
                audioStateSetterCalls.setCurrentPodcast.push(
                    audioState.currentPodcast,
                );
            },
            setPlaybackType: (
                value:
                    PlaybackType | ((previous: PlaybackType) => PlaybackType),
            ) => {
                audioState.playbackType = applyValue(
                    value,
                    audioState.playbackType,
                );
                audioStateSetterCalls.setPlaybackType.push(
                    audioState.playbackType,
                );
            },
            queue: audioState.queue,
            currentIndex: audioState.currentIndex,
            playOccurrence: audioState.playOccurrence,
            isShuffle: audioState.isShuffle,
            shuffleIndices: audioState.shuffleIndices,
        }),
    },
});

// Match the stable useState setters returned by the playback provider.
const setCanSeek = (value: boolean) => {
    playbackState.canSeek = value;
    playbackCalls.setCanSeek.push(value);
};
const setDownloadProgress = (value: number | null) => {
    playbackCalls.setDownloadProgress.push(value);
};

mock.module("@/lib/audio-playback-context", {
    exports: {
        usePlaybackStatus: () => ({
            isPlaying: playbackState.isPlaying,
            setCurrentTime: (value: number) => {
                playbackState.currentTime = value;
                playbackCalls.setCurrentTime.push(value);
            },
            setCurrentTimeFromEngine: (value: number) => {
                playbackState.currentTime = value;
                playbackCalls.setCurrentTimeFromEngine.push(value);
            },
            setDuration: (value: number) => {
                playbackState.duration = value;
                playbackCalls.setDuration.push(value);
            },
            setIsPlaying: () => {
                throw new Error(
                    "Engine notifications cannot impersonate listener actions",
                );
            },
            setIsPlayingFromEngine: (value: boolean) => {
                playbackState.isPlaying = value;
                playbackCalls.setIsPlaying.push(value);
            },
            isBuffering: playbackState.isBuffering,
            setIsBuffering: (value: boolean) => {
                playbackState.isBuffering = value;
                playbackCalls.setIsBuffering.push(value);
            },
            setTargetSeekPosition: (value: number | null) => {
                playbackCalls.setTargetSeekPosition.push(value);
            },
            canSeek: playbackState.canSeek,
            setCanSeek,
            setDownloadProgress,
            setStreamProfile: (value: unknown) => {
                playbackCalls.setStreamProfile.push(value);
            },
        }),
        usePlaybackProgress: () => ({
            currentTime: playbackState.currentTime,
        }),
    },
});

function useWriterControls() {
    const [saveProgress, noteRemoteProgress] = useProgressWriter(
        {
            currentAudiobook: null,
            playbackType: null,
            setCurrentAudiobook: () => undefined,
            setPlaybackType: () => undefined,
        },
        { setCurrentTime: () => undefined },
    );
    return { saveProgress, noteRemoteProgress };
}

mock.module("@/lib/audio-controls-context", {
    exports: {
        useAudioControls: () => ({
            ...useWriterControls(),
            seek: (time: number) => emitSeek(time),
            pause: () => {
                controlCalls.pause += 1;
            },
            next: () => {
                controlCalls.next += 1;
            },
            advanceQueue: () => {
                controlCalls.next += 1;
            },
            nextPodcastEpisode: () => {
                controlCalls.nextPodcastEpisode += 1;
            },
            playQueueIndex: (index: number) => {
                selectedQueueIndices.push(index);
            },
            startVibeMode: async () => {
                controlCalls.startVibeMode += 1;
                return { success: false, trackCount: 0 };
            },
        }),
    },
});

mock.module("@/lib/audio-load-preemption", {
    exports: {
        shouldAllowInitialPersistedTrackResume: (input: {
            isInitialTrackLoad: boolean;
            listenTogetherActiveOrPending: boolean;
        }) => input.isInitialTrackLoad && !input.listenTogetherActiveOrPending,
        shouldPreemptInFlightAudioLoad: (input: {
            currentMediaId: string | null;
            previousMediaId: string | null;
            isLoading: boolean;
        }) => {
            preemptChecks.push(input);
            return Boolean(
                input.isLoading &&
                input.currentMediaId &&
                input.previousMediaId &&
                input.currentMediaId !== input.previousMediaId,
            );
        },
    },
});

mock.module("@/lib/api", {
    exports: {
        api: {
            captureSession: () => {
                const captured = sessionGeneration;
                return () => captured === sessionGeneration;
            },
            logPlay: async (
                play: Record<string, unknown> & { playId: string },
            ) => {
                apiCalls.logPlay.push(play);
                if (logPlayFailures > 0) {
                    logPlayFailures -= 1;
                    throw new TypeError("offline");
                }
            },
            completePlay: async (playId: string) => {
                apiCalls.completePlay.push(playId);
            },
            getStreamUrl: (trackId: string) => {
                apiCalls.getStreamUrl.push(trackId);
                return `https://stream.test/direct/${trackId}`;
            },
            getTidalStreamUrl: (trackId: number) =>
                `https://stream.test/tidal/${trackId}`,
            getYtMusicStreamUrl: (
                videoId: string,
                _quality?: string,
                usePublic?: boolean,
            ) =>
                `https://stream.test/${usePublic ? "public" : "linked"}/${videoId}`,
            getAudiobookStreamUrl: (bookId: string) =>
                `https://stream.test/audiobook/${bookId}`,
            getPodcastEpisodeStreamUrl: (
                podcastId: string,
                episodeId: string,
            ) => `https://stream.test/podcast/${podcastId}/${episodeId}`,
            getPodcastEpisodeCacheStatus: async (
                podcastId: string,
                episodeId: string,
                signal?: AbortSignal,
            ) => {
                apiCalls.getPodcastEpisodeCacheStatus.push({
                    podcastId,
                    episodeId,
                    signal,
                });
                if (cacheReply) return cacheReply;
                return {
                    cached: podcastCacheStatus.cached,
                    downloading: podcastCacheStatus.downloading,
                    downloadProgress: podcastCacheStatus.downloadProgress,
                };
            },
            getPodcast: async () => ({
                episodes: [
                    {
                        id: "ep1",
                        progress: { ...serverEpisode },
                    },
                ],
            }),
            updateAudiobookProgress: async () => ({ success: true }),
            updatePodcastProgress: async (
                podcastId: string,
                episodeId: string,
                positionSec: number,
                durationSec: number,
                isFinished: boolean,
            ) => {
                apiCalls.updatePodcastProgress.push({
                    podcastId,
                    episodeId,
                    positionSec,
                    durationSec,
                    isFinished,
                });
                serverEpisode = { currentTime: positionSec, isFinished };
                return { success: true };
            },
            reportPlaybackClientMetric: async (
                payload: Record<string, unknown>,
            ) => {
                apiCalls.reportPlaybackClientMetric.push(payload);
            },
        },
    },
});

mock.module("@/lib/audio-engine/engineMode", {
    exports: {
        resolveStreamingEngineMode: () => runtimeEngineMode,
    },
});

mock.module("@/lib/audio-engine/recoveryPolicy", {
    exports: {
        resolveLocalAuthoritativeRecovery: (
            local: { positionSec: number; shouldPlay: boolean },
            server?: { resumeAtSec?: number },
        ) => ({
            resumeAtSec: Math.max(
                0,
                local.positionSec > 0
                    ? local.positionSec
                    : Number.isFinite(server?.resumeAtSec)
                      ? (server?.resumeAtSec ?? 0)
                      : 0,
            ),
            shouldPlay: local.shouldPlay,
            authority: "local",
        }),
    },
});

mock.module("@/lib/audio-engine/playbackRecoveryPolicy", {
    exports: {
        ...realPlaybackRecoveryPolicy,
        isSeekWithinTolerance: (
            actual: number,
            target: number,
            toleranceSec?: number,
        ) =>
            seekToleranceOverride ??
            realPlaybackRecoveryPolicy.isSeekWithinTolerance(
                actual,
                target,
                toleranceSec,
            ),
    },
});

mock.module("@/lib/audio-seek-emitter", {
    exports: {
        audioSeekEmitter: {
            subscribe: (handler: (time: number) => void | Promise<void>) => {
                seekSubscribers.add(handler);
                return () => {
                    seekSubscribers.delete(handler);
                };
            },
        },
    },
});

mock.module("@/lib/query-events", {
    exports: {
        dispatchQueryEvent: () => undefined,
    },
});

mock.module("@/lib/listen-together-session", {
    exports: {
        enqueueLatestListenTogetherHostTrackOperation: async (operation: {
            action: string;
        }) => {
            listenTogetherHostTrackOperations.push(operation.action);
        },
        getListenTogetherSessionSnapshot: () => listenTogetherSnapshot,
        isListenTogetherActiveOrPending: () =>
            Boolean(listenTogetherSnapshot?.groupId),
        resolveListenTogetherFollowerGroupId: (
            snapshot: { groupId?: string; isHost?: boolean } | null,
        ) =>
            snapshot?.groupId && snapshot.isHost !== true
                ? snapshot.groupId
                : null,
        requestListenTogetherGroupResync: async (groupId?: string) => {
            if (typeof groupId === "string" && groupId.length > 0) {
                listenTogetherResyncCalls.push(groupId);
            }
        },
    },
});

mock.module("@/lib/storage-migration", {
    exports: {
        createMigratingStorageKey: (key: string) => key,
        PODCAST_DEBUG_STORAGE_KEY: "podcast_debug",
        readMigratingStorageItem: (key: string) =>
            migratingStorageItems.get(key) ?? null,
    },
});

const playbackMachine = { state: "IDLE" as string };
const heartbeatInstances: MockHeartbeatMonitor[] = [];

const transitionPlaybackMachine = (next: string): boolean => {
    playbackMachine.state = next;
    if (mirrorMachineIntentToPlaybackState && next === "READY") {
        playbackState.isPlaying = false;
        playbackCalls.setIsPlaying.push(false);
    }
    if (mirrorMachineIntentToPlaybackState && next === "PLAYING") {
        playbackState.isPlaying = true;
        playbackCalls.setIsPlaying.push(true);
    }
    return true;
};

class MockHeartbeatMonitor {
    public monitoring = false;
    public stalled = false;
    private options: Record<string, unknown>;
    private readonly callbacks: Record<string, () => void>;
    private bufferTimeout: NodeJS.Timeout | null = null;

    constructor(
        callbacks: Record<string, () => void>,
        options: Record<string, unknown> = {},
    ) {
        this.callbacks = callbacks;
        this.options = options;
        heartbeatInstances.push(this);
    }

    start(): void {
        this.monitoring = true;
    }

    stop(): void {
        this.monitoring = false;
    }

    startBufferTimeout(): void {
        this.clearBufferTimeout();
        const timeoutMs =
            typeof this.options.bufferTimeout === "number"
                ? this.options.bufferTimeout
                : 1000;
        this.bufferTimeout = setTimeout(() => {
            this.callbacks.onBufferTimeout?.();
        }, timeoutMs);
    }

    clearBufferTimeout(): void {
        if (this.bufferTimeout) {
            clearTimeout(this.bufferTimeout);
            this.bufferTimeout = null;
        }
    }

    updateConfig(next: Record<string, unknown>): void {
        this.options = { ...this.options, ...next };
    }

    notifyProgress(_time: number): void {}

    triggerStall(): void {
        this.callbacks.onStall?.();
    }

    triggerUnexpectedStop(): void {
        this.callbacks.onUnexpectedStop?.();
    }

    triggerBufferTimeout(): void {
        this.callbacks.onBufferTimeout?.();
    }

    destroy(): void {
        this.clearBufferTimeout();
        this.monitoring = false;
    }
}

mock.module("@/lib/audio", {
    exports: {
        playbackStateMachine: {
            transition: transitionPlaybackMachine,
            forceTransition: transitionPlaybackMachine,
            getState: () => playbackMachine.state,
            get isPlaying() {
                return playbackMachine.state === "PLAYING";
            },
            get isBuffering() {
                return playbackMachine.state === "BUFFERING";
            },
        },
        HeartbeatMonitor: MockHeartbeatMonitor,
    },
});

let ytLinked = false;
mock.module("@/hooks/useProviderStatus", {
    exports: {
        useProviderStatus: () => ({
            status: ytLinked
                ? { enabled: true, available: true, authenticated: true }
                : undefined,
        }),
    },
});

mock.module("@tanstack/react-query", {
    exports: {
        useQueryClient: () => ({
            prefetchQuery: async () => undefined,
        }),
    },
});

mock.module("@/hooks/useLyrics", {
    exports: {
        fetchLyrics: async () => null,
        lyricsQueryKeys: {
            lyrics: (trackId: string) => ["lyrics", trackId],
        },
    },
});

mock.module("@/lib/lyrics-cache-policy", {
    exports: {
        LYRICS_QUERY_STALE_TIME: 60_000,
    },
});

mock.module("sonner", {
    exports: {
        toast: {
            error: (message: string) => {
                toastErrors.push(message);
            },
            info: () => {},
        },
    },
});

mock.module("@/lib/logger", {
    exports: {
        frontendLogger: (() => {
            const logger = {
                info: (...args: unknown[]) => {
                    loggerCalls.info.push(args);
                },
                warn: (...args: unknown[]) => {
                    loggerCalls.warn.push(args);
                },
                error: (...args: unknown[]) => {
                    loggerCalls.error.push(args);
                },
                child: () => logger,
            };
            return logger;
        })(),
    },
});

mock.module("@soundspan/media-metadata-contract", {
    exports: {
        normalizeCanonicalMediaProviderIdentity: (input: {
            streamSource?: "local" | "tidal" | "youtube";
            tidalTrackId?: number;
            youtubeVideoId?: string;
        }) => {
            if (input.streamSource === "tidal" || input.tidalTrackId) {
                return { source: "tidal" };
            }
            if (input.streamSource === "youtube" || input.youtubeVideoId) {
                return { source: "youtube" };
            }
            return { source: "local" };
        },
        toAudioEngineSourceType: (source: "local" | "tidal" | "youtube") =>
            source === "youtube" ? "ytmusic" : source,
    },
});

let useProgressWriter: typeof import("../../hooks/useProgressWriter").useProgressWriter;
let orchestratorComponent: (() => null) | null = null;

before(async () => {
    ({ useProgressWriter } = await import("../../hooks/useProgressWriter"));
    const orchestratorModule =
        await import("../../components/player/AudioPlaybackOrchestrator");
    orchestratorComponent =
        orchestratorModule.AudioPlaybackOrchestrator as unknown as () => null;
});

beforeEach(() => {
    ytLinked = false;
    resetHarnessState();
    playbackMachine.state = "IDLE";
});

afterEach(() => {
    hookRuntime.unmount();
    delete (globalThis as { window?: unknown }).window;
    delete (globalThis as { document?: unknown }).document;
    try {
        mock.timers.reset();
    } catch {
        // No timer mocks were active in this test.
    }
});

const renderOrchestrator = (): void => {
    assert.ok(orchestratorComponent, "orchestrator should be imported");
    hookRuntime.render(orchestratorComponent as () => null);
};

const rerenderOrchestrator = (): void => {
    assert.ok(orchestratorComponent, "orchestrator should be imported");
    hookRuntime.render(orchestratorComponent as () => null);
};

const flushAsync = async (ticks = 6): Promise<void> => {
    for (let index = 0; index < ticks; index += 1) {
        await Promise.resolve();
    }
};

const enableWindowMetrics = (
    runtimeConfig: Record<string, unknown> = {},
): void => {
    (globalThis as unknown as { window?: Record<string, unknown> }).window = {
        __SOUNDSPAN_RUNTIME_CONFIG__: runtimeConfig,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
    };
};

const getServerSignalEvents = (
    eventName: string,
): Array<Record<string, unknown>> => {
    return apiCalls.reportPlaybackClientMetric.filter(
        (payload) => payload.event === eventName,
    );
};

const emitFatalLoadError = async (): Promise<void> => {
    engine.emit("loaderror", {
        error: new Error("fatal decode failure"),
        code: "MEDIA_ERR_DECODE",
        recoverable: false,
    });
    await flushAsync(10);
};

const failPlayingTrack = async (): Promise<void> => {
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    await emitFatalLoadError();
    mock.timers.tick(1_201);
    await flushAsync();
};

const selectTrack = (tracks: Track[], index: number): void => {
    audioState.currentTrack = tracks[index];
    audioState.currentIndex = index;
    rerenderOrchestrator();
};

const applyListenTogetherResume = async (
    tracks: Track[],
    index: number,
): Promise<void> => {
    markRemoteTrackChange(
        audioState.currentTrack?.id ?? null,
        tracks[index]?.id ?? null,
    );
    selectTrack(tracks, index);
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await flushAsync();
    playbackState.isPlaying = true;
    rerenderOrchestrator();
    await flushAsync();
};

const applyManualListenTogetherSelection = async (
    tracks: Track[],
    index: number,
): Promise<void> => {
    writePlaybackAdvanceOrigin("manual", audioState.currentTrack?.id ?? null);
    await applyListenTogetherResume(tracks, index);
};

test("mounts and unmounts the orchestrator without throwing", () => {
    renderOrchestrator();
    assert.doesNotThrow(() => hookRuntime.unmount());
});

test("recoverable autoplay rejection preserves the track without scheduling a skip", async () => {
    mock.timers.enable();
    playbackState.isPlaying = true;
    const currentTrack = makeTrack("autoplay-blocked");
    audioState.currentTrack = currentTrack;
    audioState.queue = [currentTrack, makeTrack("autoplay-next")];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    await flushAsync();

    engine.playing = false;
    engine.emit("playerror", {
        error: new DOMException("Play requires a gesture", "NotAllowedError"),
        code: "NotAllowedError",
        recoverable: true,
    });
    await flushAsync(10);

    assert.equal(audioState.currentTrack?.id, "autoplay-blocked");
    assert.equal(playbackState.isPlaying, false);
    assert.equal(playbackState.isBuffering, true);
    assert.notEqual(playbackMachine.state, "ERROR");

    const pauses = engine.pauseCalls;
    rerenderOrchestrator();
    await flushAsync();
    assert.equal(engine.pauseCalls, pauses);
    mock.timers.tick(1_201);
    await flushAsync();
    assert.equal(controlCalls.next, 0);

    engine.playing = true;
    engine.emit("play");
    await flushAsync();
    assert.equal(playbackMachine.state, "PLAYING");
    assert.equal(playbackState.isPlaying, true);
});

test("foreground visibility does not bypass a tripped failure breaker", async () => {
    mock.timers.enable();
    const visibilityDocument = installVisibilityDocument();
    const tracks = [
        makeTrack("breaker-1"),
        makeTrack("breaker-2"),
        makeTrack("breaker-3"),
        makeTrack("breaker-4"),
    ];
    audioState.currentTrack = tracks[0];
    audioState.queue = tracks;

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });

    await emitFatalLoadError();
    mock.timers.tick(1_201);
    await flushAsync();
    assert.equal(controlCalls.next, 1);

    audioState.currentTrack = tracks[1];
    audioState.currentIndex = 1;
    rerenderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await emitFatalLoadError();
    mock.timers.tick(1_201);
    await flushAsync();
    assert.equal(controlCalls.next, 2);

    audioState.currentTrack = tracks[2];
    audioState.currentIndex = 2;
    rerenderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await emitFatalLoadError();
    mock.timers.tick(1_201);
    await flushAsync();
    assert.equal(controlCalls.next, 2);

    visibilityDocument.dispatchVisibility("hidden");
    visibilityDocument.dispatchVisibility("visible");

    await emitFatalLoadError();
    mock.timers.tick(1_201);
    await flushAsync();
    assert.equal(controlCalls.next, 2);
    assert.equal(isPlaybackAutoRestartSuppressed(), true);
});

test("three play events without playback progress trip the error breaker", async () => {
    mock.timers.enable();
    const tracks = [
        makeTrack("failed-play-1"),
        makeTrack("failed-play-2"),
        makeTrack("failed-play-3"),
        makeTrack("unreached-track"),
    ];
    audioState.currentTrack = tracks[0];
    audioState.queue = tracks;

    renderOrchestrator();
    await flushAsync();

    for (let index = 0; index < 3; index += 1) {
        await failPlayingTrack();

        if (index < 2) {
            selectTrack(tracks, index + 1);
            await flushAsync();
        }
    }

    assert.equal(controlCalls.next, 2);
});

test("listen-together host error advances preserve consecutive failures until the breaker trips", async () => {
    mock.timers.enable();
    const tracks = [
        makeTrack("lt-host-failure-1"),
        makeTrack("lt-host-failure-2"),
        makeTrack("lt-host-failure-3"),
        makeTrack("lt-host-unreached"),
    ];
    listenTogetherSnapshot = { groupId: "lt-host-breaker", isHost: true };
    audioState.currentTrack = tracks[0];
    audioState.queue = tracks;

    renderOrchestrator();
    await flushAsync();

    for (let index = 0; index < 3; index += 1) {
        await failPlayingTrack();
        if (index < 2) {
            if (index === 0) mock.timers.tick(31_000);
            await applyListenTogetherResume(tracks, index + 1);
        }
    }

    assert.deepEqual(listenTogetherHostTrackOperations, ["next", "next"]);
    assert.ok(
        loggerCalls.warn.some((args) =>
            String(args[0]).includes("circuit breaker tripped"),
        ),
    );
});

test("listen-together follower resync preserves consecutive failures until the breaker trips", async () => {
    mock.timers.enable();
    const tracks = [
        makeTrack("lt-follower-failure-1"),
        makeTrack("lt-follower-failure-2"),
        makeTrack("lt-follower-failure-3"),
        makeTrack("lt-follower-unreached"),
    ];
    listenTogetherSnapshot = {
        groupId: "lt-follower-breaker",
        isHost: false,
    };
    audioState.currentTrack = tracks[0];
    audioState.queue = tracks;

    renderOrchestrator();
    await flushAsync();

    for (let index = 0; index < 3; index += 1) {
        await failPlayingTrack();
        if (index < 2) {
            await applyListenTogetherResume(tracks, index + 1);
        }
    }

    assert.deepEqual(listenTogetherResyncCalls, [
        "lt-follower-breaker",
        "lt-follower-breaker",
    ]);
    assert.ok(
        loggerCalls.warn.some((args) =>
            String(args[0]).includes("circuit breaker tripped"),
        ),
    );
    assert.equal(playbackState.isBuffering, false);
    assert.equal(playbackMachine.state, "READY");
    assert.equal(isPlaybackAutoRestartSuppressed(), true);
});

test("same-track follower recoveries confirm progress after every fatal error", async () => {
    mock.timers.enable();
    const track = makeTrack("lt-follower-same-track-recovery");
    listenTogetherSnapshot = {
        groupId: "lt-follower-same-track-recovery",
        isHost: false,
    };
    audioState.currentTrack = track;
    audioState.queue = [track, makeTrack("lt-follower-next")];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 0 });
    engine.emit("timeupdate", { timeSec: 0.5 });

    for (const baselineSeconds of [10, 20, 30]) {
        await emitFatalLoadError();
        mock.timers.tick(1_201);
        await flushAsync();
        engine.emit("load", { durationSec: 210 });
        engine.playing = true;
        engine.emit("timeupdate", { timeSec: baselineSeconds });
        engine.emit("timeupdate", { timeSec: baselineSeconds + 0.5 });
    }

    assert.deepEqual(listenTogetherResyncCalls, [
        "lt-follower-same-track-recovery",
        "lt-follower-same-track-recovery",
        "lt-follower-same-track-recovery",
    ]);
    assert.equal(
        loggerCalls.warn.some((args) =>
            String(args[0]).includes("circuit breaker tripped"),
        ),
        false,
    );
    assert.equal(isPlaybackAutoRestartSuppressed(), false);
});

test("fresh host media resets two follower failures before the next failure", async () => {
    mock.timers.enable();
    const tracks = [
        makeTrack("lt-follower-prior-1"),
        makeTrack("lt-follower-prior-2"),
        makeTrack("lt-follower-resynced"),
        makeTrack("lt-follower-host-selection"),
        makeTrack("lt-follower-after-host-selection"),
    ];
    listenTogetherSnapshot = {
        groupId: "lt-follower-fresh-host-media",
        isHost: false,
    };
    audioState.currentTrack = tracks[0];
    audioState.queue = tracks;

    renderOrchestrator();
    await flushAsync();

    await failPlayingTrack();
    await applyListenTogetherResume(tracks, 1);
    await failPlayingTrack();
    await applyListenTogetherResume(tracks, 2);

    await applyListenTogetherResume(tracks, 3);
    await failPlayingTrack();

    assert.deepEqual(listenTogetherResyncCalls, [
        "lt-follower-fresh-host-media",
        "lt-follower-fresh-host-media",
        "lt-follower-fresh-host-media",
    ]);
    assert.equal(
        loggerCalls.warn.some((args) =>
            String(args[0]).includes("circuit breaker tripped"),
        ),
        false,
    );
});

test("manual host selection overrides an outstanding error advance", async () => {
    mock.timers.enable();
    const tracks = [
        makeTrack("lt-overlap-error-source"),
        makeTrack("lt-overlap-auto-target"),
        makeTrack("lt-overlap-manual-target"),
        makeTrack("lt-overlap-after-manual"),
        makeTrack("lt-overlap-unreached"),
    ];
    listenTogetherSnapshot = { groupId: "lt-overlap", isHost: true };
    audioState.currentTrack = tracks[0];
    audioState.queue = tracks;

    renderOrchestrator();
    await flushAsync();

    await failPlayingTrack();
    await applyManualListenTogetherSelection(tracks, 2);
    await failPlayingTrack();
    await applyListenTogetherResume(tracks, 3);
    await failPlayingTrack();

    assert.deepEqual(listenTogetherHostTrackOperations, [
        "next",
        "next",
        "next",
    ]);
    assert.equal(
        loggerCalls.warn.some((args) =>
            String(args[0]).includes("circuit breaker tripped"),
        ),
        false,
    );
});

test("manual listen-together track changes still reset prior failures", async () => {
    mock.timers.enable();
    const tracks = [
        makeTrack("lt-before-manual-1"),
        makeTrack("lt-before-manual-2"),
        makeTrack("lt-before-manual-3"),
        makeTrack("lt-manual-selection"),
        makeTrack("lt-after-manual"),
    ];
    listenTogetherSnapshot = { groupId: "lt-manual-reset", isHost: true };
    audioState.currentTrack = tracks[0];
    audioState.queue = tracks;

    renderOrchestrator();
    await flushAsync();

    for (let index = 0; index < 2; index += 1) {
        await failPlayingTrack();
        await applyListenTogetherResume(tracks, index + 1);
    }

    await applyManualListenTogetherSelection(tracks, 3);
    await failPlayingTrack();

    assert.deepEqual(listenTogetherHostTrackOperations, [
        "next",
        "next",
        "next",
    ]);
    assert.equal(
        loggerCalls.warn.some((args) =>
            String(args[0]).includes("circuit breaker tripped"),
        ),
        false,
    );
});

test("confirmed playback progress resets prior consecutive errors", async () => {
    mock.timers.enable();
    const tracks = [
        makeTrack("failed-before-progress-1"),
        makeTrack("failed-before-progress-2"),
        makeTrack("progress-then-failure"),
        makeTrack("next-after-progress"),
    ];
    audioState.currentTrack = tracks[0];
    audioState.queue = tracks;

    renderOrchestrator();
    await flushAsync();

    for (let index = 0; index < 2; index += 1) {
        await failPlayingTrack();
        selectTrack(tracks, index + 1);
        await flushAsync();
    }

    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 0.5 });
    engine.emit("timeupdate", { timeSec: 1 });
    await emitFatalLoadError();
    mock.timers.tick(1_201);
    await flushAsync();

    assert.equal(controlCalls.next, 3);
});

test("foreground recovery directly advances an unhandled ended music track", async () => {
    const visibilityDocument = installVisibilityDocument();
    audioState.playbackType = null;
    audioState.currentTrack = null;
    audioState.queue = [];

    renderOrchestrator();
    await flushAsync();

    const endedTrack = makeTrack("background-ended");
    audioState.playbackType = "track";
    audioState.currentTrack = endedTrack;
    audioState.queue = [endedTrack, makeTrack("background-next")];
    playbackState.isPlaying = true;
    rerenderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    await flushAsync();

    visibilityDocument.dispatchVisibility("hidden");
    engine.trackEnded = true;
    engine.playing = false;
    visibilityDocument.dispatchVisibility("visible");
    await flushAsync();

    assert.equal(controlCalls.next, 1);
    assert.equal(engine.notifyTrackEndedCalls, 0);
});

test("newly loaded source can end immediately after an advance", async () => {
    const tracks = [
        makeTrack("immediate-end-1"),
        makeTrack("immediate-end-2"),
        makeTrack("immediate-end-3"),
    ];
    audioState.currentTrack = tracks[0];
    audioState.queue = tracks;

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.emit("end");
    assert.equal(controlCalls.next, 1);

    audioState.currentTrack = tracks[1];
    audioState.currentIndex = 1;
    rerenderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.emit("end");

    assert.equal(controlCalls.next, 2);
});

test("keeps engine end listeners attached across playback state churn", async () => {
    const tracks = [makeTrack("stable-1"), makeTrack("stable-2")];
    audioState.currentTrack = tracks[0];
    audioState.queue = tracks;
    audioState.repeatMode = "one";

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    const stableEvents = ["timeupdate", "end", "playerror", "play", "pause"];
    const beforeChurn = stableEvents.map((event) => ({
        event,
        on: engine.onCalls.filter((call) => call.event === event).length,
        off: engine.offCalls.filter((call) => call.event === event).length,
    }));

    playbackState.isPlaying = true;
    audioState.repeatMode = "off";
    rerenderOrchestrator();
    engine.emit("end");

    assert.equal(controlCalls.next, 1);
    assert.deepEqual(
        stableEvents.map((event) => ({
            event,
            on: engine.onCalls.filter((call) => call.event === event).length,
            off: engine.offCalls.filter((call) => call.event === event).length,
        })),
        beforeChurn,
    );
});

test("track-end watchdog advances after a lost end event and emits server telemetry", async () => {
    mock.timers.enable();
    enableWindowMetrics();
    playbackState.isPlaying = true;
    const track = makeTrack("watchdog-ended");
    audioState.currentTrack = track;
    audioState.queue = [track, makeTrack("watchdog-next")];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    engine.duration = 210;
    engine.currentTime = 209.8;
    engine.actualCurrentTime = 209.8;
    engine.emit("timeupdate", { timeSec: 209.8 });

    engine.playing = false;
    engine.trackEnded = true;
    mock.timers.tick(1_999);
    assert.equal(controlCalls.next, 0);
    mock.timers.tick(1);
    await flushAsync();

    assert.equal(controlCalls.next, 1);
    const signals = getServerSignalEvents("player.track_end_advanced");
    assert.equal(signals.length, 1);
    assert.deepEqual(signals[0]?.fields, {
        engineMode: "howler",
        activeEngine: "howler",
        trackId: "watchdog-ended",
        viaWatchdog: true,
    });
});

test("normal end handling cancels the watchdog and advances only once", async () => {
    mock.timers.enable();
    playbackState.isPlaying = true;
    const track = makeTrack("handled-before-watchdog");
    audioState.currentTrack = track;
    audioState.queue = [track, makeTrack("handled-next")];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    engine.duration = 210;
    engine.currentTime = 209.8;
    engine.emit("timeupdate", { timeSec: 209.8 });
    engine.emit("end");

    engine.playing = false;
    engine.trackEnded = true;
    mock.timers.tick(2_000);
    await flushAsync();

    assert.equal(controlCalls.next, 1);
});

test("pause clears an armed track-end watchdog", async () => {
    mock.timers.enable();
    playbackState.isPlaying = true;
    const track = makeTrack("paused-near-end");
    audioState.currentTrack = track;
    audioState.queue = [track, makeTrack("paused-next")];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    engine.duration = 210;
    engine.currentTime = 209.8;
    engine.emit("timeupdate", { timeSec: 209.8 });
    engine.emit("pause");

    engine.playing = false;
    engine.trackEnded = true;
    mock.timers.tick(2_000);
    await flushAsync();

    assert.equal(controlCalls.next, 0);
});

test("reports rejected and normally advanced track ends to the server", async () => {
    enableWindowMetrics();
    const track = makeTrack("telemetry-end");
    audioState.currentTrack = track;
    audioState.queue = [track, makeTrack("telemetry-next")];

    renderOrchestrator();
    engine.emit("end");
    await flushAsync();

    const rejected = getServerSignalEvents("player.track_end_rejected");
    assert.equal(rejected.length, 1);
    assert.deepEqual(rejected[0]?.fields, {
        engineMode: "howler",
        activeEngine: "howler",
        reason: "engine_source_loading",
        currentTrackId: "telemetry-end",
        activeEngineTrackId: null,
        activeLoadId: -1,
    });

    engine.emit("load", { durationSec: 210 });
    engine.emit("end");
    await flushAsync();

    const advanced = getServerSignalEvents("player.track_end_advanced");
    assert.equal(advanced.length, 1);
    assert.deepEqual(advanced[0]?.fields, {
        engineMode: "howler",
        activeEngine: "howler",
        trackId: "telemetry-end",
        viaWatchdog: false,
    });

    engine.emit("end");
    await flushAsync();

    const duplicateRejected = getServerSignalEvents(
        "player.track_end_rejected",
    );
    assert.equal(duplicateRejected.length, 2);
    assert.deepEqual(duplicateRejected[1]?.fields, {
        engineMode: "howler",
        activeEngine: "howler",
        reason: "duplicate_end",
        currentTrackId: "telemetry-end",
        activeEngineTrackId: "telemetry-end",
        activeLoadId: 1,
    });
});

test("startup playback watchdog does not reload for a listen-together follower", async () => {
    mock.timers.enable();
    playbackState.isPlaying = true;
    listenTogetherSnapshot = {
        groupId: "lt-startup-follower",
        isHost: false,
    };
    const track = makeTrack("lt-startup-track");
    audioState.currentTrack = track;
    audioState.queue = [track];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    mock.timers.tick(1_500);
    await flushAsync();

    assert.equal(engine.reloadCalls, 0);
});

test("natural queue advance preserves autoplay intent across load-before-play ordering", async () => {
    enableWindowMetrics();
    mirrorMachineIntentToPlaybackState = true;
    playbackState.isPlaying = true;
    const firstTrack = makeTrack("advance-intent-1");
    const nextTrack = makeTrack("advance-intent-2");
    audioState.currentTrack = firstTrack;
    audioState.queue = [firstTrack, nextTrack];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.emit("play");
    await flushAsync();
    assert.equal(playbackMachine.state, "PLAYING");

    engine.emit("end");
    assert.equal(controlCalls.next, 1);

    audioState.currentTrack = nextTrack;
    audioState.currentIndex = 1;
    rerenderOrchestrator();
    await flushAsync();

    const pauseCallsBeforeLoad = engine.pauseCalls;
    engine.emit("load", { durationSec: 210 });
    await flushAsync();
    rerenderOrchestrator();
    await flushAsync();

    assert.equal(engine.pauseCalls, pauseCallsBeforeLoad);
    assert.equal(playbackState.isPlaying, true);
    engine.emit("play");
    await flushAsync();
    assert.equal(playbackMachine.state, "PLAYING");
    const advanceDecision = getServerSignalEvents(
        "player.load_autoplay_decision",
    ).find(
        (event) =>
            (event.fields as Record<string, unknown> | undefined)?.loadId === 2,
    );
    const advanceDecisionFields = advanceDecision?.fields as
        Record<string, unknown> | undefined;
    assert.equal(advanceDecisionFields?.hasAdvancePlayIntent, true);
    assert.equal(advanceDecisionFields?.shouldAutoPlayOnLoad, true);
});

test("manual paused load lands ready without autoplay", async () => {
    mirrorMachineIntentToPlaybackState = true;
    playbackState.isPlaying = false;
    audioState.currentTrack = makeTrack("manual-paused-load");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    assert.equal(engine.loadCalls[0]?.args[1], false);

    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    assert.equal(playbackMachine.state, "READY");
    assert.equal(playbackState.isPlaying, false);
    assert.equal(engine.playCalls, 0);
});

test("deferred autoplay seeks then reasserts play intent", async () => {
    enableWindowMetrics();
    mirrorMachineIntentToPlaybackState = true;
    playbackState.isPlaying = true;
    audioState.playbackType = "audiobook";
    audioState.currentTrack = null;
    audioState.currentAudiobook = {
        id: "deferred-audiobook",
        duration: 900,
        progress: { currentTime: 37 },
    };
    audioState.queue = [];

    renderOrchestrator();
    await flushAsync();
    assert.equal(engine.loadCalls[0]?.args[1], false);

    engine.emit("load", { durationSec: 900 });
    await flushAsync();
    rerenderOrchestrator();
    await flushAsync();

    assert.ok(engine.seekCalls.includes(37));
    assert.ok(engine.playCalls >= 1);
    assert.ok(playbackCalls.setIsPlaying.includes(true));
    assert.equal(playbackState.isPlaying, true);
    assert.equal(engine.pauseCalls, 0);
    engine.emit("play");
    await flushAsync();
    assert.equal(playbackMachine.state, "PLAYING");
    const [decision] = getServerSignalEvents("player.load_autoplay_decision");
    const decisionFields = decision?.fields as
        Record<string, unknown> | undefined;
    assert.equal(decisionFields?.deferAutoplay, true);
    assert.equal(decisionFields?.shouldAutoPlayOnLoad, true);
    assert.equal(decisionFields?.startTime, 37);
});

async function openUsedPlayer(): Promise<Track[]> {
    const tracks = [makeTrack("first"), makeTrack("second")];
    audioState.queue = tracks;
    audioState.currentTrack = tracks[0];
    playbackState.isPlaying = true;
    renderOrchestrator();
    await flushAsync();
    return tracks;
}

/** Select a queue entry the way the controls do. */
function playEntry(queue: Track[], index: number) {
    audioState.queue = queue;
    audioState.playOccurrence += 1;
    selectTrack(queue, index);
}

/** Continue a queue entry at a saved position. */
function continueEntry(queue: Track[], index: number, seconds: number) {
    const playOccurrence = audioState.playOccurrence + 1;
    setPendingTrackStart({ trackId: queue[index].id, playOccurrence }, seconds);
    playEntry(queue, index);
}

async function finishLoad() {
    engine.emit("load", { durationSec: 210 });
    await flushAsync();
}

test("a used player loads a continued track at its saved position", async () => {
    const tracks = await openUsedPlayer();
    await finishLoad();
    continueEntry(tracks, 1, 87);
    await flushAsync();
    assert.equal(engine.loadCalls.at(-1)?.args[1], false);
    await finishLoad();
    assert.deepEqual(engine.seekCalls, [87]);
    assert.ok(engine.playCalls >= 1);
});

test("editing the queue while a continued track loads keeps its position", async () => {
    const tracks = await openUsedPlayer();
    await finishLoad();
    continueEntry(tracks, 1, 87);
    await flushAsync();
    audioState.queue = [makeTrack("earlier"), ...tracks, makeTrack("later")];
    audioState.currentIndex = 2;
    rerenderOrchestrator();
    await finishLoad();
    assert.deepEqual(engine.seekCalls, [87]);
});

for (const [name, next] of [
    ["another occurrence", 2],
    ["the same row", 0],
] as const)
    for (const loading of ["the continued load", "an earlier load"] as const)
        test(`selecting ${name} during ${loading} starts at zero`, async () => {
            await openUsedPlayer();
            const isEarlier = loading === "an earlier load";
            const repeated = makeTrack(isEarlier ? "first" : "repeated");
            if (!isEarlier) await finishLoad();
            const queue = [repeated, makeTrack("other"), repeated];
            continueEntry(queue, 0, 87);
            await flushAsync();
            // The same object keeps React from running the load effect again.
            playEntry(queue, next);
            await finishLoad();
            assert.deepEqual(engine.seekCalls, [0]);
            assert.equal(playbackCalls.setCurrentTime.at(-1), 0);
        });

test("continuing a track that is still loading replaces its start position", async () => {
    const tracks = await openUsedPlayer();
    continueEntry([{ ...tracks[0] }], 0, 87);
    await finishLoad();
    assert.equal(engine.loadCalls.length, 1);
    assert.deepEqual(engine.seekCalls, [87]);
});

test("a loaded track leaves no continued position for its next load", async () => {
    const tracks = await openUsedPlayer();
    await finishLoad();
    continueEntry([{ ...tracks[0] }], 0, 87);
    const { playOccurrence } = audioState;
    assert.equal(
        readPendingTrackStart({ trackId: "first", playOccurrence }),
        null,
    );
});

test("a player that goes away leaves no continued position for the next account", async () => {
    const tracks = await openUsedPlayer();
    await finishLoad();
    continueEntry(tracks, 1, 87);
    await flushAsync();
    const { playOccurrence } = audioState;
    hookRuntime.unmount();
    assert.equal(
        readPendingTrackStart({ trackId: tracks[1].id, playOccurrence }),
        null,
    );
});

test("user pause during autoplay loading clears the load play intent", async () => {
    mirrorMachineIntentToPlaybackState = true;
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("pause-during-load");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    assert.equal(engine.loadCalls[0]?.args[1], true);

    const pauses = engine.pauseCalls;
    playbackState.isPlaying = false;
    rerenderOrchestrator();
    await flushAsync();
    assert.equal(engine.pauseCalls, pauses + 1);
    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    assert.equal(playbackMachine.state, "READY");
    assert.equal(playbackState.isPlaying, false);
    assert.equal(engine.playCalls, 0);
});

async function setPlayingDuringLoad(value: boolean) {
    playbackState.isPlaying = value;
    rerenderOrchestrator();
    await flushAsync();
}

test("play while paused and loading waits for the selected recording", async () => {
    mirrorMachineIntentToPlaybackState = true;
    playbackState.isPlaying = false;
    audioState.currentTrack = makeTrack("manual-play-loading");
    audioState.queue = [audioState.currentTrack];
    renderOrchestrator();
    await flushAsync();
    await setPlayingDuringLoad(true);
    assert.equal(engine.playCalls, 0);
    engine.emit("load", { durationSec: 210 });
    await flushAsync();
    assert.equal(engine.loadCalls.length, 1);
    assert.equal(engine.playCalls, 1);
    assert.equal(playbackState.isPlaying, true);
});

test("pause and resume while loading seek before starting the same book", async (t) => {
    playbackState.isPlaying = true;
    audioState.playbackType = "audiobook";
    audioState.currentTrack = null;
    audioState.currentAudiobook = {
        id: "resume-loading-book",
        duration: 900,
        progress: { currentTime: 37 },
    };
    renderOrchestrator();
    await flushAsync();
    await setPlayingDuringLoad(false);
    await setPlayingDuringLoad(true);
    assert.equal(engine.playCalls, 0);
    assert.equal(engine.loadCalls.length, 1);
    const positions: number[] = [];
    t.mock.method(engine, "play", () => {
        positions.push(engine.currentTime);
    });
    engine.emit("load", { durationSec: 900 });
    await flushAsync();
    assert.deepEqual(positions, [37]);
});

test("a pause during the next episode cancels that load with unchanged transport props", async () => {
    playbackState.isPlaying = true;
    audioState.playbackType = "podcast";
    audioState.currentTrack = null;
    audioState.currentPodcast = { id: "show:first", duration: 900 };
    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 900 });
    engine.emit("play");
    await flushAsync();

    audioState.currentPodcast = { id: "show:second", duration: 900 };
    rerenderOrchestrator();
    await flushAsync();
    assert.equal(engine.loadCalls[1]?.args[1], true);
    const pauses = engine.pauseCalls;
    const starts = engine.playCalls;
    await setPlayingDuringLoad(false);
    assert.equal(engine.pauseCalls, pauses + 1);
    engine.emit("load", { durationSec: 900 });
    await flushAsync();
    assert.equal(engine.playCalls, starts);
});

test("a paused load stays paused through a timeout retry", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("retry-loading");
    audioState.queue = [audioState.currentTrack];
    renderOrchestrator();
    await flushAsync();
    await setPlayingDuringLoad(false);
    t.mock.timers.tick(20_000);
    await flushAsync();
    t.mock.timers.tick(350);
    await flushAsync();
    assert.deepEqual(
        engine.loadCalls.map((call) => call.args[1]),
        [true, false],
    );
    engine.emit("load", { durationSec: 210 });
    await flushAsync();
    assert.equal(engine.playCalls, 0);
});

test("a pause during episode lookup overrides the previous track's end event", async () => {
    playbackState.isPlaying = true;
    const episode = buildEpisodeQueueItem({
        podcastId: "show",
        episodeId: "ep",
        title: "Episode",
        podcastTitle: "Podcast",
        coverUrl: null,
        duration: 900,
    });
    audioState.queue[1] = episode;
    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.emit("play");
    await flushAsync();
    engine.emit("end");
    assert.equal(controlCalls.next, 1);
    audioState.currentIndex = 1;
    await setPlayingDuringLoad(false);
    const starts = engine.playCalls;
    audioState.playbackType = "podcast";
    audioState.currentTrack = null;
    audioState.currentPodcast = { ...episode, progress: { currentTime: 80 } };
    rerenderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 900 });
    await flushAsync();
    assert.equal(engine.seekCalls.at(-1), 80);
    assert.equal(engine.playCalls, starts);
    assert.equal(playbackState.isPlaying, false);
});

test("a fresh queue advance survives a paused UI until the next track loads", async () => {
    playbackState.isPlaying = true;
    const first = makeTrack("first-ended");
    const next = makeTrack("next-loading");
    audioState.currentTrack = first;
    audioState.queue = [first, next];
    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.emit("play");
    await flushAsync();
    engine.emit("end");
    audioState.currentTrack = next;
    audioState.currentIndex = 1;
    await setPlayingDuringLoad(false);
    const starts = engine.playCalls;
    assert.equal(engine.loadCalls[1]?.args[1], true);
    engine.emit("load", { durationSec: 210 });
    await flushAsync();
    assert.equal(engine.playCalls, starts + 1);
});

test("listen-together follower load never autoplays from local intent", async () => {
    mirrorMachineIntentToPlaybackState = true;
    playbackState.isPlaying = true;
    listenTogetherSnapshot = {
        groupId: "lt-load-follower",
        isHost: false,
    };
    audioState.currentTrack = makeTrack("lt-follower-load");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    assert.equal(engine.loadCalls[0]?.args[1], false);
    await setPlayingDuringLoad(false);
    await setPlayingDuringLoad(true);

    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    assert.equal(playbackMachine.state, "READY");
    assert.equal(playbackState.isPlaying, false);
    assert.equal(engine.playCalls, 0);
});

test("reports one server-visible autoplay decision per load", async () => {
    enableWindowMetrics();
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("autoplay-decision");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();

    const decisions = getServerSignalEvents("player.load_autoplay_decision");
    assert.equal(decisions.length, 1);
    assert.deepEqual(decisions[0]?.fields, {
        engineMode: "howler",
        activeEngine: "howler",
        loadId: 1,
        shouldAutoPlayOnLoad: true,
        deferAutoplay: false,
        hasAdvancePlayIntent: false,
        wasPlayingBeforeLoad: true,
        startTime: 0,
    });
});

test("reports an autoplay intent conflict before sync-pausing a playing engine", async () => {
    enableWindowMetrics();
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("autoplay-conflict");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.emit("play");
    await flushAsync();

    playbackState.isPlaying = false;
    rerenderOrchestrator();
    await flushAsync();

    const conflicts = getServerSignalEvents("player.autoplay_intent_conflict");
    assert.equal(conflicts.length, 1);
    assert.deepEqual(conflicts[0]?.fields, {
        engineMode: "howler",
        activeEngine: "howler",
        loadId: 1,
    });
    assert.equal(engine.pauseCalls, 1);
});

test("keeps the chosen music route when sign-in resolves during a track", async () => {
    const first = makeTrack("first", {
        streamSource: "youtube",
        youtubeVideoId: "video-12345",
    });
    const next = makeTrack("next", {
        streamSource: "youtube",
        youtubeVideoId: "video-23456",
    });
    audioState.queue = [first, next];
    audioState.currentTrack = first;
    playbackState.isPlaying = true;
    renderOrchestrator();
    await flushAsync();
    assert.equal(
        engine.loadCalls[0]?.args[0],
        "https://stream.test/public/video-12345",
    );
    assert.equal(
        engine.preloadCalls[0]?.url,
        "https://stream.test/public/video-23456",
    );
    engine.emit("load", { durationSec: 210 });
    ytLinked = true;
    audioState.currentTrack = { ...first, title: "Refreshed" };
    rerenderOrchestrator();
    await flushAsync();
    assert.equal(engine.loadCalls.length, 1);
    assert.deepEqual(playbackCalls.setStreamProfile.at(-1), {
        mode: "direct",
        trackId: first.id,
        sourceType: "ytmusic",
        codec: "AAC",
        bitrateKbps: null,
        youtube: { videoId: "video-12345", usePublic: true },
    });
    engine.emit("end");
    assert.equal(
        engine.preloadCalls.at(-1)?.url,
        "https://stream.test/linked/video-23456",
    );
    selectTrack([first, next], 1);
    await flushAsync();
    assert.equal(
        engine.loadCalls.at(-1)?.args[0],
        "https://stream.test/linked/video-23456",
    );
    assert.deepEqual(playbackCalls.setStreamProfile.at(-1), {
        mode: "direct",
        trackId: next.id,
        sourceType: "ytmusic",
        codec: "AAC",
        bitrateKbps: null,
        youtube: { videoId: "video-23456", usePublic: false },
    });
});

test("preloads the sequential track when shuffle omits the current index", async () => {
    playbackState.isPlaying = true;
    const current = makeTrack("current");
    audioState.queue = [makeTrack("first"), current, makeTrack("next")];
    audioState.currentTrack = current;
    audioState.currentIndex = 1;
    audioState.isShuffle = true;
    audioState.shuffleIndices = [0, 2];
    renderOrchestrator();
    await flushAsync();
    assert.equal(
        engine.preloadCalls[0]?.url,
        "https://stream.test/direct/next",
    );
});

test("skips music preload when the next item is a podcast episode", async () => {
    playbackState.isPlaying = true;
    audioState.queue[1] = buildEpisodeQueueItem({
        podcastId: "podcast",
        episodeId: "episode",
        title: "Episode",
        podcastTitle: "Podcast",
        coverUrl: null,
        duration: 300,
    });
    renderOrchestrator();
    await flushAsync();
    assert.equal(engine.preloadCalls.length, 0);
});

test("lets the engine detect the format of preloaded peer audio", async () => {
    playbackState.isPlaying = true;
    audioState.queue[1] = makeTrack("other", {
        streamSource: "peer",
        filePath: "origin.flac",
    });
    renderOrchestrator();
    await flushAsync();
    assert.equal(
        engine.preloadCalls[0]?.url,
        "https://stream.test/direct/other",
    );
    assert.equal(engine.preloadCalls[0]?.format, undefined);
    assert.deepEqual(playbackCalls.setStreamProfile.at(-1), {
        mode: "direct",
        trackId: "track-1",
        sourceType: "local",
        codec: "MP3",
        bitrateKbps: null,
    });
});

test("loads direct track, applies output state, and syncs play/pause transitions", async () => {
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("direct-track", {
        filePath: "direct-track.flac",
    });
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();

    assert.equal(engine.loadCalls.length, 1);
    const [source, autoplay, format] = engine.loadCalls[0].args;
    assert.equal(source, "https://stream.test/direct/direct-track");
    assert.equal(autoplay, true);
    assert.equal(format, "flac");
    assert.ok(playbackCalls.setDuration.includes(210));
    assert.ok(
        playbackCalls.setStreamProfile.some((profile) =>
            Boolean(
                profile &&
                typeof profile === "object" &&
                "mode" in profile &&
                (profile as { mode: string }).mode === "direct",
            ),
        ),
    );

    engine.emit("load", { durationSec: 210 });
    await flushAsync();
    assert.ok(engine.playCalls >= 1);
    assert.ok(engine.setVolumeCalls.length > 0);
    assert.ok(engine.setMutedCalls.length > 0);

    playbackState.isPlaying = false;
    rerenderOrchestrator();
    await flushAsync();
    assert.ok(engine.pauseCalls >= 1);

    playbackState.isPlaying = true;
    rerenderOrchestrator();
    await flushAsync();
    assert.ok(engine.playCalls >= 2);
});

test("native engine startup reaches the client-signal pipeline with neutral telemetry naming", async () => {
    enableWindowMetrics();
    runtimeEngineMode = "native";
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("native-startup");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    const startupSignals = getServerSignalEvents("player.engine_startup");
    assert.equal(startupSignals.length, 1);
    const startupFields = startupSignals[0]?.fields as
        Record<string, unknown> | undefined;
    assert.ok(startupFields);
    const durationMs = startupFields.durationMs;
    assert.equal(typeof durationMs, "number");
    assert.ok(typeof durationMs === "number" && Number.isFinite(durationMs));
    assert.deepEqual(startupSignals[0]?.fields, {
        engineMode: "native",
        activeEngine: "native",
        durationMs,
        trackId: "native-startup",
        sourceType: "local",
        playbackType: "track",
    });
    assert.equal(getServerSignalEvents("player.howler_startup").length, 0);
});

test("clearing a pending audiobook detaches its resume listener", async () => {
    audioState.playbackType = "audiobook";
    audioState.currentTrack = null;
    audioState.currentAudiobook = {
        id: "pending",
        duration: 100,
        progress: { currentTime: 37 },
    };
    renderOrchestrator();
    await flushAsync();
    assert.equal(engine.loadCalls.length, 1);
    audioState.playbackType = null;
    audioState.currentAudiobook = null;
    rerenderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 100 });
    assert.equal(engine.seekCalls.includes(37), false);
    assert.equal(playbackCalls.setStreamProfile.at(-1), null);
});

test("unmount during retry delay cannot reopen the stream", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    renderOrchestrator();
    await flushAsync();
    t.mock.timers.tick(20_000);
    assert.equal(engine.loadCalls.length, 1);
    hookRuntime.unmount();
    t.mock.timers.tick(350);
    assert.equal(engine.loadCalls.length, 1);
});

test("opt-in podcast diagnostics omit the stream URL", async () => {
    enableWindowMetrics();
    migratingStorageItems.set("podcast_debug", "1");
    audioState.playbackType = "podcast";
    audioState.currentTrack = null;
    audioState.currentPodcast = { id: "show:episode", duration: 100 };
    renderOrchestrator();
    await flushAsync();
    const log = loggerCalls.info.find(
        ([message]) => message === "[PodcastDebug] audioEngine.load()",
    );
    assert.deepEqual(log, [
        "[PodcastDebug] audioEngine.load()",
        { format: "mp3", startTime: 0, loadId: 1, attempt: 1 },
    ]);
    assert.equal(
        JSON.stringify(loggerCalls.info).includes("show:episode"),
        false,
    );
});

test("preempts in-flight load when track switches before initial load settles", async () => {
    playbackState.isPlaying = false;
    audioState.currentTrack = makeTrack("track-a");
    audioState.queue = [audioState.currentTrack, makeTrack("track-b")];

    renderOrchestrator();
    await flushAsync();
    assert.equal(engine.loadCalls.length, 1);

    audioState.currentTrack = makeTrack("track-b");
    audioState.queue = [audioState.currentTrack];
    rerenderOrchestrator();
    await flushAsync();

    assert.equal(engine.loadCalls.length, 2);
    const [secondSource] = engine.loadCalls[1].args;
    assert.equal(secondSource, "https://stream.test/direct/track-b");
    assert.ok(engine.stopCalls >= 1);
    assert.ok(engine.offCalls.some((call) => call.event === "load"));
    assert.ok(engine.offCalls.some((call) => call.event === "loaderror"));
    assert.ok(
        preemptChecks.some(
            (check) =>
                check.currentMediaId === "track-b" &&
                check.previousMediaId === "track-a" &&
                check.isLoading === true,
        ),
    );
});

async function loadedPodcast() {
    mock.timers.enable();
    audioState.playbackType = "podcast";
    audioState.currentTrack = null;
    audioState.currentPodcast = { id: "show:ep1", duration: 1800 };
    audioState.queue = [];
    playbackState.isPlaying = true;
    seekToleranceOverride = false;
    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 1800 });
    engine.playing = true;
    await flushAsync();
}

/** Pause at 600 seconds, let another device change the server, then come back. */
async function returnToPausedPodcast(elsewhere: typeof serverEpisode) {
    const visibility = installVisibilityDocument();
    await loadedPodcast();
    engine.currentTime = 600;
    playbackState.isPlaying = false;
    engine.playing = false;
    rerenderOrchestrator();
    await flushAsync();
    assert.deepEqual(savedPositions(), [[600, false]]);
    const comeBack = async () => {
        visibility.dispatchVisibility("hidden");
        visibility.dispatchVisibility("visible");
        await flushAsync();
        await flushAsync();
    };
    serverEpisode = elsewhere;
    await comeBack();
    return comeBack;
}

const savedPositions = () =>
    apiCalls.updatePodcastProgress.map((call) => [
        call.positionSec,
        call.isFinished,
    ]);

test("a paused episode moves to the phone's position and stays paused", async () => {
    await returnToPausedPodcast({ currentTime: 900, isFinished: false });
    assert.deepEqual(engine.seekCalls, [900]);
    assert.equal(engine.playing, false);
    assert.deepEqual(savedPositions(), [[600, false]]);
});

for (const [name, elsewhere, moves] of [
    ["advanced", { currentTime: 900, isFinished: false }, [900]],
    ["finished", { currentTime: 1800, isFinished: true }, []],
] as const) {
    test(`seeking back to the last save counts after another device ${name}`, async () => {
        const comeBack = await returnToPausedPodcast({ ...elsewhere });
        assert.deepEqual(engine.seekCalls, moves);
        emitSeek(600);
        await flushAsync();
        assert.deepEqual(savedPositions(), [
            [600, false],
            [600, false],
        ]);
        await comeBack();
        assert.deepEqual(engine.seekCalls, [...moves, 600]);
    });
}

function leavePodcast(action: "clear" | "replace" | "unmount") {
    if (action === "unmount") return hookRuntime.unmount();
    audioState.playbackType = action === "replace" ? "track" : null;
    audioState.currentPodcast = null;
    audioState.currentTrack =
        action === "replace" ? makeTrack("replacement") : null;
    playbackState.isPlaying = false;
    rerenderOrchestrator();
}

for (const action of ["clear", "replace", "unmount"] as const) {
    for (const phase of ["debounce", "verify", "reload"] as const) {
        test(`podcast ${phase} stops on ${action} after initial playback`, async () => {
            await loadedPodcast();
            emitSeek(phase === "debounce" ? 4 : 120);
            await flushAsync();
            if (phase === "reload") mock.timers.tick(150);
            assert.equal(engine.reloadCalls, phase === "reload" ? 1 : 0);
            const before = engine.seekCalls.length;
            leavePodcast(action);
            const playCalls = engine.playCalls;
            mock.timers.tick(150);
            await flushAsync();
            engine.emit("load", { durationSec: 210 });
            assert.equal(engine.reloadCalls, phase === "reload" ? 1 : 0);
            assert.equal(engine.seekCalls.length, before);
            assert.equal(engine.playCalls, playCalls);
        });
    }
}

test("a replacement aborts the seek request and ignores its late reply", async () => {
    await loadedPodcast();
    const pending = Promise.withResolvers<typeof podcastCacheStatus>();
    cacheReply = pending.promise;
    emitSeek(150);
    const seek = apiCalls.getPodcastEpisodeCacheStatus.at(-1);
    leavePodcast("replace");
    pending.resolve(podcastCacheStatus);
    await flushAsync();
    assert.equal(engine.seekCalls.includes(150), false);
    assert.equal(seek?.signal?.aborted, true);
});

test("an older seek cannot act after a newer request", async () => {
    await loadedPodcast();
    const pending = Promise.withResolvers<typeof podcastCacheStatus>();
    cacheReply = pending.promise;
    emitSeek(120);
    const first = apiCalls.getPodcastEpisodeCacheStatus.at(-1);
    cacheReply = undefined;
    emitSeek(260);
    pending.resolve(podcastCacheStatus);
    await flushAsync();
    assert.equal(first?.signal?.aborted, true);
    assert.deepEqual(engine.seekCalls, [260]);
});

test("one cache monitor stops after the current download completes", async () => {
    podcastCacheStatus = {
        cached: false,
        downloading: true,
        downloadProgress: 45,
    };
    await loadedPodcast();
    assert.equal(playbackCalls.setCanSeek.at(-1), false);
    assert.equal(playbackCalls.setDownloadProgress.at(-1), 45);
    podcastCacheStatus = {
        cached: true,
        downloading: false,
        downloadProgress: null,
    };
    mock.timers.tick(5000);
    await flushAsync();
    mock.timers.tick(10_000);
    assert.equal(apiCalls.getPodcastEpisodeCacheStatus.length, 2);
    assert.equal(playbackCalls.setCanSeek.at(-1), true);
    assert.equal(playbackCalls.setDownloadProgress.at(-1), null);
});

test("an unavailable cache clears progress without sending raw errors to logs", async () => {
    podcastCacheStatus = {
        cached: false,
        downloading: true,
        downloadProgress: 45,
    };
    await loadedPodcast();
    cacheReply = Promise.reject(new Error("private-fixture-marker"));
    mock.timers.tick(5000);
    await flushAsync();
    assert.equal(playbackCalls.setCanSeek.at(-1), true);
    assert.equal(playbackCalls.setDownloadProgress.at(-1), null);
    assert.equal(
        loggerCalls.error
            .flat()
            .some((entry) => String(entry).includes("private-fixture-marker")),
        false,
    );
});

test("pending cache status cannot disable seeking for replacement media", async () => {
    const pending = Promise.withResolvers<typeof podcastCacheStatus>();
    cacheReply = pending.promise;
    await loadedPodcast();
    const first = apiCalls.getPodcastEpisodeCacheStatus[0];
    mock.timers.tick(10_000);
    const polls = apiCalls.getPodcastEpisodeCacheStatus.length;
    leavePodcast("replace");
    pending.resolve({ cached: false, downloading: true, downloadProgress: 37 });
    await flushAsync();
    assert.equal(playbackCalls.setCanSeek.at(-1), true);
    assert.equal(playbackCalls.setDownloadProgress.at(-1), null);
    assert.equal(first?.signal?.aborted, true);
    assert.equal(polls, 1);
});

for (const paused of [true, false]) {
    test(`a second seek during reload uses the latest position and preserves paused=${paused}`, async () => {
        await loadedPodcast();
        emitSeek(120);
        await flushAsync();
        mock.timers.tick(150);
        assert.equal(engine.reloadCalls, 1);
        engine.playing = false;
        if (paused) {
            playbackState.isPlaying = false;
            rerenderOrchestrator();
        }
        const calls = apiCalls.getPodcastEpisodeCacheStatus.length;
        const plays = engine.playCalls;
        emitSeek(300);
        emitSeek(303);
        audioState.currentPodcast = {
            id: "show:ep1",
            duration: 1800,
            progress: { currentTime: 303 },
        };
        rerenderOrchestrator();
        await flushAsync();
        mock.timers.tick(300);
        await flushAsync();
        assert.equal(engine.playCalls, plays);
        engine.emit("load", { durationSec: 1800 });
        await flushAsync();
        assert.equal(engine.playCalls - plays, paused ? 0 : 1);
        assert.deepEqual(engine.seekCalls, [120, 303]);
        assert.equal(engine.reloadCalls, 1);
        assert.equal(apiCalls.getPodcastEpisodeCacheStatus.length, calls);
    });
}

test("pausing while a podcast reloads cancels automatic playback", async () => {
    await loadedPodcast();
    emitSeek(120);
    await flushAsync();
    mock.timers.tick(150);
    assert.equal(engine.reloadCalls, 1);
    playbackState.isPlaying = false;
    rerenderOrchestrator();
    const playCalls = engine.playCalls;
    engine.emit("load", { durationSec: 1800 });
    await flushAsync();
    assert.equal(engine.playCalls, playCalls);
    assert.equal(engine.seekCalls.at(-1), 120);
});

test("a missing podcast reload expires without seeking on a later load", async () => {
    await loadedPodcast();
    emitSeek(120);
    await flushAsync();
    mock.timers.tick(150);
    assert.equal(engine.reloadCalls, 1);
    mock.timers.tick(20_000);
    engine.emit("load", { durationSec: 1800 });
    await flushAsync();
    assert.deepEqual(engine.seekCalls, [120]);
});

test("checking a failed cache reply retains direct seeking without logging provider data", async () => {
    await loadedPodcast();
    cacheReply = Promise.reject(new Error("private-fixture-marker"));
    emitSeek(30);
    await flushAsync();
    assert.deepEqual(engine.seekCalls, [30]);
    assert.equal(
        loggerCalls.warn
            .flat()
            .some((entry) => String(entry).includes("private-fixture-marker")),
        false,
    );
});

test("podcast cached seek falls back to reload when direct seek misses target", async () => {
    mock.timers.enable();

    audioState.playbackType = "podcast";
    audioState.currentTrack = null;
    audioState.currentPodcast = {
        id: "pod-1:ep-1",
        title: "Episode 1",
        duration: 1800,
        progress: { currentTime: 30 },
    };
    audioState.queue = [];
    playbackState.isPlaying = false;
    podcastCacheStatus = {
        cached: true,
        downloading: false,
        downloadProgress: null,
    };
    seekToleranceOverride = false;
    engine.playing = true;
    engine.currentTime = 0;
    engine.actualCurrentTime = 0;

    renderOrchestrator();
    await flushAsync(10);

    emitSeek(120);
    await flushAsync(10);
    assert.ok(engine.seekCalls.includes(120));

    mock.timers.tick(150);
    await flushAsync(8);
    assert.equal(engine.reloadCalls, 1);

    engine.emit("load", { durationSec: 1800 });
    await flushAsync(8);
    assert.ok(engine.seekCalls.filter((value) => value === 120).length >= 2);
    assert.ok(engine.playCalls >= 1);
    assert.ok(playbackCalls.setIsPlaying.includes(true));
});

test("unmount cleanup stops engine and detaches listeners", async () => {
    playbackState.isPlaying = false;
    audioState.currentTrack = makeTrack("cleanup-track");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();

    const onListenerCount = engine.onCalls.length;
    assert.ok(onListenerCount > 0);

    hookRuntime.unmount();

    assert.ok(engine.stopCalls >= 1);
    assert.ok(engine.offCalls.length > 0);
});

test("keeps track time snapshot id null when track playback has no active track", async () => {
    audioState.playbackType = "track";
    audioState.currentTrack = null;
    audioState.queue = [];
    playbackState.currentTime = 37;

    renderOrchestrator();
    await flushAsync(8);

    assert.equal(engine.loadCalls.length, 0);
    assert.ok(playbackCalls.setDuration.includes(0));
});

test("podcast progress save falls back to podcast duration when engine duration is zero", async () => {
    audioState.playbackType = "podcast";
    audioState.currentTrack = null;
    audioState.currentPodcast = {
        id: "podcast-9:episode-2",
        duration: 1800,
        progress: { currentTime: 15 },
    };
    audioState.queue = [];
    playbackState.isPlaying = false;
    playbackState.isBuffering = false;
    engine.currentTime = 42;
    engine.actualCurrentTime = 42;
    engine.duration = 0;

    renderOrchestrator();
    await flushAsync(12);

    assert.ok(apiCalls.updatePodcastProgress.length >= 1);
    const saveCall = apiCalls.updatePodcastProgress[0];
    assert.equal(saveCall.podcastId, "podcast-9");
    assert.equal(saveCall.episodeId, "episode-2");
    assert.equal(saveCall.positionSec, 42);
    assert.equal(saveCall.durationSec, 1800);
    assert.equal(saveCall.isFinished, false);
});

test("preempting an in-flight load clears seek-reload load listener", async () => {
    mock.timers.enable();

    audioState.playbackType = "podcast";
    audioState.currentTrack = null;
    audioState.currentPodcast = {
        id: "pod-preempt:ep-1",
        title: "Preempt Episode",
        duration: 1500,
        progress: { currentTime: 0 },
    };
    audioState.queue = [];
    playbackState.isPlaying = false;
    podcastCacheStatus = {
        cached: true,
        downloading: false,
        downloadProgress: null,
    };
    seekToleranceOverride = false;
    engine.playing = true;
    engine.currentTime = 0;
    engine.actualCurrentTime = 0;

    renderOrchestrator();
    await flushAsync(10);
    emitSeek(120);
    await flushAsync(10);
    mock.timers.tick(150);
    await flushAsync(8);
    assert.equal(engine.reloadCalls, 1);

    const loadOffBefore = engine.offCalls.filter(
        (call) => call.event === "load",
    ).length;

    audioState.playbackType = "track";
    audioState.currentPodcast = null;
    audioState.currentTrack = makeTrack("post-seek-track");
    audioState.queue = [audioState.currentTrack];
    rerenderOrchestrator();
    await flushAsync(12);

    const loadOffAfter = engine.offCalls.filter(
        (call) => call.event === "load",
    ).length;
    assert.ok(loadOffAfter - loadOffBefore >= 2);
});

test("startup watchdog reloads when the engine plays without any progress", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("frozen-startup-track");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    // Engine claims to play, but no timeupdate ever arrives: frozen time.
    engine.playing = true;
    assert.equal(engine.reloadCalls, 0);

    t.mock.timers.tick(1_400);
    await flushAsync();
    t.mock.timers.tick(900);
    await flushAsync();
    t.mock.timers.tick(900);
    await flushAsync();

    assert.equal(engine.reloadCalls, 1);
});

test("startup watchdog leaves healthy playback with real progress alone", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("healthy-startup-track");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    engine.playing = true;
    engine.currentTime = 0.6;
    engine.actualCurrentTime = 0.6;
    engine.emit("timeupdate", { timeSec: 0.6 });
    await flushAsync();
    engine.emit("timeupdate", { timeSec: 1.4 });
    await flushAsync();

    t.mock.timers.tick(1_400);
    await flushAsync();
    t.mock.timers.tick(900);
    await flushAsync();
    t.mock.timers.tick(900);
    await flushAsync();

    assert.equal(engine.reloadCalls, 0);
});

test("early unexpected stop is suppressed and routed to startup recovery", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("early-stop-track");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    // No startup progress yet; the engine stops claiming playback.
    engine.playing = false;
    assert.equal(heartbeatInstances.length, 1);
    heartbeatInstances[0].triggerUnexpectedStop();
    await flushAsync();

    // Suppressed: play intent is preserved instead of being cleared.
    assert.equal(playbackCalls.setIsPlaying.includes(false), false);

    // The scheduled startup recovery reloads the frozen load.
    t.mock.timers.tick(1_400);
    await flushAsync();
    t.mock.timers.tick(900);
    await flushAsync();
    t.mock.timers.tick(900);
    await flushAsync();
    assert.equal(engine.reloadCalls, 1);
});

test("load timeout retries once and then fails playback", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("timeout-track");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    assert.equal(engine.loadCalls.length, 1);

    // First timeout: bounded retry re-issues the load.
    t.mock.timers.tick(20_000);
    await flushAsync();
    t.mock.timers.tick(350);
    await flushAsync();
    assert.equal(engine.loadCalls.length, 2);

    // Second timeout: retry budget exhausted → explicit error state.
    t.mock.timers.tick(20_000);
    await flushAsync();
    assert.equal(playbackMachine.state, "ERROR");
    assert.ok(playbackCalls.setIsPlaying.includes(false));
    assert.ok(playbackCalls.setIsBuffering.includes(false));
});

test("transient playback errors reload the current track and resume", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("transient-error-track");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    engine.emit("playerror", {
        error: new Error("network connection reset"),
    });
    await flushAsync();

    // Transient recovery holds the loading state rather than failing.
    assert.equal(playbackMachine.state, "LOADING");
    t.mock.timers.tick(450);
    await flushAsync();
    assert.equal(engine.reloadCalls, 1);

    // The reloaded source resumes playback via the correlated load handler.
    const playCallsBeforeResume = engine.playCalls;
    engine.playing = false;
    engine.emit("load", { durationSec: 210 });
    await flushAsync();
    assert.ok(engine.playCalls > playCallsBeforeResume);
});

test("heartbeat stall buffers and buffer timeout runs transient recovery", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("stall-track");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await flushAsync();
    engine.playing = true;
    engine.emit("timeupdate", { timeSec: 0.9 });
    await flushAsync();

    assert.equal(heartbeatInstances.length, 1);
    heartbeatInstances[0].triggerStall();
    await flushAsync();
    assert.equal(playbackMachine.state, "BUFFERING");
    assert.ok(playbackCalls.setIsBuffering.includes(true));

    // A buffer timeout is a hard connection failure, not a transient
    // stream error: playback fails explicitly instead of retrying.
    heartbeatInstances[0].triggerBufferTimeout();
    await flushAsync();
    assert.equal(engine.reloadCalls, 0);
    assert.equal(playbackMachine.state, "ERROR");
    assert.ok(playbackCalls.setIsPlaying.includes(false));
    assert.ok(playbackCalls.setIsBuffering.includes(false));
});

test("startup guard suppresses a second unexpected stop after progress begins", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("guarded-stop-track");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    // First stop with no progress arms the startup guard window.
    engine.playing = false;
    assert.equal(heartbeatInstances.length, 1);
    heartbeatInstances[0].triggerUnexpectedStop();
    await flushAsync();

    // Playback then makes real progress inside the guard window.
    engine.playing = true;
    engine.currentTime = 0.6;
    engine.actualCurrentTime = 0.6;
    engine.emit("timeupdate", { timeSec: 0.6 });
    await flushAsync();
    engine.emit("timeupdate", { timeSec: 1.4 });
    await flushAsync();

    // A second stop inside the 20s guard is suppressed: play intent
    // survives and the machine is not forced to READY.
    const machineStateBefore = playbackMachine.state;
    engine.playing = false;
    heartbeatInstances[0].triggerUnexpectedStop();
    await flushAsync();

    assert.equal(playbackCalls.setIsPlaying.includes(false), false);
    assert.equal(playbackMachine.state, machineStateBefore);
});

test("transient recovery anchors resume to zero before startup progress", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("stale-resume-track");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    // The engine reports a stale position from a dying pipeline, but no
    // startup progress was ever observed for this track (no timeupdates).
    engine.currentTime = 12;
    engine.actualCurrentTime = 12;

    engine.emit("playerror", {
        error: new Error("network connection reset"),
    });
    await flushAsync();
    t.mock.timers.tick(450);
    await flushAsync();
    assert.equal(engine.reloadCalls, 1);

    // The recovered load must NOT seek back to the stale 12s position:
    // the startup guard forces the resume anchor to zero, and the
    // correlated-resume listener restarts playback.
    const playCallsBeforeRecoveredLoad = engine.playCalls;
    engine.playing = false;
    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    assert.equal(engine.seekCalls.includes(12), false);
    assert.ok(engine.playCalls > playCallsBeforeRecoveredLoad);
});

/** Loads the selected track and plays it from one position to another. */
const loadAndPlay = async (fromSec: number, toSec: number): Promise<void> => {
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    playSeconds(fromSec, toSec);
    await flushAsync();
};

const playSeconds = (fromSec: number, toSec: number): void => {
    for (let sec = fromSec; sec <= toSec; sec += 1) {
        mock.timers.tick(1_000);
        engine.currentTime = sec;
        engine.actualCurrentTime = sec;
        engine.emit("timeupdate", { timeSec: sec });
    }
};

test("records a library play once it is heard, never for a preload", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    playbackState.isPlaying = true;
    renderOrchestrator();
    await flushAsync();

    assert.equal(engine.preloadCalls.length, 1);
    assert.equal(apiCalls.logPlay.length, 0);

    await loadAndPlay(0, 5);
    rerenderOrchestrator();
    engine.emit("pause");
    playSeconds(5, 10);
    await flushAsync();

    assert.equal(apiCalls.logPlay.length, 1);
    assert.equal(apiCalls.logPlay[0].trackId, "track-1");
    assert.equal(apiCalls.logPlay[0].completed, undefined);
    assert.equal(apiCalls.completePlay.length, 0);
});

test("completes a play once after half of the track was heard", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    playbackState.isPlaying = true;
    renderOrchestrator();

    await loadAndPlay(0, 104);
    assert.equal(apiCalls.completePlay.length, 0);
    playSeconds(105, 150);
    await flushAsync();

    assert.deepEqual(apiCalls.completePlay, [apiCalls.logPlay[0].playId]);
});

test("a continued track is one play that never credits the skipped part", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const tracks = await openUsedPlayer();
    await loadAndPlay(0, 3);
    assert.equal(apiCalls.logPlay.length, 1);

    continueEntry(tracks, 1, 120);
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.emit("play");
    // The engine can report its old clock once before the seek lands.
    engine.emit("timeupdate", { timeSec: 0 });
    playSeconds(120, 209);
    await flushAsync();

    assert.deepEqual(
        apiCalls.logPlay.map((play) => play.trackId),
        ["first", "second"],
    );
    // 89 seconds were heard, and half of the track is 105.
    assert.deepEqual(apiCalls.completePlay, []);
});

test("continuing the current track starts another play from the restored position", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const tracks = await openUsedPlayer();
    await loadAndPlay(0, 60);
    continueEntry([{ ...tracks[0] }], 0, 120);
    assert.deepEqual(engine.seekCalls, [120]);
    engine.emit("seek", { timeSec: 120 });
    playSeconds(120, 209);
    await flushAsync();
    assert.equal(apiCalls.logPlay.length, 2);
    // Neither the first minute nor the skipped part completes the second play.
    assert.deepEqual(apiCalls.completePlay, []);
});

/** The native element reports a seek only after playback went on. */
function deferNativeSeekEvents(t: TestContext) {
    runtimeEngineMode = "native";
    let landed: number | null = null;
    t.mock.method(engine, "seek", (timeSec: number) => {
        engine.emit("positionleave", { timeSec: engine.actualCurrentTime });
        engine.currentTime = timeSec;
        engine.actualCurrentTime = timeSec;
        engine.seekCalls.push(timeSec);
        landed = timeSec;
    });
    return () => {
        if (landed !== null) engine.emit("seek", { timeSec: landed });
        landed = null;
    };
}

for (const mode of ["howler", "native"] as const)
    for (const [name, from, to, ends] of [
        ["the next entry after its end", 0, 1, true],
        ["the next entry", 0, 1, false],
        ["the previous entry", 1, 0, false],
        ["a distant entry", 0, 3, false],
        ["the same entry again", 1, 1, false],
    ] as const)
        test(`${mode}: selecting ${name} of the same song plays it from the start`, async (t) => {
            const landSeek =
                mode === "native" ? deferNativeSeekEvents(t) : () => {};
            mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
            // One object in several entries, as the queue menu adds it.
            const song = makeTrack("twice");
            const queue = [song, song, makeTrack("other"), song];
            audioState.queue = queue;
            audioState.currentTrack = song;
            audioState.currentIndex = from;
            playbackState.isPlaying = true;
            engine.duration = 210;
            renderOrchestrator();
            await loadAndPlay(ends ? 206 : 0, ends ? 210 : 60);
            if (ends) {
                engine.playing = false;
                engine.emit("end");
                assert.equal(controlCalls.next, 1);
            }
            playEntry(queue, to);
            await flushAsync();
            assert.equal(engine.loadCalls.length, 1);
            assert.deepEqual(engine.seekCalls, [0]);
            assert.equal(engine.playing, true);
            engine.emit("play");
            landSeek();
            playSeconds(0, 3);
            await flushAsync();
            assert.equal(apiCalls.logPlay.length, 2);
        });

test("a lost end of the second entry is noticed on the same source", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const song = makeTrack("twice");
    audioState.currentTrack = song;
    playbackState.isPlaying = true;
    engine.duration = 210;
    audioState.queue = [song, song];
    renderOrchestrator();
    await loadAndPlay(206, 210);
    engine.playing = false;
    engine.emit("end");
    playEntry([song, song, makeTrack("other")], 1);
    engine.emit("play");
    playSeconds(206, 209.9);
    playSeconds(209.9, 209.9);
    engine.playing = false;
    engine.trackEnded = true;
    mock.timers.tick(2_000);
    assert.equal(controlCalls.next, 2);
});

test("editing the queue around the playing song keeps its position", async () => {
    const song = makeTrack("twice");
    audioState.currentTrack = song;
    audioState.queue = [song, song];
    playbackState.isPlaying = true;
    renderOrchestrator();
    await finishLoad();
    audioState.queue = [song, song, song];
    audioState.currentIndex = 1;
    audioState.currentTrack = { ...song };
    rerenderOrchestrator();
    assert.deepEqual(engine.seekCalls, []);
});

test("a group moves the shared song to its own position", async () => {
    listenTogetherSnapshot = { groupId: "group", isHost: false };
    const song = makeTrack("twice");
    audioState.currentTrack = song;
    audioState.queue = [song, song];
    playbackState.isPlaying = true;
    renderOrchestrator();
    await finishLoad();
    // The group sync seeks before React selects the entry.
    engine.seek(42);
    playEntry(audioState.queue as Track[], 1);
    assert.deepEqual(engine.seekCalls, [42]);
});

test("ignores the previous source while the next track loads", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    playbackState.isPlaying = true;
    renderOrchestrator();
    await loadAndPlay(0, 3);

    audioState.currentTrack = audioState.queue[1] as Track;
    audioState.currentIndex = 1;
    rerenderOrchestrator();
    engine.playing = true;
    engine.emit("timeupdate", { timeSec: 0.1 });
    engine.emit("timeupdate", { timeSec: 0.2 });
    await flushAsync();
    assert.equal(apiCalls.logPlay.length, 1);

    await loadAndPlay(0, 3);
    assert.deepEqual(
        apiCalls.logPlay.map((play) => play.trackId),
        ["track-1", "track-2"],
    );
});

for (const lostEnd of [false, true]) {
    test(`repeat-one records another play after ${lostEnd ? "a lost" : "an"} end event`, async () => {
        mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
        playbackState.isPlaying = true;
        audioState.repeatMode = "one";
        engine.duration = 210;
        renderOrchestrator();
        await loadAndPlay(206, 209.9);
        playSeconds(209.9, 209.9);

        if (lostEnd) {
            engine.playing = false;
            engine.trackEnded = true;
            mock.timers.tick(2_000);
        } else {
            engine.emit("end");
        }
        assert.equal(engine.seekCalls.at(-1), 0);
        playSeconds(0, 3);
        await flushAsync();

        assert.equal(apiCalls.logPlay.length, 2);
        assert.notEqual(apiCalls.logPlay[0].playId, apiCalls.logPlay[1].playId);
    });
}

test("records provider plays by provider id and skips podcasts", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("tidal:42", {
        streamSource: "tidal",
        tidalTrackId: 42,
        artist: { name: "Artist" },
        album: { title: "Album" },
    });
    audioState.queue = [audioState.currentTrack];
    renderOrchestrator();
    await loadAndPlay(0, 3);

    assert.equal(apiCalls.logPlay.length, 1);
    assert.equal(apiCalls.logPlay[0].tidalTrackId, 42);
    assert.equal(apiCalls.logPlay[0].title, "Track tidal:42");

    audioState.currentTrack = null;
    audioState.currentPodcast = { id: "show:episode", duration: 600 };
    audioState.playbackType = "podcast";
    rerenderOrchestrator();
    await loadAndPlay(0, 400);
    assert.equal(apiCalls.logPlay.length, 1);
    assert.equal(apiCalls.completePlay.length, 0);
});

test("retries a failed play with the same id until the listener signs out", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    playbackState.isPlaying = true;
    logPlayFailures = 3;
    renderOrchestrator();
    await loadAndPlay(0, 1);
    assert.equal(apiCalls.logPlay.length, 1);

    mock.timers.tick(2_000);
    await flushAsync();
    assert.equal(apiCalls.logPlay.length, 2);
    assert.equal(apiCalls.logPlay[1].playId, apiCalls.logPlay[0].playId);

    sessionGeneration += 1;
    mock.timers.tick(60_000);
    await flushAsync();
    assert.equal(apiCalls.logPlay.length, 2);
});

test("Play Now on the current song is a new play, a queue edit is not", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    playbackState.isPlaying = true;
    renderOrchestrator();
    await loadAndPlay(0, 5);

    const current = audioState.currentTrack as Track;
    audioState.queue = [makeTrack("earlier"), current, makeTrack("later")];
    audioState.currentIndex = 1;
    rerenderOrchestrator();
    playSeconds(6, 10);
    await flushAsync();
    assert.equal(apiCalls.logPlay.length, 1);

    audioState.queue = [makeTrack("earlier"), current, current];
    audioState.currentIndex = 2;
    audioState.playOccurrence += 1;
    rerenderOrchestrator();
    playSeconds(11, 15);
    await flushAsync();
    assert.equal(apiCalls.logPlay.length, 2);
});

test("a late start report carries its start time and cannot replace a newer song", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    playbackState.isPlaying = true;
    logPlayFailures = 1;
    renderOrchestrator();
    await loadAndPlay(0, 1);
    // The first position came one second before the start was recognized.
    const startedAt = new Date(Date.now() - 1_000).toISOString();

    audioState.currentTrack = audioState.queue[1] as Track;
    audioState.currentIndex = 1;
    rerenderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    for (const timeSec of [0.2, 0.4]) {
        mock.timers.tick(200);
        engine.emit("timeupdate", { timeSec });
    }
    await flushAsync();
    mock.timers.tick(2_000);
    await flushAsync();

    assert.deepEqual(
        apiCalls.logPlay.map(({ trackId, playedAt }) => ({
            trackId,
            playedAt,
        })),
        [
            { trackId: "track-1", playedAt: undefined },
            { trackId: "track-2", playedAt: undefined },
            { trackId: "track-1", playedAt: startedAt },
        ],
    );
});

test("a rejected duplicate end does not split the play that follows", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    playbackState.isPlaying = true;
    renderOrchestrator();
    await loadAndPlay(0, 5);
    const replay = (from: number, to: number) => {
        for (let step = from; step <= to; step += 1) {
            mock.timers.tick(200);
            engine.emit("timeupdate", { timeSec: step / 5 });
        }
    };

    engine.emit("end");
    assert.equal(controlCalls.next, 1);
    replay(0, 3);
    await flushAsync();
    assert.equal(apiCalls.logPlay.length, 2);

    engine.emit("end");
    assert.equal(controlCalls.next, 1);
    replay(4, 10);
    await flushAsync();
    assert.equal(apiCalls.logPlay.length, 2);
});

test("a stale end during a reload of the same song keeps its play", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    playbackState.isPlaying = true;
    audioState.queue = [audioState.currentTrack as Track];
    renderOrchestrator();
    await flushAsync();
    // Progress can precede the load event, so its error listener stays armed.
    engine.playing = true;
    playSeconds(0, 5);
    await flushAsync();
    assert.equal(apiCalls.logPlay.length, 1);
    engine.emit("loaderror", { error: new Error("network connection reset") });

    playbackState.isPlaying = true;
    audioState.currentTrack = { ...(audioState.currentTrack as Track) };
    rerenderOrchestrator();
    assert.equal(engine.loadCalls.length, 2);
    engine.emit("end");
    assert.equal(controlCalls.next, 0);
    await loadAndPlay(0, 5);

    assert.equal(apiCalls.logPlay.length, 1);
});

for (const { engineSec, metadataSec, completes } of [
    { engineSec: 30.8, metadataSec: 30, completes: 1 },
    { engineSec: 30, metadataSec: 31, completes: 0 },
    { engineSec: 0, metadataSec: 31, completes: 1 },
    { engineSec: Number.NaN, metadataSec: 30, completes: 0 },
]) {
    test(`a ${engineSec} s source with ${metadataSec} s metadata completes ${completes} times`, async () => {
        mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
        playbackState.isPlaying = true;
        audioState.currentTrack = makeTrack("short", { duration: metadataSec });
        audioState.queue = [audioState.currentTrack];
        engine.duration = engineSec;
        renderOrchestrator();
        await loadAndPlay(0, 25);

        assert.equal(apiCalls.logPlay.length, 1);
        assert.equal(apiCalls.completePlay.length, completes);
    });
}

for (const path of ["end event", "foreground recovery"] as const) {
    test(`a song that finished in the background completes through ${path}`, async () => {
        mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
        const page = installVisibilityDocument();
        playbackState.isPlaying = true;
        engine.duration = 210;
        renderOrchestrator();
        await loadAndPlay(0, 5);
        playbackMachine.state = "PLAYING";
        page.dispatchVisibility("hidden");
        mock.timers.tick(205_000);

        engine.playing = false;
        engine.trackEnded = true;
        if (path === "end event") engine.emit("end");
        else page.dispatchVisibility("visible");
        await flushAsync();

        assert.equal(controlCalls.next, 1);
        assert.deepEqual(apiCalls.completePlay, [apiCalls.logPlay[0].playId]);
    });
}

/** Replaces the saved files of this device. Copies start without a URL. */
async function installDeviceFiles(t: TestContext, savedIds: string[]) {
    const { deviceFileUrls } = await import("../../lib/deviceLibrary/runtime");
    const { setOfflineLibrary } =
        await import("../../lib/deviceLibrary/connection");
    const saved = new Set(savedIds);
    const ready = new Set<string>();
    const sourceOf = (id: string) => ({
        url: `blob:${id}`,
        mimeType: "audio/flac",
        format: "flac",
        bitrateKbps: 900,
    });
    t.mock.method(deviceFileUrls, "lookup", (id: string) => {
        if (!saved.has(id)) return { status: "none" };
        return ready.has(id)
            ? { status: "ready", source: sourceOf(id) }
            : { status: "pending" };
    });
    t.mock.method(deviceFileUrls, "prepare", async (id: string) => {
        if (!saved.has(id)) return null;
        ready.add(id);
        return sourceOf(id);
    });
    t.mock.method(deviceFileUrls, "reject", (id: string) => saved.delete(id));
    // The components load the CommonJS build. Older Node 24 releases do not
    // apply module mocks to it, newer ones do. This works with both.
    const { toast } = createRequire(import.meta.url)(
        "sonner",
    ) as typeof import("sonner");
    for (const kind of ["info", "error"] as const) {
        t.mock.method(toast, kind, (text: string) => deviceMessages.push(text));
    }
    t.after(() => setOfflineLibrary(false));
    return {
        setOffline: setOfflineLibrary,
        save: (id: string) => void saved.add(id),
    };
}

const loadedUrls = () => engine.loadCalls.map((call) => call.args[0]);

test("a saved track plays from this device and shares its URL with preload", async (t) => {
    await installDeviceFiles(t, ["track-1", "track-2"]);
    playbackState.isPlaying = true;
    renderOrchestrator();
    await flushAsync();
    assert.deepEqual(engine.loadCalls[0].args, ["blob:track-1", true, "flac"]);
    // The badge must never describe the stream that does not play.
    const published = playbackCalls.setStreamProfile.filter(Boolean);
    assert.deepEqual(published, [
        {
            mode: "direct",
            trackId: "track-1",
            sourceType: "device",
            codec: "FLAC",
            bitrateKbps: 900,
        },
    ]);
    assert.deepEqual(engine.preloadCalls, [
        { url: "blob:track-2", format: "flac" },
    ]);
    selectTrack(audioState.queue as Track[], 1);
    await flushAsync();
    assert.deepEqual(loadedUrls(), ["blob:track-1", "blob:track-2"]);
});

test("a copy that becomes ready late cannot replace a newer selection", async (t) => {
    await installDeviceFiles(t, ["track-1"]);
    playbackState.isPlaying = true;
    renderOrchestrator();
    selectTrack(audioState.queue as Track[], 1);
    await flushAsync();
    assert.deepEqual(loadedUrls(), ["https://stream.test/direct/track-2"]);
});

test("without a server the queue skips to the next saved track at once", async (t) => {
    const device = await installDeviceFiles(t, ["track-3"]);
    device.setOffline(true);
    audioState.queue = ["track-1", "track-2", "track-3"].map((id) =>
        makeTrack(id),
    );
    playbackState.isPlaying = true;
    renderOrchestrator();
    await flushAsync();
    assert.deepEqual(selectedQueueIndices, [2]);
    assert.deepEqual(deviceMessages, [
        '"Track track-1" is not on this device. Skipped.',
    ]);
    assert.deepEqual(engine.loadCalls, []);
    assert.deepEqual(engine.preloadCalls, []);
});

test("without a server a single unsaved track waits for Play", async (t) => {
    const device = await installDeviceFiles(t, []);
    device.setOffline(true);
    audioState.queue = [audioState.currentTrack!];
    audioState.repeatMode = "all";
    playbackState.isPlaying = true;
    renderOrchestrator();
    await flushAsync();
    assert.equal(audioState.currentTrack?.id, "track-1");
    assert.equal(playbackState.isPlaying, false);
    assert.deepEqual(deviceMessages, [
        '"Track track-1" is not on this device. Connect to play it.',
    ]);
    assert.deepEqual(engine.loadCalls, []);

    rerenderOrchestrator();
    device.setOffline(false);
    playbackState.isPlaying = true;
    rerenderOrchestrator();
    rerenderOrchestrator();
    await flushAsync();
    assert.deepEqual(loadedUrls(), ["https://stream.test/direct/track-1"]);
    assert.equal(engine.playCalls, 0);
});

for (const kind of ["podcast", "audiobook"] as const) {
    test(`a ${kind} that waited for the server starts with Play after a reconnect`, async (t) => {
        const device = await installDeviceFiles(t, []);
        device.setOffline(true);
        audioState.currentTrack = null;
        audioState.queue = [];
        audioState.playbackType = kind;
        if (kind === "podcast")
            audioState.currentPodcast = { id: "show:episode", duration: 600 };
        else audioState.currentAudiobook = { id: "book", duration: 600 };
        playbackState.isPlaying = true;
        renderOrchestrator();
        await flushAsync();
        assert.equal(engine.loadCalls.length, 0);
        assert.equal(playbackState.isPlaying, false);
        rerenderOrchestrator();

        device.setOffline(false);
        playbackState.isPlaying = true;
        rerenderOrchestrator();
        rerenderOrchestrator();
        await flushAsync();
        assert.equal(engine.loadCalls.length, 1);
        engine.emit("load", { durationSec: 600 });
        await flushAsync();
        assert.equal(engine.playCalls > 0, true);
    });
}

/** Makes this browser look supported, with an index that is still opening. */
async function installOpeningIndex(t: TestContext) {
    const { closeDeviceLibrary, deviceLibrary } =
        await import("../../lib/deviceLibrary/runtime");
    const features: [object, string, unknown][] = [
        [globalThis, "isSecureContext", true],
        [globalThis, "indexedDB", {}],
        [navigator, "serviceWorker", {}],
    ];
    for (const [target, name, value] of features) {
        const before = Object.getOwnPropertyDescriptor(target, name);
        Object.defineProperty(target, name, { value, configurable: true });
        t.after(() => {
            if (before) Object.defineProperty(target, name, before);
            else Reflect.deleteProperty(target, name);
        });
    }
    let phase = "closed";
    t.mock.method(deviceLibrary, "getState", () => ({ phase, files: [] }));
    const listeners = new Set<() => void>();
    t.mock.method(deviceLibrary, "subscribe", (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
    });
    closeDeviceLibrary();
    return {
        moveTo: (next: string) => {
            phase = next;
            [...listeners].forEach((listener) => listener());
        },
    };
}

test("a restored selection waits for the list of saved files", async (t) => {
    const device = await installDeviceFiles(t, []);
    const index = await installOpeningIndex(t);
    playbackState.isPlaying = true;
    renderOrchestrator();
    index.moveTo("opening");
    await flushAsync();
    assert.deepEqual(engine.loadCalls, []);
    assert.deepEqual(engine.preloadCalls, []);
    device.save("track-1");
    device.save("track-2");
    index.moveTo("ready");
    await flushAsync();
    assert.deepEqual(loadedUrls(), ["blob:track-1"]);
    assert.deepEqual(
        engine.preloadCalls.map(({ url }) => url),
        ["blob:track-2"],
    );
});

test("a preload that waited follows a queue that changed meanwhile", async (t) => {
    const device = await installDeviceFiles(t, []);
    const index = await installOpeningIndex(t);
    playbackState.isPlaying = true;
    renderOrchestrator();
    audioState.queue = ["track-1", "track-3"].map((id) => makeTrack(id));
    rerenderOrchestrator();
    for (const id of ["track-1", "track-2", "track-3"]) device.save(id);
    index.moveTo("ready");
    await flushAsync();
    assert.deepEqual(
        engine.preloadCalls.map(({ url }) => url),
        ["blob:track-3"],
    );
});

test("a slow list of saved files delays only the first stream", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    await installDeviceFiles(t, []);
    await installOpeningIndex(t);
    playbackState.isPlaying = true;
    renderOrchestrator();
    t.mock.timers.tick(999);
    await flushAsync();
    assert.deepEqual(engine.loadCalls, []);
    t.mock.timers.tick(1);
    await flushAsync();
    assert.deepEqual(loadedUrls(), ["https://stream.test/direct/track-1"]);
    selectTrack(audioState.queue as Track[], 1);
    await flushAsync();
    assert.equal(loadedUrls()[1], "https://stream.test/direct/track-2");
});

test("a broken copy falls back to the stream and keeps a one-item queue", async (t) => {
    await installDeviceFiles(t, ["track-1"]);
    audioState.queue = [audioState.currentTrack!];
    playbackState.isPlaying = true;
    renderOrchestrator();
    await flushAsync();
    await emitFatalLoadError();
    rerenderOrchestrator();
    await flushAsync();
    assert.equal(audioState.currentTrack?.id, "track-1");
    assert.deepEqual(loadedUrls(), [
        "blob:track-1",
        "https://stream.test/direct/track-1",
    ]);
    assert.equal(engine.loadCalls[1].args[1], true);
});

test("a stream that dies without a server skips the network retries", async (t) => {
    mock.timers.enable();
    const device = await installDeviceFiles(t, ["track-2"]);
    playbackState.isPlaying = true;
    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    device.setOffline(true);
    engine.emit("playerror", { error: new Error("network error") });
    await flushAsync();
    rerenderOrchestrator();
    await flushAsync();
    mock.timers.tick(60_000);
    assert.equal(engine.reloadCalls, 0);
    assert.deepEqual(selectedQueueIndices, [1]);
});

test("a song paused and resumed on the lock screen completes at its end", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    playbackState.isPlaying = true;
    engine.duration = 210;
    renderOrchestrator();
    await loadAndPlay(0, 20);
    const freeze = (seconds: number) => {
        mock.timers.tick(seconds * 1_000);
        engine.actualCurrentTime += seconds;
    };

    freeze(50);
    engine.playing = false;
    engine.emit("pause");
    mock.timers.tick(600_000);
    await flushAsync();
    assert.equal(apiCalls.completePlay.length, 0);

    engine.playing = true;
    engine.emit("play");
    freeze(140);
    engine.playing = false;
    engine.emit("end");
    await flushAsync();

    assert.deepEqual(apiCalls.completePlay, [apiCalls.logPlay[0].playId]);
});

test("a song first recognized at its end is reported once, as finished", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    playbackState.isPlaying = true;
    engine.duration = 210;
    renderOrchestrator();
    await loadAndPlay(0, 0);
    const startedAt = new Date().toISOString();
    mock.timers.tick(210_000);
    engine.playing = false;
    engine.emit("end");
    await flushAsync();

    assert.equal(apiCalls.logPlay.length, 1);
    assert.equal(apiCalls.logPlay[0].playedAt, startedAt);
    assert.equal(apiCalls.logPlay[0].completed, true);
    assert.equal(apiCalls.completePlay.length, 0);
});

test("a pause credits the progress made while the screen was locked", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    playbackState.isPlaying = true;
    engine.duration = 210;
    renderOrchestrator();
    await loadAndPlay(0, 40);
    mock.timers.tick(70_000);
    engine.actualCurrentTime = 110;
    engine.playing = false;
    engine.emit("pause");
    await flushAsync();

    assert.deepEqual(apiCalls.completePlay, [apiCalls.logPlay[0].playId]);
});

/** Audio keeps playing while the locked screen freezes every progress event. */
const freeze = (seconds: number): void => {
    mock.timers.tick(seconds * 1_000);
    engine.currentTime += seconds;
    engine.actualCurrentTime += seconds;
};

const startFrozenSelection = async (): Promise<string> => {
    await flushAsync();
    engine.currentTime = 0;
    engine.actualCurrentTime = 0;
    engine.emit("load", { durationSec: engine.duration });
    engine.playing = true;
    engine.emit("play");
    return new Date().toISOString();
};

const selectIndex = (index: number): void => {
    audioState.currentIndex = index;
    audioState.currentTrack = audioState.queue[index] as Track;
    audioState.playOccurrence += 1;
    rerenderOrchestrator();
};

const startFrozenPlayback = async (): Promise<string> => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    playbackState.isPlaying = true;
    engine.duration = 210;
    audioState.queue = ["one", "two", "three"].map((id) => makeTrack(id));
    audioState.currentTrack = audioState.queue[0] as Track;
    renderOrchestrator();
    return startFrozenSelection();
};

test("three songs that advance on a locked screen are three finished plays", async () => {
    const startTimes = [await startFrozenPlayback()];
    for (const index of [1, 2, 3]) {
        freeze(210);
        engine.playing = false;
        engine.emit("end");
        if (index === 3) break;
        selectIndex(index);
        mock.timers.tick(500);
        startTimes.push(await startFrozenSelection());
    }
    await flushAsync();

    assert.deepEqual(
        apiCalls.logPlay.map(({ trackId, playedAt, completed }) => ({
            trackId,
            playedAt,
            completed,
        })),
        ["one", "two", "three"].map((trackId, index) => ({
            trackId,
            playedAt: startTimes[index],
            completed: true,
        })),
    );
    assert.equal(new Set(apiCalls.logPlay.map((play) => play.playId)).size, 3);
});

test("a start that stalls until its end records nothing", async () => {
    await startFrozenPlayback();
    mock.timers.tick(20_000);
    engine.playing = false;
    engine.emit("end");
    await flushAsync();
    assert.equal(apiCalls.logPlay.length, 0);
});

const departures: Record<string, () => void> = {
    "the next song": () => selectIndex(1),
    "the same song again": () => selectIndex(0),
    "a podcast": () => {
        audioState.currentTrack = null;
        audioState.currentPodcast = { id: "show:episode", duration: 600 };
        audioState.playbackType = "podcast";
        rerenderOrchestrator();
    },
    "an empty queue": () => {
        audioState.currentTrack = null;
        audioState.playbackType = null;
        rerenderOrchestrator();
    },
    "a seek": () => engine.seek(5),
    "a pause": () => {
        engine.playing = false;
        engine.emit("pause");
    },
    "a source reload": () => engine.reload(),
    "a player unmount": () => hookRuntime.unmount(),
};
for (const [name, leave] of Object.entries(departures)) {
    test(`${name} credits what was heard while progress was frozen`, async () => {
        await startFrozenPlayback();
        freeze(120);
        leave();
        await flushAsync();

        assert.deepEqual(
            apiCalls.logPlay.map(({ trackId, completed }) => ({
                trackId,
                completed,
            })),
            [{ trackId: "one", completed: true }],
        );
    });
}

test("a sign-out closes the session before the player can report", async () => {
    await startFrozenPlayback();
    playSeconds(1, 5);
    await flushAsync();
    assert.equal(apiCalls.logPlay.length, 1);
    freeze(120);

    sessionGeneration += 1;
    hookRuntime.unmount();
    await flushAsync();
    assert.equal(apiCalls.logPlay.length, 1);
    assert.equal(apiCalls.completePlay.length, 0);
});

test("selecting the playing song again on a locked screen counts both plays", async () => {
    await startFrozenPlayback();
    freeze(120);
    selectIndex(0);
    freeze(60);
    selectIndex(1);
    await flushAsync();

    assert.deepEqual(
        apiCalls.logPlay.map(({ trackId, completed }) => ({
            trackId,
            completed,
        })),
        [
            { trackId: "one", completed: true },
            { trackId: "one", completed: undefined },
        ],
    );
});

test("a seek keeps its target as the baseline while Howler pauses inside it", async () => {
    await startFrozenPlayback();
    playSeconds(1, 5);
    engine.emit("positionleave", { timeSec: 5 });
    engine.playing = false;
    engine.actualCurrentTime = 60;
    engine.emit("seek", { timeSec: 60 });
    engine.playing = true;
    freeze(120);
    selectIndex(1);
    await flushAsync();

    assert.deepEqual(apiCalls.completePlay, [apiCalls.logPlay[0].playId]);
});

/** Howler pauses HTML audio inside a seek and resumes it without an event. */
function seekInsideHowler(from: number, to: number) {
    engine.emit("positionleave", { timeSec: from });
    engine.playing = false;
    engine.actualCurrentTime = to;
    engine.emit("seek", { timeSec: to });
}

test("a second seek before Howler resumes keeps the time heard afterward", async () => {
    await startFrozenPlayback();
    playSeconds(1, 5);
    seekInsideHowler(5, 20);
    seekInsideHowler(20, 60);
    engine.playing = true;
    freeze(120);
    selectIndex(1);
    await flushAsync();

    assert.deepEqual(apiCalls.completePlay, [apiCalls.logPlay[0].playId]);
});

test("seeks on a paused song add no listening time", async () => {
    await startFrozenPlayback();
    playSeconds(1, 5);
    seekInsideHowler(5, 10);
    engine.playing = false;
    engine.emit("pause");
    seekInsideHowler(10, 20);
    seekInsideHowler(20, 60);
    mock.timers.tick(120_000);
    engine.actualCurrentTime = 180;
    selectIndex(1);
    await flushAsync();

    assert.equal(apiCalls.logPlay.length, 1);
    assert.deepEqual(apiCalls.completePlay, []);
});
