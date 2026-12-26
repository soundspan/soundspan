import { memo } from "react";
import Image from "next/image";
import { Music, Play } from "lucide-react";
import { PeerBadge } from "@/components/ui/PeerBadge";
import { RemoteSourceBadges } from "@/components/ui/RemoteSourceBadges";
import { TrackOverflowMenu } from "@/components/ui/TrackOverflowMenu";
import { api } from "@/lib/api";
import { formatTime } from "@/utils/formatTime";
import {
    isPlayableRow,
    streamingSources,
    toDiscoverPlaybackTrack,
} from "../discoverTrackPlayback";
import type { SearchProviderMatch } from "@/lib/searchMatchStore";
import type { DiscoverResult } from "../types";
import { ExternalSongActions } from "./ExternalSongActions";

interface DiscoverTrackRowProps {
    track: DiscoverResult;
    rowKey: string;
    index: number;
    match: SearchProviderMatch | null;
    /** Play the song, or open its artist when no service has it. */
    onActivate: (
        track: DiscoverResult,
        rowKey: string,
        match: SearchProviderMatch | null,
    ) => void;
}

function RowCover({
    track,
    playable,
}: {
    track: DiscoverResult;
    playable: boolean;
}) {
    return (
        <div className="relative w-10 h-10 rounded bg-surface-elevated flex items-center justify-center overflow-hidden shrink-0">
            {track.image ? (
                <Image
                    src={api.getCoverArtUrl(track.image, 100)}
                    alt={track.name}
                    fill
                    sizes="40px"
                    className="object-cover"
                    loading="lazy"
                    unoptimized
                />
            ) : (
                <Music className="w-5 h-5 text-gray-400" />
            )}
            {playable && (
                <div className="absolute inset-0 hidden group-hover:flex items-center justify-center bg-black/50">
                    <Play className="w-4 h-4 text-white" />
                </div>
            )}
        </div>
    );
}

/** One song of an external list. The library can have it too. */
export const DiscoverTrackRow = memo(function DiscoverTrackRow({
    track,
    rowKey,
    index,
    match,
    onActivate,
}: DiscoverTrackRowProps) {
    const playable = isPlayableRow(track, match);
    const { libraryTrack } = track;
    const activate = () => onActivate(track, rowKey, match);

    return (
        <div
            role="button"
            tabIndex={0}
            data-tv-card
            data-tv-card-index={index}
            onClick={activate}
            onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    activate();
                }
            }}
            className="group flex items-center gap-4 p-3 rounded-lg hover:bg-white/5 transition-colors cursor-pointer"
            aria-label={
                playable
                    ? `Play ${track.name} by ${track.artist ?? ""}`
                    : `${track.name}: go to ${track.artist ?? "artist"}`
            }
        >
            <RowCover track={track} playable={playable} />
            <div className="flex-1 min-w-0">
                <p className="text-sm font-medium text-white truncate flex items-center gap-1.5">
                    <span className="truncate">{track.name}</span>
                    <RemoteSourceBadges
                        sources={streamingSources(track, match)}
                    />
                    {libraryTrack?.peer && (
                        <PeerBadge
                            peerName={libraryTrack.peer.name}
                            online={libraryTrack.peer.online}
                        />
                    )}
                </p>
                <p className="text-xs text-gray-400 truncate">
                    {track.artist}
                    {track.album ? ` — ${track.album}` : ""}
                </p>
            </div>
            <div
                className="flex items-center gap-1"
                role="presentation"
                onClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => e.stopPropagation()}
            >
                {track.durationSec ? (
                    <span className="text-sm text-gray-400">
                        {formatTime(track.durationSec)}
                    </span>
                ) : null}
                <TrackOverflowMenu
                    track={toDiscoverPlaybackTrack(track, rowKey, match)}
                    isShareable={libraryTrack !== undefined}
                    showPlayNext={playable}
                    showAddToQueue={playable}
                    showAddToPlaylist={playable}
                    showRecommendation={playable}
                    showMatchVibe={libraryTrack !== undefined}
                    showVibeMap={libraryTrack !== undefined}
                    // First, because a late match adds playback items below.
                    extraItemsBefore={
                        libraryTrack ? null : (
                            <ExternalSongActions
                                rowKey={rowKey}
                                track={track}
                                match={match}
                            />
                        )
                    }
                />
            </div>
        </div>
    );
});
