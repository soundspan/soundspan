import { Prisma } from "@prisma/client";
import {
    episodeFileSuffix,
    episodePlaybackType,
} from "../../services/podcastEnclosurePolicy";
import { htmlToPlainText } from "../../utils/plainText";
import { toSubsonicId } from "../../utils/subsonicIds";

const MAX_DESCRIPTION_LENGTH = 1_000;

/** Limit shows and episodes to the listener's current subscriptions. */
export function subscribedBy(userId: string) {
    return {
        subscriptions: { some: { userId } },
    } satisfies Prisma.PodcastWhereInput;
}

const artSelect = { imageUrl: true, localCoverPath: true } as const;

/** Show fields for a channel element. */
export const channelSelect = {
    id: true,
    title: true,
    author: true,
    description: true,
    feedUrl: true,
    ...artSelect,
} satisfies Prisma.PodcastSelect;

/** Episode fields with only this listener's progress. */
export function episodeSelect(userId: string) {
    return {
        id: true,
        title: true,
        description: true,
        duration: true,
        publishedAt: true,
        createdAt: true,
        fileSize: true,
        mimeType: true,
        ...artSelect,
        progress: {
            where: { userId },
            select: { currentTime: true, isFinished: true },
        },
    } satisfies Prisma.PodcastEpisodeSelect;
}

/** Show fields that every episode element repeats. */
export const episodeShowSelect = {
    id: true,
    title: true,
    author: true,
    ...artSelect,
} satisfies Prisma.PodcastSelect;

type ChannelRecord = Prisma.PodcastGetPayload<{ select: typeof channelSelect }>;
type EpisodeRecord = Prisma.PodcastEpisodeGetPayload<{
    select: ReturnType<typeof episodeSelect>;
}>;
type EpisodeShow = Prisma.PodcastGetPayload<{
    select: typeof episodeShowSelect;
}>;

/** Stored art for a show or an episode. */
export interface PodcastArt {
    imageUrl: string | null;
    localCoverPath: string | null;
}

function hasArt(art: PodcastArt): boolean {
    return Boolean(art.localCoverPath || art.imageUrl);
}

/** Feeds often repeat the show image on each episode. That is not separate episode art. */
export function hasOwnEpisodeArt(
    episode: PodcastArt,
    show: PodcastArt,
): boolean {
    return Boolean(
        episode.localCoverPath ||
        (episode.imageUrl && episode.imageUrl !== show.imageUrl),
    );
}

function episodeCoverId(episode: EpisodeRecord, show: EpisodeShow) {
    if (hasOwnEpisodeArt(episode, show))
        return toSubsonicId("podcastEpisode", episode.id);
    return hasArt(show) ? toSubsonicId("podcast", show.id) : undefined;
}

function plainDescription(value: string | null): string | undefined {
    if (!value) return undefined;
    return htmlToPlainText(value, MAX_DESCRIPTION_LENGTH) || undefined;
}

/** A present value is a bookmark to some clients, even 0. Omit it unless a position is saved. */
function bookmarkPosition(episode: EpisodeRecord): number | undefined {
    const progress = episode.progress[0];
    if (!progress || progress.isFinished) return undefined;
    const position = Math.round(progress.currentTime * 1000);
    return position > 0 ? position : undefined;
}

function withoutMissing(
    fields: Record<string, unknown>,
): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(fields).filter(
            ([, value]) => value !== undefined && value !== null,
        ),
    );
}

/** Build an episode element. Clients stream by streamId and bookmark by id, so both match. */
export function formatPodcastEpisode(
    episode: EpisodeRecord,
    show: EpisodeShow,
): Record<string, unknown> {
    const id = toSubsonicId("podcastEpisode", episode.id);
    const channelId = toSubsonicId("podcast", show.id);
    return withoutMissing({
        id,
        streamId: id,
        channelId,
        parent: channelId,
        isDir: false,
        isVideo: false,
        type: "podcast",
        status: "completed",
        title: episode.title,
        album: show.title,
        artist: show.author || show.title,
        coverArt: episodeCoverId(episode, show),
        description: plainDescription(episode.description),
        publishDate: episode.publishedAt.toISOString(),
        created: episode.createdAt.toISOString(),
        year: episode.publishedAt.getUTCFullYear(),
        duration: episode.duration > 0 ? episode.duration : undefined,
        size:
            episode.fileSize && episode.fileSize > 0
                ? episode.fileSize
                : undefined,
        contentType: episodePlaybackType(episode.mimeType),
        suffix: episodeFileSuffix(episode.mimeType),
        bookmarkPosition: bookmarkPosition(episode),
    });
}

/** Build a channel element. Omit episodes when the client did not ask for them. */
export function formatPodcastChannel(
    show: ChannelRecord,
    episodes?: EpisodeRecord[],
): Record<string, unknown> {
    return withoutMissing({
        id: toSubsonicId("podcast", show.id),
        url: show.feedUrl,
        title: show.title,
        description: plainDescription(show.description),
        coverArt: hasArt(show) ? toSubsonicId("podcast", show.id) : undefined,
        originalImageUrl: show.imageUrl || undefined,
        status: "completed",
        episode: episodes?.map((episode) =>
            formatPodcastEpisode(episode, show),
        ),
    });
}
