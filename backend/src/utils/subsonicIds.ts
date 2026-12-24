export type SubsonicEntityType =
    "artist" | "album" | "track" | "playlist" | "podcast" | "podcastEpisode";

const ENTITY_PREFIX: Record<SubsonicEntityType, string> = {
    artist: "ar",
    album: "al",
    track: "tr",
    playlist: "pl",
    podcast: "pc",
    podcastEpisode: "pe",
};

const PREFIX_ENTITY = new Map(
    Object.entries(ENTITY_PREFIX).map(([entity, prefix]) => [
        prefix,
        entity as SubsonicEntityType,
    ]),
);

/**
 * Represents the SubsonicIdError class.
 */
export class SubsonicIdError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "SubsonicIdError";
    }
}

/**
 * Executes toSubsonicId.
 */
export function toSubsonicId(type: SubsonicEntityType, id: string): string {
    return `${ENTITY_PREFIX[type]}-${id}`;
}

/**
 * Backward-compatible policy:
 * - Preferred: prefixed IDs (ar-, al-, tr-, pl-, pc-, pe-)
 * - Accepted: raw internal IDs when an expected type is provided
 */
export function parseSubsonicId(
    rawId: string,
    expectedType?: SubsonicEntityType,
): { type: SubsonicEntityType; id: string } {
    const trimmed = rawId.trim();
    if (!trimmed) {
        throw new SubsonicIdError("ID is empty");
    }

    const firstDash = trimmed.indexOf("-");
    if (firstDash > 0) {
        const prefix = trimmed.slice(0, firstDash);
        const entityType = PREFIX_ENTITY.get(prefix);
        if (entityType) {
            const id = trimmed.slice(firstDash + 1);
            if (!id) {
                throw new SubsonicIdError("ID payload is empty");
            }

            if (expectedType && entityType !== expectedType) {
                throw new SubsonicIdError(
                    `ID type mismatch: expected ${expectedType}, got ${entityType}`,
                );
            }

            return { type: entityType, id };
        }
    }

    if (!expectedType) {
        throw new SubsonicIdError(
            "Unprefixed ID requires expected entity type",
        );
    }

    return { type: expectedType, id: trimmed };
}

/** Only the pe- prefix selects an episode. An unprefixed ID stays a track or album ID. */
export function isPodcastEpisodeId(rawId: string): boolean {
    return rawId.trim().startsWith(`${ENTITY_PREFIX.podcastEpisode}-`);
}

/** Parse an ID where songs and episodes may mix. An unprefixed ID is a song. */
export function parseSongOrEpisodeId(rawId: string): {
    type: "track" | "podcastEpisode";
    id: string;
} {
    const type = isPodcastEpisodeId(rawId) ? "podcastEpisode" : "track";
    return { type, id: parseSubsonicId(rawId, type).id };
}
