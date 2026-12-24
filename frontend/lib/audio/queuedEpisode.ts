import type { Episode, Podcast } from "@/features/podcast/types";
import { api } from "../api";
import type { EpisodeQueueItem } from "../queue-item";

const EPISODE_PROGRESS_LOOKUP_TIMEOUT_MS = 2000;

type EpisodeIds = Pick<EpisodeQueueItem, "podcastId" | "episodeId">;

async function readEpisodeProgress(item: EpisodeIds, signal: AbortSignal) {
    try {
        const show: Podcast = await api.getPodcast(item.podcastId, signal);
        return (
            show.episodes?.find((episode) => episode.id === item.episodeId)
                ?.progress ?? null
        );
    } catch {
        // Saved progress is optional. Playback works without it.
        return null;
    }
}

/** Resolve saved progress once, honoring play or pause until the lookup settles or times out. */
export function loadQueuedEpisode(
    item: EpisodeIds,
    apply: (progress: Episode["progress"] | null, play: boolean) => void,
) {
    const timer = setTimeout(
        () => finish(null),
        EPISODE_PROGRESS_LOOKUP_TIMEOUT_MS,
    );
    let active = true;
    // An own signal also keeps the read from joining an older, shared request.
    const controller = new AbortController();
    function cancel() {
        active = false;
        clearTimeout(timer);
        controller.abort();
    }
    const request = { playWhenReady: true, cancel };
    function finish(progress: Episode["progress"] | null) {
        if (!active) return;
        cancel();
        apply(progress, request.playWhenReady);
    }
    void readEpisodeProgress(item, controller.signal).then(finish);
    return request;
}
