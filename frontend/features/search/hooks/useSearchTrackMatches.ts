import { useEffect, useState, useSyncExternalStore } from "react";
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

// YouTube Music searches a few songs at a time, with a pause before each. More
// songs would not be answered before the request times out.
const MAX_BATCH = 15;

// An outage is not an answer. The song may be there when the service is back.
function requireReachable(status: { enabled: boolean; available: boolean }) {
    if (status.enabled && !status.available)
        throw new Error("The streaming service is not reachable");
}

async function checkAvailable(service: StreamingService): Promise<boolean> {
    if (service === "tidal") {
        const status = await api.getTidalStreamingStatus();
        requireReachable(status);
        const hasAccount = status.credentialsConfigured || status.sharedAccount;
        if (status.enabled && hasAccount && !status.authenticated)
            throw new Error("The saved TIDAL account did not open");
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

/**
 * Read the match of a song. A slow catalog can add the length or the ISRC of a
 * shown row, which asks for a new lookup. Until that has an answer, the row
 * keeps the earlier match when it still fits.
 */
function readMatch(
    target: SearchMatchTarget,
    userId: string,
): SearchProviderMatch | null {
    const key = cacheKey(target, userId);
    if (searchMatchStore.isKnown(key)) return searchMatchStore.read(key);
    const { duration, isrc, ...song } = target;
    for (const facts of [{ duration }, { isrc }, {}]) {
        const earlier = searchMatchStore.read(
            cacheKey({ ...song, ...facts }, userId),
        );
        const { copy } = earlier ?? {};
        const found = copy && { ...copy, duration: earlier?.duration };
        if (found && isRightSong(target, found)) return earlier;
    }
    return null;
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

/** Show found matches at once. The next service can take long for the others. */
function publishMatches(
    found: readonly [string, SearchProviderMatch][],
    services: readonly StreamingService[],
    release: Release,
): void {
    if (!release(found.map(([key]) => key))) return;
    // Ask again later for a song that the preferred service did not have,
    // because it may have failed.
    const isPreferred = (match: SearchProviderMatch) =>
        (match.source === "tidal") === (services[0] === "tidal");
    searchMatchStore.save(found.filter(([, match]) => isPreferred(match)));
    searchMatchStore.save(
        found.filter(([, match]) => !isPreferred(match)),
        { isFinal: false },
    );
}

/** Ask one service and take the songs that it has out of the open targets. */
async function matchOpen(
    open: OpenTargets,
    service: StreamingService,
    userId: string,
): Promise<[string, SearchProviderMatch][]> {
    const asked = [...open];
    const targets = asked.map(([, target]) => target);
    const matches =
        service === "tidal"
            ? await matchViaTidal(targets)
            : await matchViaYtMusic(targets);
    return asked.flatMap(([key, target], index) => {
        const match = matches[index];
        if (!match) return [];
        open.delete(key);
        // A catalog can add its own copy to the row later. The row then asks
        // this service alone, and that answer is known already.
        const alone = cacheKey({ ...target, services: [service] }, userId);
        return [
            [key, match],
            [alone, match],
        ];
    });
}

/**
 * Ask each available service in order for the songs that still lack a match.
 * After an account change the next request would carry another listener's
 * session, so none may start. Reports false when a service could not be asked,
 * because a miss proves nothing then.
 */
async function resolveTargets(
    open: OpenTargets,
    services: readonly StreamingService[],
    userId: string,
    release: Release,
): Promise<boolean> {
    const isSameAccount = searchMatchStore.watch();
    let isComplete = true;
    for (const service of services) {
        // The status request uses the session too.
        if (!isSameAccount()) return false;
        dropUnwanted(open, release);
        if (open.size === 0) return isComplete;
        try {
            const canPlay = await searchMatchStore.isAvailable(
                `${userId}:${service}`,
                () => checkAvailable(service),
            );
            if (!isSameAccount()) return false;
            dropUnwanted(open, release);
            if (!canPlay || open.size === 0) continue;
            const found = await matchOpen(open, service, userId);
            publishMatches(found, services, release);
        } catch (error) {
            isComplete = false;
            sharedFrontendLogger.error("Search match failed:", {
                service,
                error,
            });
        }
    }
    return isComplete;
}

async function loadMatches(
    batch: readonly [string, SearchMatchTarget][],
    userId: string,
    release: Release,
): Promise<void> {
    const open: OpenTargets = new Map(batch);
    const { services } = batch[0][1];
    const isComplete = await resolveTargets(open, services, userId, release);
    // A song that nobody waits for is asked again when a list shows it.
    dropUnwanted(open, release);
    const missed = [...open.keys()];
    if (!release(missed) || !isComplete) return;
    searchMatchStore.save(
        missed.map((key) => [key, null] as const),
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
        if (searchMatchStore.isFresh(key) || searchMatchStore.isPending(key))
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
    matchOf: (target: SearchMatchTarget) => SearchProviderMatch | null;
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

    // Rows can read what the store knows before they are looked up.
    return {
        matchOf: (target) =>
            // The version stands for the contents of the shared store.
            version > 0 ? readMatch(target, userId) : null,
    };
}
