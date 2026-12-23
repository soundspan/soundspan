"use client";

import {
    createContext,
    useCallback,
    useContext,
    useState,
    useEffect,
    ReactNode,
    useMemo,
} from "react";
import { api } from "@/lib/api";
import type {
    CanonicalMediaProviderIdentity,
    CanonicalMediaSource,
    FederatedTrackPeer,
    RemoteMediaSource,
    UnifiedTrackSource,
} from "@soundspan/media-metadata-contract";
import { clearSavedPlayback } from "./playbackRestoration";
import { normalizeQueueIndex } from "./playback-state-reconciliation";
import {
    readMigratingStorageItem as readStorage,
    removeMigratingStorageItem,
    writeMigratingStorageItem,
    type MigratingStorageKey,
} from "@/lib/storage-migration";
import { createDebouncedStorageFlush } from "@/lib/playback-state-cadence";
import {
    type PlaybackStorageKeys,
    createPlaybackStorageKeys,
    PlaybackStorageContext,
    usePlaybackStorage,
} from "./playbackStorage";
import { resolveInitialAudioVolume } from "@/lib/audio-volume";
import { AudioVolumeModeContext } from "@/lib/audio-volume-mode-context";
import { normalizeQueueItems, type QueueItem } from "@/lib/queue-item";
import { frontendLogger as sharedFrontendLogger } from "@/lib/logger";

export { isAuthExpiryError } from "./playbackRestoration";

/** Player layout preference for this device. */
export type PlayerMode = "full" | "mini" | "overlay";

// Audio features for vibe mode visualization
export interface AudioFeatures {
    bpm?: number | null;
    energy?: number | null;
    valence?: number | null;
    arousal?: number | null;
    danceability?: number | null;
    keyScale?: string | null;
    instrumentalness?: number | null;
    // ML Mood predictions (Enhanced mode)
    moodHappy?: number | null;
    moodSad?: number | null;
    moodRelaxed?: number | null;
    moodAggressive?: number | null;
    moodParty?: number | null;
    moodAcoustic?: number | null;
    moodElectronic?: number | null;
    analysisMode?: string | null;
}

export interface Track {
    id: string;
    title: string;
    artist: { name: string; id?: string; mbid?: string };
    album: {
        title: string;
        coverArt?: string | null;
        id?: string;
        albumLoudnessLufs?: number | null;
        albumTruePeakDb?: number | null;
    };
    duration: number;
    filePath?: string | null;
    // Streaming source fields
    mediaSource?: CanonicalMediaSource;
    provider?: CanonicalMediaProviderIdentity;
    source?: UnifiedTrackSource;
    peer?: FederatedTrackPeer;
    streamSource?: RemoteMediaSource;
    tidalTrackId?: number;
    youtubeVideoId?: string;
    /** Audio container reported by /api/youtube/info for youtube-direct tracks. */
    youtubeAudioFormat?: "mp4" | "webm";
    // Metadata override fields
    displayTitle?: string | null;
    displayTrackNo?: number | null;
    hasUserOverrides?: boolean;
    streamBitrate?: number;
    // EBU R128 loudness measurements for playback normalization (#526).
    // Album values ride each track so album-mode gain needs no extra fetch.
    loudnessLufs?: number | null;
    truePeakDb?: number | null;
    albumLoudnessLufs?: number | null;
    albumTruePeakDb?: number | null;
    // Audio features for vibe mode visualization
    audioFeatures?: AudioFeatures | null;
}

/** Minimal audiobook state retained by the shared playback context. */
export interface Audiobook {
    id: string;
    title: string;
    author: string;
    narrator?: string | null;
    coverUrl: string | null;
    duration: number;
    progress?: {
        currentTime: number;
        progress: number;
        isFinished: boolean;
        lastPlayedAt: Date | string;
    } | null;
}

export interface Podcast {
    id: string; // Format: "podcastId:episodeId"
    title: string;
    podcastTitle: string;
    coverUrl: string | null;
    duration: number;
    progress?: {
        currentTime: number;
        progress: number;
        isFinished: boolean;
        lastPlayedAt: Date;
    } | null;
}

