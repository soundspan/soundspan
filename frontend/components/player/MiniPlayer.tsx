"use client";

import { useId } from "react";
import {
    useAudioControls,
    useAudioState,
    usePlaybackStatus,
} from "@/lib/audio-context";
import { usePlaybackProgress } from "@/lib/audio-playback-context";
import { useMediaInfo, type MediaInfo } from "@/hooks/useMediaInfo";
import { useStreamBitrate } from "@/hooks/useStreamBitrate";
import { useIsMobile, useIsTablet } from "@/hooks/useMediaQuery";
import Image from "next/image";
import { motion } from "framer-motion";
import {
    Play,
    Pause,
    SkipForward,
    Music as MusicIcon,
    Loader2,
    RefreshCw,
} from "lucide-react";
import { cn } from "@/utils/cn";
import { clampTime } from "@/utils/formatTime";
import { SyncBadge } from "@/components/player/SyncBadge";
import { TrackPreferenceButtons } from "@/components/player/TrackPreferenceButtons";
import { buildPreferenceMetadata } from "@/hooks/useTrackPreference";
import { PlaybackQualityBadgeWithStats } from "@/components/player/PlaybackQualityBadgeWithStats";

function useProgressDuration() {
    const { playbackType, currentTrack, currentPodcast, currentAudiobook } =
        useAudioState();
    const { duration } = usePlaybackStatus();
    if (playbackType === "podcast" && currentPodcast?.duration)
        return currentPodcast.duration;
    if (playbackType === "audiobook" && currentAudiobook?.duration)
        return currentAudiobook.duration;
    return (
        duration ||
        currentTrack?.duration ||
        currentAudiobook?.duration ||
        currentPodcast?.duration ||
        0
    );
}

function MiniProgress() {
    // Only the bar needs the ticking playback clock.
    const { currentTime } = usePlaybackProgress();
    const duration = useProgressDuration();
    const elapsed = clampTime(currentTime, duration);
    const progress = duration > 0 ? (elapsed / duration) * 100 : 0;
    return (
        <div className="relative h-[2px] w-full bg-white/10">
            <div
                className="h-full bg-brand-hover transition-all duration-150"
                style={{ width: `${progress}%` }}
            />
        </div>
    );
}

function Artwork({ coverUrl }: Pick<MediaInfo, "coverUrl">) {
    const { currentTrack, currentPodcast, currentAudiobook } = useAudioState();
    const id =
        currentTrack?.id ||
        currentAudiobook?.id ||
        currentPodcast?.id ||
        "default";
    return (
        <motion.div
            layoutId={`mobile-player-artwork-${id}`}
            transition={{ type: "spring", stiffness: 320, damping: 34 }}
            className="relative h-12 w-12 flex-shrink-0 overflow-hidden rounded-lg bg-black/30"
        >
            {coverUrl ? (
                <Image
                    src={coverUrl}
                    alt=""
                    fill
                    sizes="48px"
                    className="object-cover"
                    unoptimized
                />
            ) : (
                <div className="flex h-full w-full items-center justify-center">
                    <MusicIcon className="h-5 w-5 text-gray-400" />
                </div>
            )}
        </motion.div>
    );
}

function MediaBadges() {
    const { qualityBadge } = useStreamBitrate();
    return (
        <div className="relative z-20 inline-flex shrink-0 items-center gap-1.5 empty:hidden">
            {qualityBadge && (
                <PlaybackQualityBadgeWithStats
                    badge={qualityBadge}
                    size="mini"
                />
            )}
            <SyncBadge compact />
        </div>
    );
}

function MediaDetails({ media, id }: { media: MediaInfo; id: string }) {
    const { audioError } = usePlaybackStatus();
    return (
        <div className="min-w-0 flex-1">
            <p
                id={id}
                className={cn(
                    "truncate text-sm font-medium",
                    audioError ? "text-red-300" : "text-white",
                )}
            >
                {audioError ? "Playback Error" : media.title}
            </p>
            <div className="mt-0.5 flex items-center gap-1.5">
                <p
                    id={`${id}-subtitle`}
                    className={cn(
                        "truncate text-xs",
                        audioError ? "text-red-200/70" : "text-gray-300/80",
                    )}
                >
                    {audioError ? "Retry to reconnect" : media.subtitle}
                </p>
                {!audioError && <MediaBadges />}
            </div>
        </div>
    );
}

