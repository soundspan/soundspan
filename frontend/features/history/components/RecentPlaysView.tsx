"use client";

import { useRouter } from "next/navigation";
import { History } from "lucide-react";
import { SectionHeader } from "@/components/layout/SectionHeader";
import {
    TrackList,
    UnplayableBadge,
    type OverflowConfig,
    type TrackRowItem,
    type TrackRowSlots,
} from "@/components/track";
import { Card } from "@/components/ui/Card";
import { EmptyState } from "@/components/ui/EmptyState";
import { PeerBadge } from "@/components/ui/PeerBadge";
import { RemoteSourceBadges } from "@/components/ui/RemoteSourceBadges";
import { TrackListSkeleton } from "@/components/ui/Skeleton";
import { api } from "@/lib/api";
import {
    MAX_RECENT_PLAYS,
    type PlayedTrack,
    type PlayHistoryEntry,
} from "@/lib/api/plays";
import type { Track } from "@/lib/audio-state-context";
import { useGroupListening } from "../hooks/useGroupListening";
import { useRecentPlays } from "../hooks/usePlayHistory";
import {
    buildHistoryQueue,
    formatPlayedAt,
    isPlayableEntry,
    remoteSource,
    toAudioTrack,
} from "../playedTracks";
import { countLabel } from "../statisticsViewModel";
import { LoadError, RefreshError } from "./HistoryStates";

function coverArtUrl(track: PlayedTrack): string | null {
    const coverArt = track.album?.coverArt;
    if (!coverArt) return null;
    const source = remoteSource(track);
    return source === "tidal" || source === "youtube"
        ? api.getBrowseImageUrl(coverArt)
        : api.getCoverArtUrl(coverArt, 100);
}

function toRowItem(entry: PlayHistoryEntry): TrackRowItem {
    const { track } = entry;
    return {
        id: track.id,
        title: track.title,
        displayTitle: track.displayTitle,
        artistName:
            track.artist?.name || track.album?.artist?.name || "Unknown Artist",
        duration: track.duration,
        coverArtUrl: coverArtUrl(track),
        isPlayable: isPlayableEntry(entry),
    };
}

function RemoteBadge({ track }: { track: PlayedTrack }) {
    const source = remoteSource(track);
    if (source === "tidal" || source === "youtube") {
        return <RemoteSourceBadges sources={[source]} className="mt-1" />;
    }
    if (source !== "peer") return null;
    return (
        <PeerBadge
            peerName={track.peer?.name ?? "Connected server"}
            online={track.peer?.online ?? true}
            className="mt-1"
        />
    );
}

const BLOCK_LABELS: Readonly<Record<string, string>> = {
    track_removed: "REMOVED",
    peer_offline: "OFFLINE",
    provider_disconnected: "NOT CONNECTED",
};

function blockLabel(reason: string | undefined): string {
    return BLOCK_LABELS[reason ?? ""] ?? "UNAVAILABLE";
}

function rowSlots(entry: PlayHistoryEntry): TrackRowSlots {
    return {
        leadingColumn: null,
        titleBadges: isPlayableEntry(entry) ? undefined : (
            <UnplayableBadge
                label={blockLabel(entry.track.playback?.reason)}
                title={entry.track.playback?.message}
                variant="muted"
            />
        ),
        subtitleExtra: (
            <>
                <RemoteBadge track={entry.track} />
                <p className="truncate text-[11px] text-gray-400">
                    {entry.track.album?.title || "Unknown Album"}
                </p>
                <p className="mt-1 text-[11px] text-gray-400">
                    Played {formatPlayedAt(entry.playedAt, Date.now())}
                </p>
            </>
        ),
    };
}

function rowOverflow(entry: PlayHistoryEntry): OverflowConfig | null {
    return isPlayableEntry(entry) ? { track: toAudioTrack(entry.track) } : null;
}

interface RecentPlaysViewProps {
    onPlayTracks: (tracks: Track[], startIndex: number) => void;
}

interface RecentPlaysProps extends RecentPlaysViewProps {
    data: PlayHistoryEntry[];
}

function RecentPlays({ data, onPlayTracks }: RecentPlaysProps) {
    const router = useRouter();
    const { isGroupListening, isGroupListeningNow } = useGroupListening();
    if (data.length === 0) {
        return (
            <EmptyState
                icon={<History />}
                title="No listening history yet"
                description="Play something and your recent listening will appear here."
                action={{
                    label: "Browse Library",
                    onClick: () => router.push("/library"),
                }}
            />
        );
    }
    const play = (entry: PlayHistoryEntry) => {
        // A group gets the clicked song only, never the history around it.
        const isShared = isGroupListening || isGroupListeningNow();
        const queue = buildHistoryQueue(isShared ? [entry] : data, entry);
        if (queue) onPlayTracks(queue.tracks, queue.startIndex);
    };
    return (
        <section className="rounded-lg bg-surface-raised p-6">
            <SectionHeader
                title="Recently Played"
                description={
                    data.length < MAX_RECENT_PLAYS
                        ? countLabel(data.length, "play")
                        : `Your latest ${MAX_RECENT_PLAYS} plays`
                }
                size="sm"
            />
            <Card>
                <TrackList<PlayHistoryEntry>
                    items={data}
                    getKey={({ id }) => id}
                    toRowItem={toRowItem}
                    onPlay={play}
                    rowSlots={rowSlots}
                    rowOverflow={rowOverflow}
                    rowClassName="grid-cols-[1fr_auto] p-4 hover:bg-surface-hover"
                    preferenceMode="up-only"
                    className="divide-y divide-surface-active"
                />
            </Card>
        </section>
    );
}

/** The latest plays, newest first. */
export function RecentPlaysView({ onPlayTracks }: RecentPlaysViewProps) {
    const { data, error, isFetching, refetch } = useRecentPlays();
    const onRetry = () => void refetch();
    if (data) {
        return (
            <div className="space-y-6">
                <RefreshError
                    error={error}
                    isRetrying={isFetching}
                    onRetry={onRetry}
                />
                <RecentPlays data={data} onPlayTracks={onPlayTracks} />
            </div>
        );
    }
    if (!error) return <TrackListSkeleton />;
    return (
        <LoadError
            message="Failed to load your listening history"
            isRetrying={isFetching}
            onRetry={onRetry}
        />
    );
}
