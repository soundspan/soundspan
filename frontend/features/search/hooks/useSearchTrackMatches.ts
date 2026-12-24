import { useEffect, useMemo, useSyncExternalStore } from "react";
import { api } from "@/lib/api";
import type { StreamingService } from "@/lib/api/settings";
import { useAuth } from "@/lib/auth-context";
import { frontendLogger as sharedFrontendLogger } from "@/lib/logger";
import {
    type SearchProviderMatch,
    searchMatchStore,
} from "@/lib/searchMatchStore";
import { isSameSong, isSameVersion, sharesArtist } from "../songIdentity";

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
    /** Services to ask, in order. The first one with the song wins. */
    services: readonly StreamingService[];
    /** True when the song already plays from another service. */
    isPlayable: boolean;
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

interface FoundSong {
    title: string;
    artist?: string;
    duration?: number;
}

function isSameRecording(target: SearchMatchTarget, found: FoundSong): boolean {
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

/**
 * Accept what a service found. The server matches loosely, so refuse another
 * version or another artist. A song that already plays needs the same recording.
 */
function acceptMatch(
    target: SearchMatchTarget,
    found: FoundSong,
    match: SearchProviderMatch,
): SearchProviderMatch | null {
    if (
        isSameVersion(target.title, found.title) &&
        isSameRecording(target, found)
    )
        return { ...match, duration: found.duration, isSameRecording: true };
    if (target.isPlayable || !isSameVersion(target.title, found.title))
        return null;
    return found.artist && !sharesArtist(target.artist, found.artist)
        ? null
        : { ...match, duration: found.duration };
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
        const { id: tidalTrackId, version } = match;
        const title = version ? `${match.title} (${version})` : match.title;
        return acceptMatch(
            target,
            { ...match, title },
            { source: "tidal", tidalTrackId },
        );
    });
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
    return targets.map((target, index) => {
        const match = matches[index];
        if (!match?.videoId) return null;
        return acceptMatch(target, match, {
            source: "youtube",
            youtubeVideoId: match.videoId,
        });
    });
}

interface Resolution {
    resolved: Map<SearchMatchTarget, SearchProviderMatch>;
    /** False when a service could not be asked, so a miss proves nothing. */
    isComplete: boolean;
}

/** Ask each available service in order for the songs that still lack a match. */
async function resolveTargets(
    targets: SearchMatchTarget[],
    services: readonly StreamingService[],
    userId: string,
): Promise<Resolution> {
    const resolved: Resolution["resolved"] = new Map();
    let isComplete = true;
    for (const service of services) {
        const open = targets.filter((target) => !resolved.has(target));
        if (open.length === 0) break;
        try {
            const canPlay = await searchMatchStore.isAvailable(
                `${userId}:${service}`,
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
    services: readonly StreamingService[],
    userId: string,
): Promise<void> {
    const release = searchMatchStore.claim([...targets.keys()]);
    const { resolved, isComplete } = await resolveTargets(
        [...targets.values()],
        services,
        userId,
    );
    if (!release()) return;
    const answers = [...targets].map(
        ([key, target]) => [key, resolved.get(target) ?? null] as const,
    );
    // A miss without every service proves nothing. Ask again later for a song
    // that the preferred service did not have, because it may have failed.
    const isPreferred = (match: SearchProviderMatch | null) =>
        (match?.source === "tidal") === (services[0] === "tidal");
    searchMatchStore.save(
        answers.filter(([, match]) => match && isPreferred(match)),
    );
    searchMatchStore.save(
        answers.filter(([, match]) =>
            match ? !isPreferred(match) : isComplete,
        ),
        { isFinal: false },
    );
}

function requestMatches(
    targets: readonly SearchMatchTarget[],
    userId: string,
): void {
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
    for (const group of groups.values()) {
        const open = [...group];
        for (let start = 0; start < open.length; start += MAX_BATCH) {
            const batch = open.slice(start, start + MAX_BATCH);
            void loadMatches(new Map(batch), batch[0][1].services, userId);
        }
    }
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

    useEffect(() => {
        requestMatches(targets, userId);
    }, [targets, userId]);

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
