import type { api } from "@/lib/api";
import type { useAudioState } from "@/lib/audio-state-context";
import type { PlaybackStreamProfile } from "@/lib/audio-playback-context";
import { FORMAT_TO_CODEC } from "@/lib/audio-engine/audioPlaybackOrchestratorConstants";
import {
    resolveDirectTrackSourceType,
    selectTrackStream,
} from "@/lib/audio-engine/audioPlaybackTrackPolicy";
import { resolveTrackFormatHint } from "./audioPlaybackOrchestratorPolicy";

type StreamUrls = Parameters<typeof selectTrackStream>[2] &
    Pick<typeof api, "getAudiobookStreamUrl" | "getPodcastEpisodeStreamUrl">;

type LoadSelection = Pick<
    ReturnType<typeof useAudioState>,
    "playbackType" | "currentTrack" | "currentPodcast" | "currentAudiobook"
>;

interface PlaybackLoadSource {
    url: string;
    format: string | undefined;
    startTime: number;
    profile: PlaybackStreamProfile | null;
}

/** Keeps the transient playback URL separate from the shareable load profile. */
export function selectPlaybackLoadSource(
    selection: LoadSelection,
    urls: StreamUrls,
    youtubeLinked: boolean,
    trackStart: number,
): PlaybackLoadSource | null {
    const { playbackType, currentTrack, currentAudiobook, currentPodcast } =
        selection;
    const format = resolveTrackFormatHint(currentTrack);
    if (playbackType === "track" && currentTrack) {
        const { url, youtube } = selectTrackStream(
            currentTrack,
            youtubeLinked,
            urls,
        );
        return {
            url,
            format,
            startTime: trackStart,
            profile: {
                mode: "direct",
                trackId: currentTrack.id,
                sourceType: resolveDirectTrackSourceType(currentTrack),
                ...(youtube ? { youtube } : {}),
                codec: (format ? FORMAT_TO_CODEC[format] : null) ?? null,
                bitrateKbps: null,
            },
        };
    }
    if (playbackType === "audiobook" && currentAudiobook) {
        return {
            url: urls.getAudiobookStreamUrl(currentAudiobook.id),
            format,
            startTime: currentAudiobook.progress?.currentTime || 0,
            profile: null,
        };
    }
    if (playbackType === "podcast" && currentPodcast) {
        const [podcastId, episodeId] = currentPodcast.id.split(":");
        return {
            url: urls.getPodcastEpisodeStreamUrl(podcastId, episodeId),
            format,
            startTime: currentPodcast.progress?.currentTime || 0,
            profile: null,
        };
    }
    return null;
}
