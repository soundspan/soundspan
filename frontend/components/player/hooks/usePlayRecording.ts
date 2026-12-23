import { useCallback, useEffect } from "react";
import type { Track } from "@/lib/audio-state-context";
import type { AudioEngineEventHandler } from "@/lib/audio-engine/types";
import {
    audioEngine,
    orchestratorLogger,
} from "@/lib/audio-engine/audioPlaybackOrchestratorRuntime";
import type { PlaySessionEvent } from "@/lib/audio/playSession";
import type { PlaySelection } from "@/lib/audio/playTracker";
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

function toSelection(
    track: Track | null,
    occurrence: number,
): PlaySelection | null {
    const playedTrack = track && toPlayedTrack(track);
    if (!track || !playedTrack) return null;
    return {
        trackId: track.id,
        occurrence,
        track: playedTrack,
        durationSec: positive(track.duration),
    };
}

function positive(value: number | undefined): number | null {
    return value !== undefined && Number.isFinite(value) && value > 0
        ? value
        : null;
}

/** Prefers the engine, because metadata stores 30.8 seconds as 30. */
function timing() {
    return {
        atMs: Date.now(),
        durationSec:
            positive(audioEngine.getDuration()) ??
            playTracker.current()?.durationSec ??
            null,
    };
}

/** Reports a track end that the player accepted as real. */
export function reportTrackEnd(): void {
    playTracker.observe({ type: "ended", ...timing() });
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
    const { isLoadingRef, activeEngineTrackIdRef } = refs;

    // The engine holds the selected source, not one that is loading or gone.
    const isAudible = useCallback(
        () =>
            !isLoadingRef.current &&
            activeEngineTrackIdRef.current !== null &&
            activeEngineTrackIdRef.current === playTracker.current()?.trackId,
        [isLoadingRef, activeEngineTrackIdRef],
    );
    /** The one sample taken whenever the trusted position is given up. */
    const sampleLeft = useCallback(
        (): PlaySessionEvent => ({
            type: "left",
            positionSec: isAudible()
                ? audioEngine.getActualCurrentTime()
                : null,
            ...timing(),
        }),
        [isAudible],
    );

    const observePosition = useCallback(
        (positionSec: number) => {
            if (!isAudible() || !audioEngine.isPlaying()) return;
            playTracker.observe({ type: "position", positionSec, ...timing() });
        },
        [isAudible],
    );

    // Runs before the load effect, so the engine still holds the old source.
    useEffect(() => {
        playTracker.select(
            toSelection(
                playbackType === "track" ? currentTrack : null,
                playOccurrence,
            ),
            sampleLeft,
        );
        // Selecting the playing song again keeps its source, so no start follows.
        observePosition(audioEngine.getActualCurrentTime());
    }, [
        playbackType,
        currentTrack,
        playOccurrence,
        sampleLeft,
        observePosition,
    ]);

    useEffect(() => {
        const onPosition: AudioEngineEventHandler<"timeupdate"> = (payload) =>
            observePosition(payload.timeSec);
        // No progress may follow a start or resume while the screen is locked.
        const onPlay = () =>
            observePosition(audioEngine.getActualCurrentTime());
        // Howler pauses HTML audio inside a seek and resumes it later without a
        // play event. Playback therefore goes on through any number of seeks
        // until a real pause or a new source.
        let continuesAfterSeek = false;
        const onLeave = () => {
            continuesAfterSeek ||= audioEngine.isPlaying();
            playTracker.observe(sampleLeft());
        };
        const onPause = () => {
            continuesAfterSeek = false;
            playTracker.observe(sampleLeft());
        };
        const onLoad = () => {
            continuesAfterSeek = false;
        };
        const onSeek: AudioEngineEventHandler<"seek"> = (payload) =>
            playTracker.observe({
                type: "seeked",
                positionSec: payload.timeSec,
                atMs: Date.now(),
                isPlaying: isAudible() && continuesAfterSeek,
            });

        audioEngine.on("timeupdate", onPosition);
        audioEngine.on("load", onLoad);
        audioEngine.on("play", onPlay);
        audioEngine.on("pause", onPause);
        audioEngine.on("positionleave", onLeave);
        audioEngine.on("seek", onSeek);
        return () => {
            audioEngine.off("timeupdate", onPosition);
            audioEngine.off("load", onLoad);
            audioEngine.off("play", onPlay);
            audioEngine.off("pause", onPause);
            audioEngine.off("positionleave", onLeave);
            audioEngine.off("seek", onSeek);
            playTracker.select(null, sampleLeft);
        };
    }, [isAudible, sampleLeft, observePosition]);
}
