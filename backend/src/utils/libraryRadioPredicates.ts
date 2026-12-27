import { Prisma } from "@prisma/client";
import { TRACK_DISLIKE_ENTITY_TYPE } from "../services/trackPreference";
import type { LibraryOriginFilter } from "./librarySorting";

const RELIABLE_ENHANCED_ANALYSIS_VERSION_PREFIX = "2.1b6-enhanced-v3";

/** SQL predicate for user-facing radio pools backed by the Track alias `t`. */
export const VISIBLE_TRACK_SQL = Prisma.sql`t."removedAt" IS NULL`;

/** SQL predicate for tracks physically owned by this instance (Track alias `t`). */
export const LOCAL_TRACK_SQL = Prisma.sql`t.origin = ${"LOCAL"}::"TrackOrigin"`;

type TrackSqlAlias = "t" | "candidate_track" | "source_track";

function federatedBrowseSql(trackAlias: Prisma.Sql): Prisma.Sql {
    return Prisma.sql`${trackAlias}.origin = ${"FEDERATED"}::"TrackOrigin"
        AND (
            ${trackAlias}."dedupOfTrackId" IS NULL
            OR EXISTS (
                SELECT 1 FROM "FederationPeer" dedup_peer
                WHERE dedup_peer.id = ${trackAlias}."peerId"
                  AND dedup_peer."showDedupedCopies" = true
            )
            OR EXISTS (
                SELECT 1 FROM "Track" dedup_winner
                WHERE dedup_winner.id = ${trackAlias}."dedupOfTrackId"
                  AND dedup_winner."removedAt" IS NOT NULL
            )
        )`;
}

/** Builds the browse origin/dedup predicate for a code-owned Track alias. */
export function trackBrowseSql(
    alias: TrackSqlAlias = "t",
    origin: LibraryOriginFilter = "all",
): Prisma.Sql {
    const trackAlias = Prisma.raw(alias);
    const federatedVisible = federatedBrowseSql(trackAlias);
    if (origin === "local") {
        return Prisma.sql`${trackAlias}.origin = ${"LOCAL"}::"TrackOrigin"`;
    }
    if (origin === "peers") return federatedVisible;
    return Prisma.sql`(
        ${trackAlias}.origin = ${"LOCAL"}::"TrackOrigin"
        OR (${federatedVisible})
    )`;
}

/** SQL origin/dedup predicate for first-class library pools using alias `t`. */
export const TRACK_BROWSE_SQL = trackBrowseSql();

/** SQL form of `trackPlayableNowWhere` in `librarySorting.ts` for alias `t`. */
export function trackPlayableNowSql(federationEnabled: boolean): Prisma.Sql {
    if (!federationEnabled) return LOCAL_TRACK_SQL;
    return Prisma.sql`(
        ${LOCAL_TRACK_SQL}
        OR (t."remoteId" IS NOT NULL AND EXISTS (
            SELECT 1 FROM "FederationPeer" stream_peer
            WHERE stream_peer.id = t."peerId"
              AND stream_peer."outboundStatus" = ${"ACTIVE"}::"PeerStatus"
              AND stream_peer."baseUrl" > ''
              AND stream_peer."outboundToken" > ''
        ))
    )`;
}

/**
 * SQL predicate that drops tracks (alias `t`) the listener dislikes. A like at
 * least as recent as the dislike wins, as in `resolveTrackPreference`.
 */
export function notDislikedSql(userId: string): Prisma.Sql {
    return Prisma.sql`NOT EXISTS (
        SELECT 1 FROM "DislikedEntity" disliked
        WHERE disliked."userId" = ${userId}
          AND disliked."entityType" = ${TRACK_DISLIKE_ENTITY_TYPE}
          AND disliked."entityId" = t.id
          AND NOT EXISTS (
              SELECT 1 FROM "LikedTrack" liked
              WHERE liked."userId" = disliked."userId"
                AND liked."trackId" = t.id
                AND liked."likedAt" >= disliked."dislikedAt"
          )
    )`;
}

/** Builds the filter for a library-radio mood pool. Other values are Last.fm tags. */
export const moodPoolWhere = (moodValue: string): Prisma.TrackWhereInput => {
    const analyzed = { analysisStatus: "completed" };
    switch (moodValue) {
        case "high-energy":
            return { ...analyzed, energy: { gte: 0.7 }, bpm: { gte: 120 } };
        case "chill":
            return {
                ...analyzed,
                OR: [{ energy: { lte: 0.4 } }, { arousal: { lte: 0.4 } }],
            };
        case "happy":
            return { ...analyzed, valence: { gte: 0.6 }, energy: { gte: 0.5 } };
        case "melancholy":
            return {
                ...analyzed,
                OR: [{ valence: { lte: 0.4 } }, { keyScale: "minor" }],
            };
        case "dance":
            return { ...analyzed, danceability: { gte: 0.7 } };
        case "acoustic":
            return { ...analyzed, acousticness: { gte: 0.6 } };
        case "instrumental":
            return { ...analyzed, instrumentalness: { gte: 0.7 } };
        default:
            return { lastfmTags: { has: moodValue } };
    }
};

/** Identifies enhanced-analysis data produced by the reliable model version. */
export const hasReliableEnhancedAnalysis = (
    analysisMode: string | null | undefined,
    analysisVersion: string | null | undefined,
): boolean =>
    analysisMode === "enhanced" &&
    typeof analysisVersion === "string" &&
    analysisVersion.startsWith(RELIABLE_ENHANCED_ANALYSIS_VERSION_PREFIX);
