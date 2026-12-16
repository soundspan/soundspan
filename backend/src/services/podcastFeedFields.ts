import type { rssParserService } from "./rssParser";

/** Complete parsed feed used by both subscription and refresh writes. */
export type ParsedFeed = Awaited<ReturnType<typeof rssParserService.parseFeed>>;
type Validators = ParsedFeed["feedMetadata"];

/** Resolve conditional request validators from nested and legacy parser results. */
function resolveParsedFeedMetadata(
    feed: Validators & { feedMetadata?: Validators },
): Validators {
    return (
        feed.feedMetadata ?? {
            etag: feed.etag,
            lastModified: feed.lastModified,
        }
    );
}

/** Project parser-owned fields without replacing a stored feed URL or iTunes ID. */
export function feedFields(parsed: ParsedFeed) {
    const { podcast, episodes } = parsed;
    const metadata = resolveParsedFeedMetadata(parsed);
    return {
        title: podcast.title,
        author: podcast.author,
        description: podcast.description,
        imageUrl: podcast.imageUrl,
        language: podcast.language,
        explicit: podcast.explicit ?? false,
        episodeCount: episodes.length,
        feedEtag: metadata.etag ?? null,
        feedLastModified: metadata.lastModified ?? null,
    };
}

/** Project an episode without binding it to a particular podcast. */
export function episodeFields(ep: ParsedFeed["episodes"][number]) {
    return {
        guid: ep.guid,
        title: ep.title,
        description: ep.description,
        audioUrl: ep.audioUrl,
        duration: ep.duration,
        publishedAt: ep.publishedAt,
        episodeNumber: ep.episodeNumber,
        season: ep.season,
        imageUrl: ep.imageUrl,
        fileSize: ep.fileSize,
        mimeType: ep.mimeType,
    };
}