type SetStateAction<T> = T | ((prev: T) => T);

interface AudioStateContextType {
    // Media state
    currentTrack: Track | null;
    currentAudiobook: Audiobook | null;
    currentPodcast: Podcast | null;
    playbackType: "track" | "audiobook" | "podcast" | null;

    // Queue state (unified mixed-media queue: tracks + podcast episodes)
    queue: QueueItem[];
    currentIndex: number;
    /** Changes each time a queue entry is selected to play, even the same song. */
    playOccurrence: number;
    isShuffle: boolean;
    repeatMode: "off" | "one" | "all";
    isRepeat: boolean;
    shuffleIndices: number[];

    // UI state

    // Vibe mode state
    vibeMode: boolean;
    vibeSourceFeatures: AudioFeatures | null;
    vibeQueueIds: string[];

    // Internal state
    isHydrated: boolean;
    lastServerSync: Date | null;
    repeatOneCount: number;

    // State setters (for controls context)
    setCurrentTrack: (track: SetStateAction<Track | null>) => void;
    setCurrentAudiobook: (audiobook: SetStateAction<Audiobook | null>) => void;
    setCurrentPodcast: (podcast: SetStateAction<Podcast | null>) => void;
    setPlaybackType: (
        type: SetStateAction<"track" | "audiobook" | "podcast" | null>,
    ) => void;
    setQueue: (queue: SetStateAction<QueueItem[]>) => void;
    /** Follow the playing entry after a queue edit. */
    setCurrentIndex: (index: SetStateAction<number>) => void;
    /** Select a queue entry to play. This starts a new occurrence. */
    selectQueueIndex: (index: number) => void;
    setIsShuffle: (shuffle: SetStateAction<boolean>) => void;
    setRepeatMode: (mode: SetStateAction<"off" | "one" | "all">) => void;
    setShuffleIndices: (indices: SetStateAction<number[]>) => void;
    setLastServerSync: (date: SetStateAction<Date | null>) => void;
    setRepeatOneCount: (count: SetStateAction<number>) => void;
    setVibeMode: (mode: SetStateAction<boolean>) => void;
    setVibeSourceFeatures: (
        features: SetStateAction<AudioFeatures | null>,
    ) => void;
    setVibeQueueIds: (ids: SetStateAction<string[]>) => void;
}

const AudioStateContext = createContext<AudioStateContextType | undefined>(
    undefined,
);

