import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { api } from "@/lib/api";
import type { StreamingService } from "@/lib/api/settings";
import { useAuth } from "@/lib/auth-context";
import { frontendLogger as sharedFrontendLogger } from "@/lib/logger";
import {
    type SearchProviderMatch,
    searchMatchStore,
    type StreamingCopy,
} from "@/lib/searchMatchStore";
import { isSameSong, qualifiedTitle } from "../songIdentity";

/** One external search row to match against the streaming providers. */
export interface SearchMatchTarget {
    /** Stable per-row key the caller uses to look the match back up. */
    key: string;
    artist: string;
    title: string;
    /** Length and ISRC keep the match on the same version of the song. */
    duration?: number;
    isrc?: string;
    /** Services to ask, in order. The first one with the song wins. */
    services: readonly StreamingService[];
}

type Matches = Map<string, SearchProviderMatch>;

// Both match routes accept at most 50 songs per request.
const MAX_BATCH = 50;

// An outage is not an answer. The song may be there when the service is back.
function requireReachable(status: { enabled: boolean; available: boolean }) {
    if (status.enabled && !status.available)
        throw new Error("The streaming service is not reachable");
}

async function checkAvailable(service: StreamingService): Promise<boolean> {
    if (service === "tidal") {
        const status = await api.getTidalStreamingStatus();
        requireReachable(status);
        return status.enabled && status.authenticated;
    }
    const status = await api.getYtMusicStatus();
    requireReachable(status);
    return status.enabled;
}

function cacheKey(target: SearchMatchTarget, userId: string): string {
    const { artist, title, duration, isrc, services } = target;
    return JSON.stringify([
        userId,
        services,
        artist.toLowerCase(),
        title.toLowerCase(),
        duration,
        isrc,
    ]);
}

/** Matches keep the position of their target. */
type MatchList = (SearchProviderMatch | null)[];

/**
 * Check what a service found. The server matches loosely, so accept only the
 * same recording: another version or artist must never play in its place.
 */
function isRightSong(
    target: SearchMatchTarget,
    found: { title: string; artist?: string; duration?: number },
): boolean {
    return (
        found.artist !== undefined &&
        isSameSong(
            { ...target, durationSec: target.duration, isrc: undefined },
            {
                title: found.title,
                artist: found.artist,
                durationSec: found.duration,
            },
        )
    );
}

/** Keep the service's own facts. The row can come from another catalog. */
function copyOf(found: {
    title: string;
    artist?: string;
    album?: string;
    duration: number;
}): StreamingCopy {
    const { title, artist = "", album = null, duration } = found;
    return { title, artist, album, durationSec: duration };
}

async function matchViaTidal(targets: SearchMatchTarget[]): Promise<MatchList> {
    const { matches } = await api.matchTidalBatch(
        targets.map(({ artist, title, duration, isrc }) => ({
            artist,
            title,
            duration,
            isrc,
        })),
    );
    return targets.map((target, index) => {
        const match = matches[index];
        if (!match) return null;
        const { id: tidalTrackId, duration, version } = match;
        const title = qualifiedTitle(match.title, version);
        if (!isRightSong(target, { ...match, title })) return null;
        const copy = copyOf({ ...match, title });
        return { source: "tidal", tidalTrackId, duration, copy };
    });
}

async function matchViaYtMusic(
    targets: SearchMatchTarget[],
): Promise<MatchList> {
    const { matches } = await api.matchYtMusicBatch(
        targets.map(({ artist, title, duration, isrc }) => ({
            artist,
            title,
            duration,
            isrc,
        })),
    );
    return targets.map((target, index) => {
        const match = matches[index];
        return match?.videoId && isRightSong(target, match)
            ? {
                  source: "youtube",
                  youtubeVideoId: match.videoId,
                  duration: match.duration,
                  copy: copyOf(match),
              }
            : null;
    });
}

type OpenTargets = Map<string, SearchMatchTarget>;
type Release = ReturnType<typeof searchMatchStore.claim>;

/** Give up songs that no list shows any more, so that a later list asks anew. */
function dropUnwanted(open: OpenTargets, release: Release): void {
    const left = [...open.keys()].filter(
        (key) => !searchMatchStore.isWanted(key),
    );
    release(left);
    left.forEach((key) => open.delete(key));
}

/**
 * Ask each available service in order for the songs that still lack a match,
 * and move the found ones out of the open targets. After an account change the
 * next request would carry another listener's session, so none may start.
 */
