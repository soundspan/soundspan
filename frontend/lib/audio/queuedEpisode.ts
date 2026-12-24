import type { Episode, Podcast } from "@/features/podcast/types";
import { api } from "../api";
import type { EpisodeQueueItem } from "../queue-item";

const EPISODE_PROGRESS_LOOKUP_TIMEOUT_MS = 2000;

/** Read an episode's saved progress. Null means none, or a failed lookup. */
export async function readEpisodeProgress(
    item: Pick<EpisodeQueueItem, "podcastId" | "episodeId">,
) {
    try {
        const show: Podcast = await api.getPodcast(item.podcastId);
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
    item: EpisodeQueueItem,
    apply: (progress: Episode["progress"] | null, play: boolean) => void,
) {
    const timer = setTimeout(
        () => finish(null),
        EPISODE_PROGRESS_LOOKUP_TIMEOUT_MS,
    );
    let active = true;
    function cancel() {
        active = false;
        clearTimeout(timer);
    }
    const request = { playWhenReady: true, cancel };
    function finish(progress: Episode["progress"] | null) {
        if (!active) return;
        cancel();
        apply(progress, request.playWhenReady);
    }
    void readEpisodeProgress(item).then(finish);
    return request;
}
