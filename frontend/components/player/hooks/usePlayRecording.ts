import { useEffect } from "react";
import type { Track } from "@/lib/audio-state-context";
import type { AudioEngineEventHandler } from "@/lib/audio-engine/types";
import {
    audioEngine,
    orchestratorLogger,
} from "@/lib/audio-engine/audioPlaybackOrchestratorRuntime";
import { playTracker } from "@/lib/audio/playTrackerRuntime";
import { toAddToPlaylistRef, type AddToPlaylistRef } from "@/lib/trackRef";
import type { PlaybackOrchestratorRefs } from "./usePlaybackOrchestratorRefs";

interface UsePlayRecordingOptions {
    refs: PlaybackOrchestratorRefs;
    playbackType: "track" | "audiobook" | "podcast" | null;
    currentTrack: Track | null;
    playOccurrence: number;
}

/**
 * Names the played track the same way the stream URL does: provider tracks by
 * provider id, everything else (library and peer tracks) by library id.
 */
function toPlayedTrack(track: Track): AddToPlaylistRef | null {
    const isProviderStream =
        (track.streamSource === "tidal" && track.tidalTrackId) ||
        ((track.streamSource === "youtube" ||
            track.streamSource === "youtube-direct") &&
            track.youtubeVideoId);
    if (!isProviderStream) return { trackId: track.id };
    try {
        return toAddToPlaylistRef(track);
    } catch {
        orchestratorLogger.warn("Play has no usable track metadata", {
            streamSource: track.streamSource,
        });
        return null;
    }
}

/** Prefers the engine, because metadata stores 30.8 seconds as 30. */
function knownDuration(track: Track | null): number | null {
    return (
        [audioEngine.getDuration(), track?.duration].find(
            (value) =>
                value !== undefined && Number.isFinite(value) && value > 0,
        ) ?? null
    );
}

/** Reports a track end that the player accepted as real. */
export function reportTrackEnd(track: Track | null): void {
    playTracker.observe({
        type: "ended",
        atMs: Date.now(),
        durationSec: knownDuration(track),
    });
}

/**
 * Records each heard music play once. Podcasts and audiobooks are excluded.
 * The orchestrator reports ends itself, because it rejects stale and duplicate
 * end events.
 */
export function usePlayRecording({
    refs,
    playbackType,
    currentTrack,
    playOccurrence,
}: UsePlayRecordingOptions): void {
    const { currentTrackRef, isLoadingRef, activeEngineTrackIdRef } = refs;

    useEffect(() => {
        const track =
            playbackType === "track" && currentTrack
                ? toPlayedTrack(currentTrack)
                : null;
        playTracker.select(
            track && currentTrack
                ? {
                      trackId: currentTrack.id,
                      occurrence: playOccurrence,
                      track,
                  }
                : null,
        );
    }, [playbackType, currentTrack, playOccurrence]);

    useEffect(() => {
        const onPosition: AudioEngineEventHandler<"timeupdate"> = (payload) => {
            const track = currentTrackRef.current;
            // During a source switch the engine can still report the old track.
            if (
                !track ||
                isLoadingRef.current ||
                activeEngineTrackIdRef.current !== track.id ||
                !audioEngine.isPlaying()
            ) {
                return;
            }
            playTracker.observe({
                type: "position",
                positionSec: payload.timeSec,
                atMs: Date.now(),
                durationSec: knownDuration(track),
            });
        };
        const onPause = () => playTracker.observe({ type: "paused" });
        const onSeek: AudioEngineEventHandler<"seek"> = (payload) =>
            playTracker.observe({
                type: "seeked",
                positionSec: payload.timeSec,
            });

        audioEngine.on("timeupdate", onPosition);
        audioEngine.on("pause", onPause);
        audioEngine.on("seek", onSeek);
        return () => {
            audioEngine.off("timeupdate", onPosition);
            audioEngine.off("pause", onPause);
            audioEngine.off("seek", onSeek);
            playTracker.select(null);
        };
    }, [currentTrackRef, isLoadingRef, activeEngineTrackIdRef]);
}
