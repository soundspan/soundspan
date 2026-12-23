import assert from "node:assert/strict";
import { after, beforeEach, mock, test } from "node:test";
import React from "react";
import { toast } from "sonner";
import { AnimatePresence, motion } from "framer-motion";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * Component tests for issue #20: wire the existing 15-second skip
 * back/forward controls (audio-controls-context.tsx: skipBackward/skipForward)
 * to player UI buttons.
 *
 * Real DOM is required (not renderToStaticMarkup) because the assertion that
 * matters is behavioural: clicking the new button must invoke
 * skipBackward(15)/skipForward(15) at the audio-controls boundary. SSR string
 * rendering strips event handlers entirely, so this suite mounts FullPlayer
 * and OverlayPlayer for real under happy-dom via react-dom/client + act,
 * exactly like universalPlayerRenderCount.component.test.ts and
 * audioPlaybackStoragePrecision.component.test.ts.
 *
 * Every dependency is boundary-mocked (data hooks + child components reached
 * via an "@/" alias) so only FullPlayer's/OverlayPlayer's own render logic
 * plus the new buttons are under test. A few real, relative-imported leaves
 * (./SeekSlider, ./TrackPreferenceButtons, ./SyncedLyrics) are left
 * unmocked because `mock.module` resolves relative specifiers against the
 * *importing* file, not this test file — each was audited to be
 * self-contained (no unmocked network/effect calls) or unreachable given the
 * fixture state below (SyncedLyrics only mounts inside the lyrics tab, which
 * this fixture never opens).
 */

