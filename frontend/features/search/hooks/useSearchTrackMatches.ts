import { useEffect, useMemo, useSyncExternalStore } from "react";
import { api } from "@/lib/api";
import type { StreamingService } from "@/lib/api/settings";
import { useAuth } from "@/lib/auth-context";
import { useFeatures } from "@/lib/features-context";
import { frontendLogger as sharedFrontendLogger } from "@/lib/logger";
import {
    type SearchProviderMatch,
    searchMatchStore,
} from "@/lib/searchMatchStore";

/** One external search row to match against the streaming providers. */
export interface SearchMatchTarget {
    /** Stable per-row key the caller uses to look the match back up. */
    key: string;
    artist: string;
    title: string;
    album?: string;
    /** Length and ISRC keep the match on the same version of the song. */
    duration?: number;
    isrc?: string;
}

type Matches = Map<string, SearchProviderMatch>;

// Both match routes accept at most 50 songs per request.
const MAX_BATCH = 50;

/** Who searches, and which streaming service they prefer. Matches differ by both. */
interface MatchScope {
    userId: string;
    order: readonly StreamingService[];
}

async function checkAvailable(service: StreamingService): Promise<boolean> {
    if (service === "tidal") {
        const status = await api.getTidalStreamingStatus();
        return status.enabled && status.available && status.authenticated;
    }
    const status = await api.getYtMusicStatus();
    return status.enabled && status.available;
}

function cacheKey(target: SearchMatchTarget, scope: MatchScope): string {
    const { artist, title, duration, isrc } = target;
    return JSON.stringify([
        scope.userId,
        scope.order,
        artist.toLowerCase(),
        title.toLowerCase(),
        duration,
        isrc,
    ]);
}

/** Matches keep the position of their target. */
type MatchList = (SearchProviderMatch | null)[];

async function matchViaTidal(targets: SearchMatchTarget[]): Promise<MatchList> {
    const { matches } = await api.matchTidalBatch(
        targets.map(({ artist, title, duration, isrc }) => ({
            artist,
            title,
            duration,
            isrc,
        })),
    );
    return matches.map((match) =>
        match
            ? {
                  source: "tidal",
                  tidalTrackId: match.id,
                  duration: match.duration,
              }
            : null,
    );
}

async function matchViaYtMusic(
    targets: SearchMatchTarget[],
): Promise<MatchList> {
    const { matches } = await api.matchYtMusicBatch(
        targets.map(({ artist, title, album, duration, isrc }) => ({
            artist,
            title,
            albumTitle: album || undefined,
            duration,
            isrc,
        })),
    );
    return matches.map((match) =>
        match?.videoId
            ? {
                  source: "youtube",
                  youtubeVideoId: match.videoId,
                  duration: match.duration,
              }
            : null,
    );
}

interface Resolution {
    resolved: Map<SearchMatchTarget, SearchProviderMatch>;
    /** False when a service could not be asked, so a miss proves nothing. */
    isComplete: boolean;
}

/** Ask each available service in order for the songs that still lack a match. */
async function resolveTargets(
    targets: SearchMatchTarget[],
    scope: MatchScope,
): Promise<Resolution> {
    const resolved: Resolution["resolved"] = new Map();
    let isComplete = true;
    for (const service of scope.order) {
        const open = targets.filter((target) => !resolved.has(target));
        if (open.length === 0) break;
        try {
            const canPlay = await searchMatchStore.isAvailable(
                `${scope.userId}:${service}`,
                () => checkAvailable(service),
            );
            if (!canPlay) continue;
            const found =
                service === "tidal"
                    ? await matchViaTidal(open)
                    : await matchViaYtMusic(open);
            open.forEach((target, index) => {
                const match = found[index];
                if (match) resolved.set(target, match);
            });
        } catch (error) {
            isComplete = false;
            sharedFrontendLogger.error("Search match failed:", {
                service,
                error,
            });
        }
    }
    return { resolved, isComplete };
}

async function loadMatches(
    targets: Map<string, SearchMatchTarget>,
    scope: MatchScope,
): Promise<void> {
    const release = searchMatchStore.claim([...targets.keys()]);
    const { resolved, isComplete } = await resolveTargets(
        [...targets.values()],
        scope,
    );
    if (!release()) return;
    const answers = [...targets].map(
        ([key, target]) => [key, resolved.get(target) ?? null] as const,
    );
    // A miss without every service proves nothing.
    searchMatchStore.save(
        answers.filter(([, match]) => match || isComplete),
        { isFinal: isComplete },
    );
}

function requestMatches(
    targets: readonly SearchMatchTarget[],
    scope: MatchScope,
): void {
    const missing = new Map<string, SearchMatchTarget>();
    for (const target of targets) {
        const key = cacheKey(target, scope);
        if (
            searchMatchStore.read(key) === undefined &&
            !searchMatchStore.isPending(key)
        )
            missing.set(key, target);
    }
    const open = [...missing];
    for (let start = 0; start < open.length; start += MAX_BATCH)
        void loadMatches(new Map(open.slice(start, start + MAX_BATCH)), scope);
}

/**
 * Batch-match external songs against the streaming services, in the order that
 * the admin set for playback, so that unowned songs play in place. Results are
 * cached per listener and order. Pass only the rows on screen.
 */
export function useSearchTrackMatches(targets: SearchMatchTarget[]): {
    matches: Matches;
} {
    const { streamingServiceOrder: order } = useFeatures();
    const userId = useAuth().user?.id ?? "";
    const scope = useMemo(() => ({ userId, order }), [userId, order]);
    const version = useSyncExternalStore(
        searchMatchStore.subscribe,
        searchMatchStore.version,
        () => 0,
    );

    useEffect(() => {
        requestMatches(targets, scope);
    }, [targets, scope]);

    const matches = useMemo(() => {
        const found: Matches = new Map();
        // The version stands for the contents of the shared store.
        if (version === 0) return found;
        for (const target of targets) {
            const match = searchMatchStore.read(cacheKey(target, scope));
            if (match) found.set(target.key, match);
        }
        return found;
    }, [targets, scope, version]);
    return { matches };
}