async function resolveTargets(
    open: OpenTargets,
    services: readonly StreamingService[],
    userId: string,
    release: Release,
): Promise<{
    found: [string, SearchProviderMatch][];
    /** False when a service could not be asked, so a miss proves nothing. */
    isComplete: boolean;
}> {
    const isSameAccount = searchMatchStore.watch();
    const found: [string, SearchProviderMatch][] = [];
    let isComplete = true;
    for (const service of services) {
        try {
            const canPlay =
                open.size > 0 &&
                (await searchMatchStore.isAvailable(
                    `${userId}:${service}`,
                    () => checkAvailable(service),
                ));
            if (!isSameAccount()) return { found, isComplete: false };
            dropUnwanted(open, release);
            if (!canPlay || open.size === 0) continue;
            const asked = [...open];
            const targets = asked.map(([, target]) => target);
            const matches =
                service === "tidal"
                    ? await matchViaTidal(targets)
                    : await matchViaYtMusic(targets);
            asked.forEach(([key], index) => {
                const match = matches[index];
                if (match && open.delete(key)) found.push([key, match]);
            });
        } catch (error) {
            isComplete = false;
            sharedFrontendLogger.error("Search match failed:", {
                service,
                error,
            });
        }
    }
    return { found, isComplete };
}

async function loadMatches(
    batch: readonly [string, SearchMatchTarget][],
    userId: string,
    release: Release,
): Promise<void> {
    const open: OpenTargets = new Map(batch);
    const { services } = batch[0][1];
    const { found, isComplete } = await resolveTargets(
        open,
        services,
        userId,
        release,
    );
    // A song that nobody waits for is asked again when a list shows it.
    dropUnwanted(open, release);
    const missed = [...open.keys()];
    if (!release([...missed, ...found.map(([key]) => key)])) return;
    // A miss without every service proves nothing. Ask again later for a song
    // that the preferred service did not have, because it may have failed.
    const isPreferred = (match: SearchProviderMatch) =>
        (match.source === "tidal") === (services[0] === "tidal");
    searchMatchStore.save(found.filter(([, match]) => isPreferred(match)));
    searchMatchStore.save(
        [
            ...found.filter(([, match]) => !isPreferred(match)),
            ...(isComplete ? missed : []).map((key) => [key, null] as const),
        ],
        { isFinal: false },
    );
}

/** Look up songs without a match. The result drops lookups still in line. */
function requestMatches(
    targets: readonly SearchMatchTarget[],
    userId: string,
): () => void {
    const groups = new Map<string, Map<string, SearchMatchTarget>>();
    for (const target of targets) {
        const key = cacheKey(target, userId);
        if (
            searchMatchStore.read(key) !== undefined ||
            searchMatchStore.isPending(key)
        )
            continue;
        const services = target.services.join();
        const group = groups.get(services) ?? new Map();
        groups.set(services, group.set(key, target));
    }
    const queues = [...groups.values()].map((group) =>
        startQueue([...group], userId),
    );
    return () => queues.forEach((stop) => stop());
}

/**
 * Load one batch after the other. A TV asks for every song in the list. The
 * result stops the queue and frees the songs that no request has asked for.
 */
function startQueue(
    open: [string, SearchMatchTarget][],
    userId: string,
): () => void {
    const isCurrent = searchMatchStore.watch();
    const waiting: { batch: typeof open; release: Release }[] = [];
    for (let start = 0; start < open.length; start += MAX_BATCH) {
        const batch = open.slice(start, start + MAX_BATCH);
        const release = searchMatchStore.claim(batch.map(([key]) => key));
        waiting.push({ batch, release });
    }
    const run = async () => {
        for (
            let next = waiting.shift();
            next && isCurrent();
            next = waiting.shift()
        ) {
            await loadMatches(next.batch, userId, next.release);
        }
    };
    void run();
    return () => waiting.splice(0).forEach(({ release }) => release());
}

/**
 * Batch-match external songs against their streaming services, so that unowned
 * songs play in place. Results are cached per listener. Pass only the rows on
 * screen.
 */
export function useSearchTrackMatches(targets: SearchMatchTarget[]): {
    matches: Matches;
} {
    const userId = useAuth().user?.id ?? "";
    const version = useSyncExternalStore(
        searchMatchStore.subscribe,
        searchMatchStore.version,
        () => 0,
    );

    // The page renders often with equal rows. Only new songs change the lookups.
    const keys = targets.map((target) => cacheKey(target, userId));
    const [asked, setAsked] = useState({ keys, targets, userId });
    if (keys.join() !== asked.keys.join()) setAsked({ keys, targets, userId });
    // New rows or another search replace the lookups that are still in line.
    useEffect(() => {
        const leave = searchMatchStore.want(asked.keys);
        const stop = requestMatches(asked.targets, asked.userId);
        return () => {
            leave();
            stop();
        };
    }, [asked]);

    const matches = useMemo(() => {
        const found: Matches = new Map();
        // The version stands for the contents of the shared store.
        if (version === 0) return found;
        for (const target of targets) {
            const match = searchMatchStore.read(cacheKey(target, userId));
            if (match) found.set(target.key, match);
        }
        return found;
    }, [targets, userId, version]);
    return { matches };
}
