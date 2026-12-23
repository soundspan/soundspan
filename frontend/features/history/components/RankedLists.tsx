"use client";

import Link from "next/link";
import { Play } from "lucide-react";
import type { ReactNode } from "react";
import { PeerBadge } from "@/components/ui/PeerBadge";
import { RemoteSourceBadges } from "@/components/ui/RemoteSourceBadges";
import type { ListeningStatistics, StatisticsRecording } from "@/lib/api/plays";
import { countLabel, unplayableLabel } from "../statisticsViewModel";

interface RankedRowProps {
    rank: number;
    title: ReactNode;
    detail?: string;
    /** Never truncated, unlike the detail. */
    note?: string | null;
    plays: number;
    action?: ReactNode;
}

function RankedRow(props: RankedRowProps) {
    const { rank, title, detail, note, plays, action } = props;
    return (
        <li className="flex min-h-14 items-center gap-3 py-2">
            <span
                aria-hidden="true"
                className="w-6 shrink-0 text-right text-sm tabular-nums text-gray-400"
            >
                {rank}
            </span>
            <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-2 text-sm font-medium text-white">
                    {title}
                </div>
                {detail && (
                    <p className="truncate text-xs text-gray-400">{detail}</p>
                )}
                {note && <p className="text-xs text-gray-400">{note}</p>}
            </div>
            <span className="shrink-0 text-sm tabular-nums text-gray-300">
                {countLabel(plays, "play")}
            </span>
            {action}
        </li>
    );
}

function RecordingSource({ source, track }: StatisticsRecording) {
    if (source === "tidal" || source === "youtube") {
        return <RemoteSourceBadges sources={[source]} />;
    }
    if (source !== "peer") return null;
    return (
        <PeerBadge
            peerName={track?.peer?.name ?? "Connected server"}
            online={track?.peer?.online ?? false}
        />
    );
}

interface RecordingListProps {
    label: string;
    recordings: readonly StatisticsRecording[];
    onPlay: (recording: StatisticsRecording) => void;
}

/** Ranked recordings. One that cannot be played says why and has no button. */
export function RecordingList(props: RecordingListProps) {
    const { label, recordings, onPlay } = props;
    return (
        <ol aria-label={label} className="divide-y divide-surface-active">
            {recordings.map((recording, index) => {
                const { id, artistName, albumTitle, playback } = recording;
                const title =
                    recording.track?.displayTitle ??
                    recording.title ??
                    "Unknown recording";
                const canPlay = playback.isPlayable && recording.track;
                return (
                    <RankedRow
                        key={id}
                        rank={index + 1}
                        plays={recording.plays}
                        title={
                            <>
                                <span className="truncate">{title}</span>
                                <RecordingSource {...recording} />
                            </>
                        }
                        detail={[artistName, albumTitle]
                            .filter(Boolean)
                            .join(" · ")}
                        note={canPlay ? null : unplayableLabel(playback.reason)}
                        action={
                            canPlay ? (
                                <button
                                    type="button"
                                    aria-label={`Play ${title}`}
                                    onClick={() => onPlay(recording)}
                                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-white/10 text-white hover:bg-white/10 focus:border-brand"
                                >
                                    <Play className="h-4 w-4 fill-current" />
                                </button>
                            ) : (
                                <span className="w-10 shrink-0" />
                            )
                        }
                    />
                );
            })}
        </ol>
    );
}

function LinkedName({ href, name }: { href: string | null; name: string }) {
    if (!href) return <span className="truncate">{name}</span>;
    return (
        <Link href={href} className="truncate py-2 hover:underline">
            {name}
        </Link>
    );
}

/** Ranked artists, linked when the library has them. */
export function ArtistList({
    artists,
}: {
    artists: ListeningStatistics["top"]["artists"];
}) {
    return (
        <ol aria-label="Top artists" className="divide-y divide-surface-active">
            {artists.map(({ id, name, artistId, plays }, index) => (
                <RankedRow
                    key={id}
                    rank={index + 1}
                    plays={plays}
                    title={
                        <LinkedName
                            name={name}
                            href={artistId && `/artist/${artistId}`}
                        />
                    }
                />
            ))}
        </ol>
    );
}

/** Ranked albums, linked when the library has them. */
export function AlbumList({
    albums,
}: {
    albums: ListeningStatistics["top"]["albums"];
}) {
    return (
        <ol aria-label="Top albums" className="divide-y divide-surface-active">
            {albums.map(({ id, title, artistName, albumId, plays }, index) => (
                <RankedRow
                    key={id}
                    rank={index + 1}
                    plays={plays}
                    detail={artistName}
                    title={
                        <LinkedName
                            name={title}
                            href={albumId && `/album/${albumId}`}
                        />
                    }
                />
            ))}
        </ol>
    );
}