function OpenPlayer({ media }: { media: MediaInfo }) {
    const { setPlayerMode } = useAudioControls();
    const description = useId();
    return (
        <div className="relative flex min-w-0 flex-1 items-center gap-3">
            <button
                type="button"
                className="absolute inset-0 z-10 rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
                aria-label="Open full player"
                aria-describedby={`${description} ${description}-subtitle`}
                onClick={() => setPlayerMode("overlay")}
            />
            <Artwork coverUrl={media.coverUrl} />
            <MediaDetails id={description} media={media} />
        </div>
    );
}

function MiniPreference() {
    const { playbackType, currentTrack } = useAudioState();
    if (playbackType !== "track" || !currentTrack?.id) return null;
    return (
        <TrackPreferenceButtons
            trackId={currentTrack.id}
            mode="up-only"
            className="shrink-0"
            buttonSizeClassName="h-8 w-8"
            iconSizeClassName="h-4 w-4"
            metadata={buildPreferenceMetadata(currentTrack)}
        />
    );
}

function usePlayAction() {
    const { isPlaying, isBuffering, audioError, clearAudioError } =
        usePlaybackStatus();
    const { resume, pause } = useAudioControls();
    if (audioError) {
        return {
            label: "Retry playback",
            icon: <RefreshCw className="h-5 w-5" />,
            style: "bg-red-500 text-white hover:bg-red-400",
            run: () => {
                clearAudioError();
                resume();
            },
        };
    }
    if (isBuffering) {
        return {
            label: "Buffering...",
            icon: <Loader2 className="h-5 w-5 animate-spin" />,
            style: "bg-white/80 text-black",
            run: undefined,
        };
    }
    return {
        label: isPlaying ? "Pause" : "Play",
        icon: isPlaying ? (
            <Pause className="h-5 w-5" />
        ) : (
            <Play className="ml-0.5 h-5 w-5" />
        ),
        style: "bg-white text-black hover:scale-105",
        run: () => (isPlaying ? pause() : resume()),
    };
}

function MiniTransport() {
    const { next } = useAudioControls();
    const { label, run, icon, style } = usePlayAction();
    return (
        <div
            className="flex flex-shrink-0 items-center gap-1"
            role="group"
            aria-label="Playback controls"
        >
            <button
                type="button"
                onClick={run}
                className={cn(
                    "h-10 w-10 rounded-full transition shadow-md flex items-center justify-center",
                    style,
                )}
                aria-disabled={!run}
                aria-label={label}
                title={label}
            >
                {icon}
            </button>
            <button
                type="button"
                onClick={() => next()}
                className="h-8 w-8 rounded-full flex items-center justify-center text-white/70 hover:text-white transition-colors"
                aria-label="Next track"
                title="Next track"
            >
                <SkipForward className="h-4 w-4" />
            </button>
        </div>
    );
}

/** Mobile and tablet player with independent full-player and playback actions. */
export function MiniPlayer() {
    const isMobile = useIsMobile();
    const isTablet = useIsTablet();
    const media = useMediaInfo(100);
    if ((!isMobile && !isTablet) || !media.hasMedia) return null;

    return (
        <div
            className="fixed inset-x-0 z-50"
            style={{ bottom: "calc(56px + env(safe-area-inset-bottom, 0px))" }}
        >
            <div className="overflow-hidden border-t border-white/10 bg-black/95 backdrop-blur-sm">
                <MiniProgress />
                <div className="flex items-center gap-3 px-3 py-2.5">
                    <OpenPlayer media={media} />
                    <MiniPreference />
                    <MiniTransport />
                </div>
            </div>
        </div>
    );
}