GlobalRegistrator.register();
(
    globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const Icon = (props: Record<string, unknown>) =>
    React.createElement("i", props);

// ---------------------------------------------------------------------------
// Shared leaf mocks (specifiers used by both FullPlayer and OverlayPlayer)
// ---------------------------------------------------------------------------

mock.module("@/lib/audio-volume-mode-context", {
    namedExports: {
        useAudioVolumeMode: () => ({
            volume: 1,
            isMuted: false,
            playerMode: "full",
            previousPlayerMode: "full",
            setVolume: () => undefined,
            setIsMuted: () => undefined,
            setPlayerMode: () => undefined,
            setPreviousPlayerMode: () => undefined,
        }),
    },
});

mock.module("@/components/player/ContinueFromDevice", {
    namedExports: { ContinueFromDeviceButton: () => null },
});

mock.module("lucide-react", {
    namedExports: {
        Play: Icon,
        Pause: Icon,
        SkipBack: Icon,
        SkipForward: Icon,
        RotateCcw: Icon,
        RotateCw: Icon,
        Volume2: Icon,
        VolumeX: Icon,
        ChevronUp: Icon,
        ChevronDown: Icon,
        Music: Icon,
        ListMusic: Icon,
        Shuffle: Icon,
        Repeat: Icon,
        Repeat1: Icon,
        Loader2: Icon,
        AudioWaveform: Icon,
        RefreshCw: Icon,
        Radio: Icon,
        Heart: Icon,
        Trash2: Icon,
        X: Icon,
        Plus: Icon,
    },
});

mock.module("next/image", {
    defaultExport: (props: Record<string, unknown>) =>
        React.createElement("img", {
            src: props.src as string,
            alt: props.alt as string,
        }),
});

mock.module("next/link", {
    defaultExport: (props: {
        href: string;
        children?: React.ReactNode;
        [key: string]: unknown;
    }) => React.createElement("a", { href: props.href }, props.children),
});

mock.module("next/navigation", {
    namedExports: {
        useRouter: () => ({
            push: () => undefined,
            back: () => undefined,
            replace: () => undefined,
            prefetch: () => undefined,
        }),
        usePathname: () => "/",
    },
});

// NOTE: referenced before its textual declaration below — safe because this
// factory only reads `fullPlayerState` when React actually calls the mocked
// hook (during a test's mount), by which point the whole module (including
// the `fullPlayerState` const) has finished initializing.
mock.module("@/hooks/useMediaInfo", {
    namedExports: {
        useMediaInfo: () => ({
            title: "Test Media",
            subtitle: "Test Subtitle",
            coverUrl: null,
            artistLink: null,
            mediaLink: null,
            hasMedia: !!(
                fullPlayerState.currentTrack ||
                fullPlayerState.currentAudiobook ||
                fullPlayerState.currentPodcast
            ),
        }),
    },
});

mock.module("@/hooks/useStreamBitrate", {
    namedExports: {
        useStreamBitrate: () => ({ qualityBadge: null }),
        resolvePlaybackQualityBadgeFromStreamSource: () => null,
    },
});

mock.module("@/hooks/useTrackPreference", {
    namedExports: {
        buildPreferenceMetadata: () => undefined,
        useTrackPreference: () => ({
            signal: "clear",
            isSaving: false,
            toggleLike: async () => undefined,
        }),
    },
});

mock.module("@/lib/features-context", {
    namedExports: {
        useFeatures: () => ({
            musicCNN: false,
            vibeEmbeddings: false,
            loading: false,
        }),
    },
});

mock.module("@/components/player/SyncBadge", {
    namedExports: { SyncBadge: () => null },
});

mock.module("@/components/ui/TrackOverflowMenu", {
    namedExports: {
        TrackOverflowMenu: () => null,
        TrackMenuButton: () => null,
    },
});

// ---------------------------------------------------------------------------
// FullPlayer-only mocks (granular audio contexts)
// ---------------------------------------------------------------------------

const setUpcoming = mock.fn((_tracks: { id: string }[]) => false);
const getRadioTracks = mock.fn(async (_type: string, _value: string) => ({
    tracks: [{ id: "track-1" }],
}));

const fullPlayerState = {
    currentTrack: {
        id: "track-1",
        duration: 200,
        audioFeatures: null as null | Record<string, number>,
    },
    currentAudiobook: null as null | {
        id: string;
        duration?: number;
        progress?: { currentTime?: number };
    },
    currentPodcast: null as null | {
        id: string;
        duration?: number;
        progress?: { currentTime?: number };
    },
    playbackType: "track" as "track" | "audiobook" | "podcast" | null,
    volume: 0.8,
    isMuted: false,
    isShuffle: false,
    repeatMode: "off" as "off" | "all" | "one",
    vibeMode: false,
    vibeSourceFeatures: null as null | Record<string, number>,
    queue: [{ audioFeatures: null as null | Record<string, number> }],
    currentIndex: 0,
    playerMode: "full",
    isPlaying: false,
    isBuffering: false,
    currentTime: 12,
    duration: 200,
    canSeek: true,
    downloadProgress: null as number | null,
    audioError: null as string | null,
};

const fullPlayerCalls = {
    skipBackward: [] as number[],
    skipForward: [] as number[],
    previous: 0,
    next: 0,
};

mock.module("@/lib/audio-state-context", {
    namedExports: {
        useAudioState: () => ({
            currentTrack: fullPlayerState.currentTrack,
            currentAudiobook: fullPlayerState.currentAudiobook,
            currentPodcast: fullPlayerState.currentPodcast,
            playbackType: fullPlayerState.playbackType,
            volume: fullPlayerState.volume,
            isMuted: fullPlayerState.isMuted,
            isShuffle: fullPlayerState.isShuffle,
            repeatMode: fullPlayerState.repeatMode,
            vibeMode: fullPlayerState.vibeMode,
            vibeSourceFeatures: fullPlayerState.vibeSourceFeatures,
            queue: fullPlayerState.queue,
            currentIndex: fullPlayerState.currentIndex,
            playerMode: fullPlayerState.playerMode,
        }),
    },
});

mock.module("@/lib/audio-playback-context", {
    namedExports: {
        useAudioPlayback: () => ({
            isPlaying: fullPlayerState.isPlaying,
            isBuffering: fullPlayerState.isBuffering,
            currentTime: fullPlayerState.currentTime,
            duration: fullPlayerState.duration,
            canSeek: fullPlayerState.canSeek,
            downloadProgress: fullPlayerState.downloadProgress,
            audioError: fullPlayerState.audioError,
            clearAudioError: () => undefined,
        }),
        usePlaybackStatus: () => ({
            isPlaying: fullPlayerState.isPlaying,
            isBuffering: fullPlayerState.isBuffering,
            currentTime: fullPlayerState.currentTime,
            duration: fullPlayerState.duration,
            canSeek: fullPlayerState.canSeek,
            downloadProgress: fullPlayerState.downloadProgress,
            audioError: fullPlayerState.audioError,
            clearAudioError: () => undefined,
        }),
        usePlaybackProgress: () => ({
            isPlaying: fullPlayerState.isPlaying,
            isBuffering: fullPlayerState.isBuffering,
            currentTime: fullPlayerState.currentTime,
            duration: fullPlayerState.duration,
            canSeek: fullPlayerState.canSeek,
            downloadProgress: fullPlayerState.downloadProgress,
            audioError: fullPlayerState.audioError,
            clearAudioError: () => undefined,
        }),
    },
});

mock.module("@/lib/audio-controls-context", {
    namedExports: {
        useAudioControls: () => ({
            pause: () => undefined,
            resume: () => undefined,
            next: () => {
                fullPlayerCalls.next += 1;
            },
            previous: () => {
                fullPlayerCalls.previous += 1;
            },
            setPlayerMode: () => undefined,
            returnToPreviousMode: () => undefined,
            seek: () => undefined,
            setVolume: () => undefined,
            toggleMute: () => undefined,
            toggleShuffle: () => undefined,
            toggleRepeat: () => undefined,
            startVibeMode: async () => ({ success: false, trackCount: 0 }),
            stopVibeMode: () => undefined,
            setUpcoming,
            skipForward: (seconds: number = 30) => {
                fullPlayerCalls.skipForward.push(seconds);
            },
            skipBackward: (seconds: number = 30) => {
                fullPlayerCalls.skipBackward.push(seconds);
            },
        }),
    },
});

// ---------------------------------------------------------------------------
// OverlayPlayer-only mocks (compat useAudio() + its extra leaves)
// ---------------------------------------------------------------------------

const overlayState = {
    currentTrack: null as null | { id: string; duration?: number },
    currentAudiobook: null as null | { id: string; duration?: number },
    currentPodcast: {
        id: "pod-1",
        duration: 1800,
        progress: null as null | { currentTime: number },
    } as null | {
        id: string;
        duration?: number;
        progress?: { currentTime: number } | null;
    },
    playbackType: "podcast" as "track" | "audiobook" | "podcast" | null,
    isPlaying: false,
    isBuffering: false,
    currentTime: 60,
    canSeek: true,
    downloadProgress: null as number | null,
    isShuffle: false,
    repeatMode: "off" as "off" | "all" | "one",
    vibeMode: false,
    audioError: null as string | null,
    duration: 1800,
    queue: [{}],
    currentIndex: 0,
};

const overlayCalls = {
    resume: 0,
    pause: 0,
    skipBackward: [] as number[],
    skipForward: [] as number[],
    previous: 0,
    next: 0,
    returnToPreviousMode: 0,
};

mock.module("@/lib/tv-utils", { exports: { useIsTV: () => false } });
mock.module("@/lib/audio-context", {
    namedExports: {
        useAudioVolumeMode: () => ({ volume: 0.8, playerMode: "overlay" }),
        useAudioState: () => ({
            currentTrack: overlayState.currentTrack,
            currentAudiobook: overlayState.currentAudiobook,
            currentPodcast: overlayState.currentPodcast,
            playbackType: overlayState.playbackType,
            isShuffle: overlayState.isShuffle,
            repeatMode: overlayState.repeatMode,
            vibeMode: overlayState.vibeMode,
            queue: overlayState.queue,
            currentIndex: overlayState.currentIndex,
        }),
        usePlaybackStatus: () => ({
            isPlaying: overlayState.isPlaying,
            isBuffering: overlayState.isBuffering,
            canSeek: overlayState.canSeek,
            downloadProgress: overlayState.downloadProgress,
            audioError: overlayState.audioError,
            clearAudioError: () => undefined,
            duration: overlayState.duration,
        }),
        useAudioControls: () => ({
            pause: () => {
                overlayCalls.pause++;
            },
            resume: () => {
                overlayCalls.resume++;
            },
            next: () => {
                overlayCalls.next += 1;
            },
            previous: () => {
                overlayCalls.previous += 1;
            },
            returnToPreviousMode: () => {
                overlayCalls.returnToPreviousMode += 1;
            },
            seek: () => undefined,
            toggleShuffle: () => undefined,
            toggleRepeat: () => undefined,
            startVibeMode: async () => ({ success: false, trackCount: 0 }),
            stopVibeMode: () => undefined,
            playTrack: () => undefined,
            playQueueIndex: () => undefined,
            setUpcoming,
            removeFromQueue: () => undefined,
            clearQueue: () => undefined,
            skipForward: (seconds: number = 30) => {
                overlayCalls.skipForward.push(seconds);
            },
            skipBackward: (seconds: number = 30) => {
                overlayCalls.skipBackward.push(seconds);
            },
        }),
    },
});

mock.module("@/hooks/useLyrics", {
    namedExports: {
        useLyrics: () => ({ data: null, isLoading: false, isError: false }),
    },
});

// @tanstack/react-query is used for real (wrapped in a QueryClientProvider at
// mount time below), matching the established pattern in
// myLikedPlaylist.component.test.ts / playlistDetailProviderPlayability.component.test.ts
// rather than mocking the module — `--experimental-test-module-mocks` does not
// reliably intercept it. All 3 of OverlayPlayer's useQuery calls are gated by
// `enabled: isTabPanelVisible && activeTab === "related" && ...`, which stays
// false for the whole fixture below (activeTab defaults to "queue", the drawer
// never opens), so no query ever fetches.

mock.module("@/hooks/useMediaQuery", {
    namedExports: {
        useIsMobile: () => true,
        useIsTablet: () => false,
    },
});

mock.module("@/lib/api", {
    namedExports: {
        api: new Proxy(
            {},
            {
                get: (_, key) =>
                    key === "getRadioTracks"
                        ? getRadioTracks
                        : async () => null,
            },
        ),
    },
});

mock.module("@/components/ui/TidalBadge", {
    namedExports: { TidalBadge: () => null },
});
mock.module("@/components/ui/YouTubeBadge", {
    namedExports: { YouTubeBadge: () => null },
});

mock.module("@/lib/listen-together-context", {
    namedExports: {
        useListenTogether: () => ({
            isInGroup: false,
            isHost: false,
            syncSetTrack: () => undefined,
        }),
    },
});

mock.module("@/lib/storage-migration", {
    namedExports: {
        OVERLAY_ACTIVE_TAB_STORAGE_KEY: "overlay_active_tab",
        readMigratingStorageItem: () => null,
        writeMigratingStorageItem: () => undefined,
    },
});

mock.module("@/components/ui/PlaylistSelector", {
    namedExports: { PlaylistSelector: () => null },
});

mock.module("@/lib/logger", {
    namedExports: {
        frontendLogger: {
            error: () => undefined,
            warn: () => undefined,
            info: () => undefined,
            debug: () => undefined,
        },
    },
});

mock.module("@/lib/trackRef", {
    namedExports: {
        toAddToPlaylistRef: () => ({}),
        isRemoteTrack: () => false,
    },
});

mock.module("@/utils/artistRoute", {
    namedExports: { getArtistHref: () => null },
});

after(() => {
    try {
        GlobalRegistrator.unregister();
    } catch {
        // best-effort teardown
    }
});

beforeEach(() => {
    setUpcoming.mock.resetCalls();
    getRadioTracks.mock.resetCalls();
    overlayState.currentTrack = null;
    fullPlayerCalls.skipBackward.length = 0;
    fullPlayerCalls.skipForward.length = 0;
    fullPlayerCalls.previous = 0;
    fullPlayerCalls.next = 0;
    fullPlayerState.playbackType = "track";
    fullPlayerState.currentTrack = {
        id: "track-1",
        duration: 200,
        audioFeatures: null,
    };
    fullPlayerState.queue = [{ audioFeatures: null }];
    fullPlayerState.canSeek = true;

    overlayCalls.skipBackward.length = 0;
    overlayCalls.skipForward.length = 0;
    overlayCalls.previous = 0;
    overlayCalls.next = 0;
    overlayCalls.pause = 0;
    overlayCalls.resume = 0;
    overlayCalls.returnToPreviousMode = 0;
    overlayState.playbackType = "podcast";
    overlayState.currentPodcast = {
        id: "pod-1",
        duration: 1800,
        progress: null,
    };
    overlayState.queue = [{}];
    overlayState.canSeek = true;
});

async function mount(element: React.ReactElement) {
    const { createRoot } = await import("react-dom/client");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await React.act(async () => {
        root.render(element);
    });
    await React.act(async () => {
        await Promise.resolve();
    });
    return { container, root };
}

async function unmount(mounted: {
    container: HTMLDivElement;
    root: { unmount: () => void };
}) {
    await React.act(async () => {
        mounted.root.unmount();
    });
    mounted.container.remove();
}

function withQueryClient(element: React.ReactElement) {
    return React.createElement(
        QueryClientProvider,
        { client: new QueryClient() },
        element,
    );
}

// ---------------------------------------------------------------------------
// FullPlayer
// ---------------------------------------------------------------------------

test("FullPlayer renders Skip back/forward 15 seconds buttons alongside unchanged Previous/Next", async () => {
    const { FullPlayer } = await import("../../components/player/FullPlayer");
    const mounted = await mount(React.createElement(FullPlayer));

    const skipBack = mounted.container.querySelector(
        '[aria-label="Skip back 15 seconds"]',
    );
    const skipForward = mounted.container.querySelector(
        '[aria-label="Skip forward 15 seconds"]',
    );
    const previous = mounted.container.querySelector(
        '[aria-label="Previous track"]',
    );
    const next = mounted.container.querySelector('[aria-label="Next track"]');

    assert.ok(skipBack, "expected a 'Skip back 15 seconds' button");
    assert.ok(skipForward, "expected a 'Skip forward 15 seconds' button");
    assert.ok(previous, "Previous track button must still be present");
    assert.ok(next, "Next track button must still be present");

    await unmount(mounted);
});

test("FullPlayer: clicking 'Skip back 15 seconds' calls skipBackward(15)", async () => {
    const { FullPlayer } = await import("../../components/player/FullPlayer");
    const mounted = await mount(React.createElement(FullPlayer));

    const button = mounted.container.querySelector(
        '[aria-label="Skip back 15 seconds"]',
    ) as HTMLButtonElement | null;
    assert.ok(button, "expected a 'Skip back 15 seconds' button");

    await React.act(async () => {
        button!.click();
    });

    assert.deepEqual(fullPlayerCalls.skipBackward, [15]);
    assert.deepEqual(fullPlayerCalls.skipForward, []);

    await unmount(mounted);
});

test("FullPlayer: clicking 'Skip forward 15 seconds' calls skipForward(15)", async () => {
    const { FullPlayer } = await import("../../components/player/FullPlayer");
    const mounted = await mount(React.createElement(FullPlayer));

    const button = mounted.container.querySelector(
        '[aria-label="Skip forward 15 seconds"]',
    ) as HTMLButtonElement | null;
    assert.ok(button, "expected a 'Skip forward 15 seconds' button");

    await React.act(async () => {
        button!.click();
    });

    assert.deepEqual(fullPlayerCalls.skipForward, [15]);
    assert.deepEqual(fullPlayerCalls.skipBackward, []);

    await unmount(mounted);
});

test("FullPlayer preserves upcoming tracks when radio returns only the seed", async (t) => {
    const radioSuccess = t.mock.method(toast, "success", () => "fixture");
    const empty = t.mock.method(toast, "error", () => "fixture");
    Object.assign(fullPlayerState.currentTrack, {
        artist: { id: "a", name: "Artist" },
    });
    const { FullPlayer } = await import("../../components/player/FullPlayer");
    const mounted = await mount(React.createElement(FullPlayer));
    t.after(() => unmount(mounted));
    const radio = mounted.container.querySelector<HTMLButtonElement>(
        '[aria-label="Start Radio"]',
    );
    assert.ok(radio);
    await React.act(async () => radio.click());
    assert.deepEqual(getRadioTracks.mock.calls[0].arguments, ["artist", "a"]);
    assert.equal(setUpcoming.mock.callCount(), 0);
    assert.equal(radioSuccess.mock.callCount(), 0);
    assert.deepEqual(
        empty.mock.calls.map((call) => call.arguments[0]),
        ["Not enough similar music in your library for artist radio"],
    );
});

test("OverlayPlayer uses remote artist names and reports only accepted queue changes", async (t) => {
    const radioSuccess = t.mock.method(toast, "success", () => "fixture");
    overlayState.playbackType = "track";
    overlayState.currentPodcast = null;
    overlayState.currentTrack = Object.assign(
        {},
        fullPlayerState.currentTrack,
        {
            artist: { id: "remote", name: "Artist" },
            streamSource: "tidal",
        },
    );
    const { OverlayPlayer } =
        await import("../../components/player/OverlayPlayer");
    const mounted = await mount(
        withQueryClient(React.createElement(OverlayPlayer)),
    );
    t.after(() => unmount(mounted));
    const radio = mounted.container.querySelector<HTMLButtonElement>(
        '[aria-label="Start Radio"]',
    );
    assert.ok(radio);
    for (const accepted of [false, true]) {
        getRadioTracks.mock.mockImplementationOnce(async () => ({
            tracks: [{ id: "track-1" }, { id: "next" }],
        }));
        setUpcoming.mock.mockImplementationOnce(() => accepted);
        await React.act(async () => radio.click());
        assert.deepEqual(getRadioTracks.mock.calls.at(-1)?.arguments, [
            "artist-name",
            "Artist",
        ]);
        assert.deepEqual(setUpcoming.mock.calls.at(-1)?.arguments[0], [
            { id: "next" },
        ]);
        assert.equal(radioSuccess.mock.callCount(), Number(accepted));
    }
});

test("FullPlayer: Previous/Next buttons are unchanged (still call previous()/next())", async () => {
    const { FullPlayer } = await import("../../components/player/FullPlayer");
    const mounted = await mount(React.createElement(FullPlayer));

    const previous = mounted.container.querySelector(
        '[aria-label="Previous track"]',
    ) as HTMLButtonElement | null;
    const next = mounted.container.querySelector(
        '[aria-label="Next track"]',
    ) as HTMLButtonElement | null;
    assert.ok(previous);
    assert.ok(next);

    await React.act(async () => {
        previous!.click();
    });
    await React.act(async () => {
        next!.click();
    });

    assert.equal(fullPlayerCalls.previous, 1);
    assert.equal(fullPlayerCalls.next, 1);

    await unmount(mounted);
});

test("FullPlayer: skip buttons are disabled when no media is loaded", async () => {
    fullPlayerState.currentTrack =
        null as unknown as typeof fullPlayerState.currentTrack;
    fullPlayerState.playbackType = null;
    fullPlayerState.queue = [];

    const { FullPlayer } = await import("../../components/player/FullPlayer");
    const mounted = await mount(React.createElement(FullPlayer));

    const skipBack = mounted.container.querySelector(
        '[aria-label="Skip back 15 seconds"]',
    ) as HTMLButtonElement | null;
    const skipForward = mounted.container.querySelector(
        '[aria-label="Skip forward 15 seconds"]',
    ) as HTMLButtonElement | null;

    assert.ok(
        skipBack,
        "expected a 'Skip back 15 seconds' button even without media",
    );
    assert.ok(
        skipForward,
        "expected a 'Skip forward 15 seconds' button even without media",
    );
    assert.equal(skipBack!.disabled, true);
    assert.equal(skipForward!.disabled, true);

    await unmount(mounted);
});

test("FullPlayer: skip buttons are disabled and inert while canSeek is false; Previous/Next stay enabled", async () => {
    // The uncached-podcast window: media is loaded (hasMedia true) but the
    // playback provider has flipped canSeek false until caching completes.
    // The seek slider disables in this window — the skip buttons are seeks,
    // so they must too. Previous/Next are track switches, not seeks, and
    // must NOT be gated on canSeek.
    fullPlayerState.canSeek = false;

    const { FullPlayer } = await import("../../components/player/FullPlayer");
    const mounted = await mount(React.createElement(FullPlayer));

    const skipBack = mounted.container.querySelector(
        '[aria-label="Skip back 15 seconds"]',
    ) as HTMLButtonElement | null;
    const skipForward = mounted.container.querySelector(
        '[aria-label="Skip forward 15 seconds"]',
    ) as HTMLButtonElement | null;
    const previous = mounted.container.querySelector(
        '[aria-label="Previous track"]',
    ) as HTMLButtonElement | null;
    const next = mounted.container.querySelector(
        '[aria-label="Next track"]',
    ) as HTMLButtonElement | null;
    assert.ok(skipBack);
    assert.ok(skipForward);
    assert.equal(
        skipBack!.disabled,
        true,
        "skip-back must disable while !canSeek",
    );
    assert.equal(
        skipForward!.disabled,
        true,
        "skip-forward must disable while !canSeek",
    );
    assert.equal(
        previous!.disabled,
        false,
        "Previous is a track switch, not a seek — not gated on canSeek",
    );
    assert.equal(
        next!.disabled,
        false,
        "Next is a track switch, not a seek — not gated on canSeek",
    );

    await React.act(async () => {
        skipBack!.click();
    });
    await React.act(async () => {
        skipForward!.click();
    });

    assert.deepEqual(
        fullPlayerCalls.skipBackward,
        [],
        "clicking the disabled skip-back must fire nothing",
    );
    assert.deepEqual(
        fullPlayerCalls.skipForward,
        [],
        "clicking the disabled skip-forward must fire nothing",
    );

    await unmount(mounted);
});

// ---------------------------------------------------------------------------
// OverlayPlayer
// ---------------------------------------------------------------------------

async function mountOverlayKeys() {
    const { OverlayPlayer } =
        await import("../../components/player/OverlayPlayer");
    const { useKeyboardShortcuts } =
        await import("../../hooks/useKeyboardShortcuts");
    function WithGlobalKeys() {
        useKeyboardShortcuts();
        return React.createElement(OverlayPlayer);
    }
    return mount(withQueryClient(React.createElement(WithGlobalKeys)));
}

function key(target: Element, key: string, init: KeyboardEventInit = {}) {
    const event = new KeyboardEvent("keydown", {
        key,
        code: key === " " ? "Space" : key,
        bubbles: true,
        cancelable: true,
        ...init,
    });
    React.act(() => {
        target.dispatchEvent(event);
    });
    return event.defaultPrevented;
}

test("overlay Space keeps focused buttons, modifiers and consumed events independent of playback", async (t) => {
    const mounted = await mountOverlayKeys();
    t.after(() => unmount(mounted));
    const minimize = mounted.container.querySelector(
        '[aria-label="Minimize player"]',
    );
    assert.ok(minimize);
    assert.equal(key(minimize, " "), false);
    assert.equal(key(document.body, " ", { ctrlKey: true }), false);
    assert.equal(key(document.body, " ", { isComposing: true }), false);
    minimize.addEventListener("keydown", (event) => event.preventDefault(), {
        once: true,
    });
    key(minimize, "Escape");
    assert.equal(overlayCalls.returnToPreviousMode, 0);
    assert.equal(overlayCalls.resume, 0);
    assert.equal(key(document.body, " "), true);
    assert.equal(overlayCalls.resume, 1);
});

test("overlay queue navigation wins once and leaves the seek slider alone", async (t) => {
    const mounted = await mountOverlayKeys();
    t.after(() => unmount(mounted));
    const slider = mounted.container.querySelector('[role="slider"]');
    assert.ok(slider);
    key(slider, "ArrowLeft");
    key(slider, "ArrowRight");
    key(document.body, "ArrowLeft", { altKey: true });
    key(document.body, "ArrowRight", { metaKey: true });
    assert.equal(overlayCalls.next + overlayCalls.previous, 0);
    assert.equal(key(document.body, "ArrowRight"), true);
    assert.equal(key(document.body, "ArrowLeft"), true);
    assert.equal(overlayCalls.next, 1);
    assert.equal(overlayCalls.previous, 1);
    assert.deepEqual(overlayCalls.skipForward, []);
    assert.deepEqual(overlayCalls.skipBackward, []);
    assert.equal(key(document.body, "Escape"), true);
    assert.equal(overlayCalls.returnToPreviousMode, 1);
});

test("Escape from the seek slider minimizes unless a control consumed it", async (t) => {
    const mounted = await mountOverlayKeys();
    t.after(() => unmount(mounted));
    const slider = mounted.container.querySelector('[role="slider"]');
    assert.ok(slider);
    assert.equal(key(slider, "Escape", { altKey: true }), false);
    assert.equal(key(slider, "Escape"), true);
    assert.equal(overlayCalls.returnToPreviousMode, 1);
});

test("an exiting overlay gives horizontal keys back to global seeking", async (t) => {
    const { OverlayPlayer } =
        await import("../../components/player/OverlayPlayer");
    const { useKeyboardShortcuts } =
        await import("../../hooks/useKeyboardShortcuts");
    function FadingPlayer() {
        useKeyboardShortcuts();
        const [visible, setVisible] = React.useState(true);
        return React.createElement(
            React.Fragment,
            null,
            React.createElement("button", {
                id: "hide",
                onClick: () => setVisible(false),
            }),
            React.createElement(
                AnimatePresence,
                { initial: false },
                visible
                    ? React.createElement(
                          motion.div,
                          { key: "overlay", exit: { opacity: 0 } },
                          React.createElement(OverlayPlayer),
                      )
                    : null,
            ),
        );
    }
    const mounted = await mount(
        withQueryClient(React.createElement(FadingPlayer)),
    );
    t.after(() => unmount(mounted));
    const hide = mounted.container.querySelector<HTMLButtonElement>("#hide");
    assert.ok(hide);
    React.act(() => hide.click());
    assert.equal(key(document.body, "ArrowRight"), true);
    assert.deepEqual(overlayCalls.skipForward, [10]);
    assert.equal(overlayCalls.next, 0);
    assert.equal(key(document.body, "Escape"), false);
});

test("unmounting the player removes both shortcut handlers", async () => {
    const mounted = await mountOverlayKeys();
    await unmount(mounted);
    assert.equal(key(document.body, "Escape"), false);
    assert.equal(key(document.body, "ArrowRight"), false);
    assert.equal(overlayCalls.returnToPreviousMode + overlayCalls.next, 0);
    assert.deepEqual(overlayCalls.skipForward, []);
});

test("without an overlay queue horizontal shortcuts only seek", async (t) => {
    overlayState.queue = [];
    const mounted = await mountOverlayKeys();
    t.after(() => unmount(mounted));
    assert.equal(key(document.body, "ArrowRight"), true);
    assert.deepEqual(overlayCalls.skipForward, [10]);
    assert.equal(overlayCalls.next, 0);
});

test("OverlayPlayer renders Skip back/forward 15 seconds buttons for podcast playback", async () => {
    const { OverlayPlayer } =
        await import("../../components/player/OverlayPlayer");
    const mounted = await mount(
        withQueryClient(React.createElement(OverlayPlayer)),
    );

    const skipBack = mounted.container.querySelector(
        '[aria-label="Skip back 15 seconds"]',
    );
    const skipForward = mounted.container.querySelector(
        '[aria-label="Skip forward 15 seconds"]',
    );

    assert.ok(skipBack, "expected a 'Skip back 15 seconds' button");
    assert.ok(skipForward, "expected a 'Skip forward 15 seconds' button");

    await unmount(mounted);
});

test("OverlayPlayer on mobile shows a Minimize player button that closes the overlay (#909)", async () => {
    const { OverlayPlayer } =
        await import("../../components/player/OverlayPlayer");
    const mounted = await mount(
        withQueryClient(React.createElement(OverlayPlayer)),
    );

    const minimize = mounted.container.querySelector(
        'button[aria-label="Minimize player"]',
    ) as HTMLButtonElement | null;
    assert.ok(minimize, "expected a visible Minimize player button on mobile");

    await React.act(async () => {
        minimize.click();
    });
    assert.equal(overlayCalls.returnToPreviousMode, 1);

    await unmount(mounted);
});

test("OverlayPlayer header blocks browser pull-to-refresh on its swipe-down area (#909)", async () => {
    const { OverlayPlayer } =
        await import("../../components/player/OverlayPlayer");
    const mounted = await mount(
        withQueryClient(React.createElement(OverlayPlayer)),
    );

    const minimize = mounted.container.querySelector(
        'button[aria-label="Minimize player"]',
    );
    const header = minimize?.closest(".touch-none");
    assert.ok(
        header,
        "expected the swipe-down header to set touch-action: none",
    );

    await unmount(mounted);
});

test("OverlayPlayer: clicking 'Skip back 15 seconds' calls skipBackward(15)", async () => {
    const { OverlayPlayer } =
        await import("../../components/player/OverlayPlayer");
    const mounted = await mount(
        withQueryClient(React.createElement(OverlayPlayer)),
    );

    const button = mounted.container.querySelector(
        '[aria-label="Skip back 15 seconds"]',
    ) as HTMLButtonElement | null;
    assert.ok(button, "expected a 'Skip back 15 seconds' button");

    await React.act(async () => {
        button!.click();
    });

    assert.deepEqual(overlayCalls.skipBackward, [15]);
    assert.deepEqual(overlayCalls.skipForward, []);

    await unmount(mounted);
});

test("OverlayPlayer: clicking 'Skip forward 15 seconds' calls skipForward(15)", async () => {
    const { OverlayPlayer } =
        await import("../../components/player/OverlayPlayer");
    const mounted = await mount(
        withQueryClient(React.createElement(OverlayPlayer)),
    );

    const button = mounted.container.querySelector(
        '[aria-label="Skip forward 15 seconds"]',
    ) as HTMLButtonElement | null;
    assert.ok(button, "expected a 'Skip forward 15 seconds' button");

    await React.act(async () => {
        button!.click();
    });

    assert.deepEqual(overlayCalls.skipForward, [15]);
    assert.deepEqual(overlayCalls.skipBackward, []);

    await unmount(mounted);
});

test("OverlayPlayer: Previous/Next buttons are unchanged (still call previous()/next())", async () => {
    const { OverlayPlayer } =
        await import("../../components/player/OverlayPlayer");
    const mounted = await mount(
        withQueryClient(React.createElement(OverlayPlayer)),
    );

    const previous = mounted.container.querySelector(
        '[aria-label="Previous"]',
    ) as HTMLButtonElement | null;
    const next = mounted.container.querySelector(
        '[aria-label="Next"]',
    ) as HTMLButtonElement | null;
    assert.ok(previous);
    assert.ok(next);

    await React.act(async () => {
        previous!.click();
    });
    await React.act(async () => {
        next!.click();
    });

    assert.equal(overlayCalls.previous, 1);
    assert.equal(overlayCalls.next, 1);

    await unmount(mounted);
});

test("OverlayPlayer: skip buttons are disabled and inert while canSeek is false; Previous/Next stay enabled", async () => {
    // Same uncached-podcast window as the FullPlayer test: OverlayPlayer only
    // renders with media loaded, so the gate is canSeek alone.
    overlayState.canSeek = false;

    const { OverlayPlayer } =
        await import("../../components/player/OverlayPlayer");
    const mounted = await mount(
        withQueryClient(React.createElement(OverlayPlayer)),
    );

    const skipBack = mounted.container.querySelector(
        '[aria-label="Skip back 15 seconds"]',
    ) as HTMLButtonElement | null;
    const skipForward = mounted.container.querySelector(
        '[aria-label="Skip forward 15 seconds"]',
    ) as HTMLButtonElement | null;
    const previous = mounted.container.querySelector(
        '[aria-label="Previous"]',
    ) as HTMLButtonElement | null;
    const next = mounted.container.querySelector(
        '[aria-label="Next"]',
    ) as HTMLButtonElement | null;
    assert.ok(skipBack);
    assert.ok(skipForward);
    assert.equal(
        skipBack!.disabled,
        true,
        "skip-back must disable while !canSeek",
    );
    assert.equal(
        skipForward!.disabled,
        true,
        "skip-forward must disable while !canSeek",
    );
    assert.equal(
        previous!.disabled,
        false,
        "Previous is a track switch, not a seek — not gated on canSeek",
    );
    assert.equal(
        next!.disabled,
        false,
        "Next is a track switch, not a seek — not gated on canSeek",
    );

    await React.act(async () => {
        skipBack!.click();
    });
    await React.act(async () => {
        skipForward!.click();
    });

    assert.deepEqual(
        overlayCalls.skipBackward,
        [],
        "clicking the disabled skip-back must fire nothing",
    );
    assert.deepEqual(
        overlayCalls.skipForward,
        [],
        "clicking the disabled skip-forward must fire nothing",
    );

    await unmount(mounted);
});
