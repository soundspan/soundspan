import type { ScrobbleKind } from "../../services/scrobbleTypes";
import { isPodcastEpisodeId, parseSubsonicId } from "../../utils/subsonicIds";

export interface SubsonicScrobbleEvent {
    trackId: string;
    kind: ScrobbleKind;
    listenedAt: Date;
}

function repeatedValue(values: string[], index: number): string | undefined {
    if (values.length === 0) return undefined;
    return values[Math.min(index, values.length - 1)];
}

function parsePlayedAt(rawTime: string | undefined, now: Date): Date {
    const milliseconds = rawTime ? Number.parseInt(rawTime, 10) : Number.NaN;
    return Number.isFinite(milliseconds) && milliseconds > 0
        ? new Date(milliseconds)
        : new Date(now.getTime());
}

/** Maps OpenSubsonic parallel query values into bounded forwarding events. */
export function mapSubsonicScrobbleEvents(
    trackIds: string[],
    submissionValues: string[],
    times: string[],
    now: Date,
): SubsonicScrobbleEvent[] {
    return trackIds.map((trackId, index) => {
        const submission = repeatedValue(submissionValues, index);
        const isSubmission = submission
            ? !["false", "0"].includes(submission.toLowerCase())
            : true;
        return {
            trackId,
            kind: isSubmission ? "scrobble" : "now_playing",
            listenedAt: parsePlayedAt(repeatedValue(times, index), now),
        };
    });
}

/** A scrobble request split into music events and podcast listens. */
export interface SubsonicScrobbleRequest {
    songs: SubsonicScrobbleEvent[];
    episodes: { episodeId: string; kind: ScrobbleKind }[];
}

/**
 * Pairs every ID with its time and submission value before splitting by type,
 * so a song never takes a value meant for an episode. Null means an invalid ID.
 */
export function mapSubsonicScrobbleRequest(
    rawIds: string[],
    submissionValues: string[],
    times: string[],
    now: Date,
): SubsonicScrobbleRequest | null {
    let items;
    try {
        items = rawIds.map((rawId) =>
            parseSubsonicId(
                rawId,
                isPodcastEpisodeId(rawId) ? "podcastEpisode" : "track",
            ),
        );
    } catch {
        return null;
    }
    const events = mapSubsonicScrobbleEvents(
        items.map(({ id }) => id),
        submissionValues,
        times,
        now,
    );
    const isEpisode = (index: number) => items[index].type === "podcastEpisode";
    return {
        songs: events.filter((_event, index) => !isEpisode(index)),
        episodes: events
            .filter((_event, index) => isEpisode(index))
            .map(({ trackId, kind }) => ({ episodeId: trackId, kind })),
    };
}