function readJson(key: MigratingStorageKey | null): unknown {
    const raw = readStorage(key);
    if (!raw) return null;
    try {
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

function readMedia<T extends Track | Audiobook | Podcast>(
    key: MigratingStorageKey | null,
): T | null {
    const item = readJson(key);
    if (
        !item ||
        typeof item !== "object" ||
        !("id" in item) ||
        typeof item.id !== "string" ||
        !item.id.trim()
    )
        return null;
    if (!("title" in item) || typeof item.title !== "string") return null;
    return item as T;
}

/** Remount the entire player when the authenticated account changes. */
export function AudioStateProvider({
    children,
    userId,
}: {
    children?: ReactNode;
    userId?: string;
}) {
    const storage = useMemo(() => {
        const keys = createPlaybackStorageKeys(userId);
        const isCurrent = keys.QUEUE ? api.captureSession() : () => false;
        return {
            keys,
            isCurrent,
            clearRemote: () => clearSavedPlayback(isCurrent),
        };
    }, [userId]);
    return (
        <PlaybackStorageContext.Provider key={userId} value={storage}>
            <AudioStateStore>{children}</AudioStateStore>
        </PlaybackStorageContext.Provider>
    );
}

function useCurrentMedia(keys: PlaybackStorageKeys) {
    const [currentTrack, setCurrentTrack] = useState(() =>
        readMedia<Track>(keys.CURRENT_TRACK),
    );
    const [currentAudiobook, setCurrentAudiobook] = useState(() =>
        readMedia<Audiobook>(keys.CURRENT_AUDIOBOOK),
    );
    const [currentPodcast, setCurrentPodcast] = useState(() =>
        readMedia<Podcast>(keys.CURRENT_PODCAST),
    );
    const [playbackType, setPlaybackType] = useState<
        AudioStateContextType["playbackType"]
    >(() => {
        const type = readStorage(keys.PLAYBACK_TYPE);
        if (
            (type === "track" && currentTrack) ||
            (type === "audiobook" && currentAudiobook) ||
            (type === "podcast" && currentPodcast)
        )
            return type;
        return null;
    });
    return useMemo(
        () => ({
            currentTrack,
            setCurrentTrack,
            currentAudiobook,
            setCurrentAudiobook,
            currentPodcast,
            setCurrentPodcast,
            playbackType,
            setPlaybackType,
        }),
        [currentTrack, currentAudiobook, currentPodcast, playbackType],
    );
}

function useStoredQueue(keys: PlaybackStorageKeys) {
    const [queue, setQueue] = useState(() =>
        normalizeQueueItems(readJson(keys.QUEUE)),
    );
    const [currentIndex, setCurrentIndex] = useState(() =>
        normalizeQueueIndex(readStorage(keys.CURRENT_INDEX), queue.length),
    );
    const [playOccurrence, setPlayOccurrence] = useState(0);
    const selectQueueIndex = useCallback((index: number) => {
        setCurrentIndex(index);
        setPlayOccurrence((previous) => previous + 1);
    }, []);
    const [isShuffle, setIsShuffle] = useState(
        () => readStorage(keys.IS_SHUFFLE) === "true",
    );
    return useMemo(
        () => ({
            queue,
            setQueue,
            currentIndex,
            setCurrentIndex,
            playOccurrence,
            selectQueueIndex,
            isShuffle,
            setIsShuffle,
        }),
        [queue, currentIndex, playOccurrence, selectQueueIndex, isShuffle],
    );
}

/** Accepts a saved shuffle order only when it covers the restored queue. */
function readShuffleIndices(
    keys: PlaybackStorageKeys,
    queueLength: number,
): number[] {
    const saved = readJson(keys.SHUFFLE_INDICES);
    if (!Array.isArray(saved) || saved.length !== queueLength) return [];
    const isComplete = Array.from(
        { length: queueLength },
        (_, index) => index,
    ).every((index) => saved.includes(index));
    return isComplete ? saved : [];
}

function usePlayerModes(keys: PlaybackStorageKeys, queueLength: number) {
    const [shuffleIndices, setShuffleIndices] = useState<number[]>(() =>
        readShuffleIndices(keys, queueLength),
    );
    const [repeatMode, setRepeatMode] = useState<"off" | "one" | "all">(() => {
        const mode = readStorage(keys.REPEAT_MODE);
        return mode === "one" || mode === "all" ? mode : "off";
    });
    const [repeatOneCount, setRepeatOneCount] = useState(0);
    const [vibeMode, setVibeMode] = useState(false);
    const [vibeSourceFeatures, setVibeSourceFeatures] =
        useState<AudioFeatures | null>(null);
    const [vibeQueueIds, setVibeQueueIds] = useState<string[]>([]);
    useEffect(
        () => writeMigratingStorageItem(keys.REPEAT_MODE, repeatMode),
        [repeatMode, keys],
    );
    useEffect(
        () =>
            writeMigratingStorageItem(
                keys.SHUFFLE_INDICES,
                JSON.stringify(shuffleIndices),
            ),
        [shuffleIndices, keys],
    );
    return useMemo(
        () => ({
            shuffleIndices,
            setShuffleIndices,
            repeatMode,
            setRepeatMode,
            isRepeat: repeatMode !== "off",
            repeatOneCount,
            setRepeatOneCount,
            vibeMode,
            setVibeMode,
            vibeSourceFeatures,
            setVibeSourceFeatures,
            vibeQueueIds,
            setVibeQueueIds,
        }),
        [
            shuffleIndices,
            repeatMode,
            repeatOneCount,
            vibeMode,
            vibeSourceFeatures,
            vibeQueueIds,
        ],
    );
}

function useDeviceOutput(keys: PlaybackStorageKeys) {
    const [playerMode, setPlayerMode] = useState<PlayerMode>(() => {
        const mode = readStorage(keys.PLAYER_MODE);
        return mode === "mini" || mode === "overlay" ? mode : "full";
    });
    const [previousPlayerMode, setPreviousPlayerMode] =
        useState<PlayerMode>("full");
    const [volume, setVolume] = useState(() =>
        resolveInitialAudioVolume(readStorage(keys.VOLUME)),
    );
    const [isMuted, setIsMuted] = useState(
        () => readStorage(keys.IS_MUTED) === "true",
    );
    useEffect(() => {
        writeMigratingStorageItem(keys.PLAYER_MODE, playerMode);
        writeMigratingStorageItem(keys.VOLUME, String(volume));
        writeMigratingStorageItem(keys.IS_MUTED, String(isMuted));
    }, [keys, playerMode, volume, isMuted]);
    return useMemo(
        () => ({
            volume,
            isMuted,
            playerMode,
            previousPlayerMode,
            setVolume,
            setIsMuted,
            setPlayerMode,
            setPreviousPlayerMode,
        }),
        [volume, isMuted, playerMode, previousPlayerMode],
    );
}

function saveSelectionItem(
    key: MigratingStorageKey | null,
    value: Track | Podcast | Audiobook | string | null,
) {
    if (value === null) removeMigratingStorageItem(key);
    else
        writeMigratingStorageItem(
            key,
            typeof value === "string" ? value : JSON.stringify(value),
        );
}

function useStoredSelection(
    keys: PlaybackStorageKeys,
    media: ReturnType<typeof useCurrentMedia>,
    list: ReturnType<typeof useStoredQueue>,
) {
    const [writer] = useState(() => createDebouncedStorageFlush(300));
    useEffect(() => {
        if (!keys.QUEUE) return;
        writer.schedule(() => {
            try {
                saveSelectionItem(keys.CURRENT_TRACK, media.currentTrack);
                saveSelectionItem(
                    keys.CURRENT_AUDIOBOOK,
                    media.currentAudiobook,
                );
                saveSelectionItem(keys.CURRENT_PODCAST, media.currentPodcast);
                saveSelectionItem(keys.PLAYBACK_TYPE, media.playbackType);
                writeMigratingStorageItem(
                    keys.QUEUE,
                    JSON.stringify(list.queue),
                );
                writeMigratingStorageItem(
                    keys.CURRENT_INDEX,
                    String(list.currentIndex),
                );
                writeMigratingStorageItem(
                    keys.IS_SHUFFLE,
                    String(list.isShuffle),
                );
            } catch {
                sharedFrontendLogger
                    .child("AudioState")
                    .warn("Unable to serialize playback selection");
            }
        });
    }, [keys, writer, media, list]);
    useEffect(() => {
        window.addEventListener("pagehide", writer.flush);
        return () => {
            window.removeEventListener("pagehide", writer.flush);
            writer.flush();
        };
    }, [writer]);
}

function AudioStateStore({ children }: { children: ReactNode }) {
    const { keys } = usePlaybackStorage();
    const media = useCurrentMedia(keys);
    const list = useStoredQueue(keys);
    const modes = usePlayerModes(keys, list.queue.length);
    const volumeModeValue = useDeviceOutput(keys);
    const [isHydrated] = useState(() => typeof window !== "undefined");
    const [lastServerSync, setLastServerSync] = useState<Date | null>(null);
    const value = useMemo(
        () => ({
            ...media,
            ...list,
            ...modes,
            isHydrated,
            lastServerSync,
            setLastServerSync,
        }),
        [media, list, modes, isHydrated, lastServerSync],
    );
    useStoredSelection(keys, media, list);
    return (
        <AudioStateContext.Provider value={value}>
            <AudioVolumeModeContext.Provider value={volumeModeValue}>
                {children}
            </AudioVolumeModeContext.Provider>
        </AudioStateContext.Provider>
    );
}

/** Read the active listener's selected media and queue. */
export function useAudioState() {
    const context = useContext(AudioStateContext);
    if (!context) {
        throw new Error("useAudioState must be used within AudioStateProvider");
    }
    return context;
}
