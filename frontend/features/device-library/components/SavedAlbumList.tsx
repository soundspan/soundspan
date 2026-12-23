"use client";

import { useState } from "react";
import Image from "next/image";
import { AlertTriangle, Disc3, Play, RotateCw, Trash2 } from "lucide-react";
import { SectionHeader } from "@/components/layout/SectionHeader";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { formatBytes } from "@/features/library-health/format";
import { useAudioControls } from "@/lib/audio-controls-context";
import { toKeyText } from "@/lib/deviceLibrary/library";
import { deviceLibrary } from "@/lib/deviceLibrary/runtime";
import type { SavedFile } from "@/lib/deviceLibrary/types";
import {
    describeFileProblem,
    playableTracks,
    QUALITY_LABELS,
    tracksOfAlbum,
    type SavedAlbum,
} from "../deviceLibraryModel";
import { runDeviceAction } from "../deviceActions";
import { useDeviceArtwork } from "../deviceLibraryContext";
import { useSaveToDevice } from "../hooks/useSaveToDevice";

const ACTION_CLASS = "h-10 w-10 shrink-0 rounded-full";

function AlbumCover({ coverId }: { coverId: string | null }) {
    const url = useDeviceArtwork().get(coverId ?? "");
    return (
        <div className="flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded bg-white/5">
            {url ? (
                <Image src={url} alt="" width={64} height={64} unoptimized />
            ) : (
                <Disc3 aria-hidden className="h-6 w-6 text-gray-400" />
            )}
        </div>
    );
}

/** A changed or missing file can be saved again. A removed one cannot. */
function canSaveAgain(file: SavedFile): boolean {
    return (
        file.libraryStatus !== "removed" &&
        (file.isMissing || file.libraryStatus === "changed")
    );
}

function SavedTrackRow({
    file,
    canReachServer,
    onPlay,
}: {
    file: SavedFile;
    canReachServer: boolean;
    onPlay: () => void;
}) {
    const save = useSaveToDevice();
    const { title } = file.track;
    const problem = describeFileProblem(file);
    return (
        <li className="flex items-center gap-2 py-1">
            <button
                type="button"
                disabled={file.isMissing}
                onClick={onPlay}
                aria-label={`Play ${title}`}
                className="flex min-h-10 min-w-0 flex-1 flex-col justify-center rounded px-2 text-left hover:bg-white/5 disabled:cursor-not-allowed disabled:opacity-60"
            >
                <span className="w-full truncate text-sm text-white">
                    {title}
                </span>
                <span className="w-full truncate text-xs text-gray-400">
                    {formatBytes(file.byteLength)} ·{" "}
                    {QUALITY_LABELS[file.quality]}
                </span>
                {problem && (
                    <span className="flex items-center gap-1 text-xs text-yellow-500">
                        <AlertTriangle aria-hidden className="h-3 w-3" />
                        {problem}
                    </span>
                )}
            </button>
            {canReachServer && canSaveAgain(file) && (
                <Button
                    variant="icon"
                    className={ACTION_CLASS}
                    aria-label={`Save ${title} again`}
                    onClick={() =>
                        void save([file.track], {
                            quality: file.quality,
                            albumOrder: new Map([
                                [file.trackId, file.albumOrder ?? 0],
                            ]),
                        })
                    }
                >
                    <RotateCw className="h-4 w-4" />
                </Button>
            )}
            <Button
                variant="icon"
                className={ACTION_CLASS}
                aria-label={`Remove ${title} from this device`}
                onClick={() =>
                    runDeviceAction(deviceLibrary.remove([file.trackId]))
                }
            >
                <Trash2 className="h-4 w-4" />
            </Button>
        </li>
    );
}

function AlbumHeading({
    album,
    onPlay,
    onRemove,
}: {
    album: SavedAlbum;
    onPlay: () => void;
    onRemove: () => void;
}) {
    const count = album.files.length;
    return (
        <div className="flex items-center gap-3">
            <AlbumCover coverId={album.coverId} />
            <div className="min-w-0 flex-1">
                <h3 className="truncate font-semibold text-white">
                    {album.title}
                </h3>
                <p className="truncate text-sm text-gray-400">
                    {album.artist} · {count} {count === 1 ? "track" : "tracks"}{" "}
                    · {formatBytes(album.byteLength)}
                </p>
            </div>
            <Button
                variant="icon"
                className={ACTION_CLASS}
                aria-label={`Play album ${album.title}`}
                disabled={playableTracks(album.files).length === 0}
                onClick={onPlay}
            >
                <Play className="h-5 w-5 fill-current" />
            </Button>
            <Button
                variant="icon"
                className={ACTION_CLASS}
                aria-label={`Remove album ${album.title} from this device`}
                onClick={onRemove}
            >
                <Trash2 className="h-4 w-4" />
            </Button>
        </div>
    );
}

function SavedAlbumCard({
    album,
    canReachServer,
}: {
    album: SavedAlbum;
    canReachServer: boolean;
}) {
    const { playTracks } = useAudioControls();
    const [isConfirming, setIsConfirming] = useState(false);
    const tracks = playableTracks(album.files);
    const playFrom = (trackId: string) =>
        playTracks(
            tracks,
            Math.max(
                0,
                tracks.findIndex((track) => track.id === trackId),
            ),
        );
    return (
        <li className="rounded-lg border border-white/10 bg-white/[0.03] p-3">
            <AlbumHeading
                album={album}
                onPlay={() => playTracks(tracks, 0)}
                onRemove={() => setIsConfirming(true)}
            />
            <ul className="mt-2">
                {album.files.map((file) => (
                    <SavedTrackRow
                        key={toKeyText(file)}
                        file={file}
                        canReachServer={canReachServer}
                        onPlay={() => playFrom(file.trackId)}
                    />
                ))}
            </ul>
            <ConfirmDialog
                isOpen={isConfirming}
                onClose={() => setIsConfirming(false)}
                onConfirm={() =>
                    runDeviceAction(
                        deviceLibrary.remove(
                            tracksOfAlbum(
                                album,
                                deviceLibrary.getState().transfers,
                            ),
                        ),
                    )
                }
                title="Remove from this device?"
                message={`This removes ${album.title} from this device and stops saving its other tracks. It stays in your library.`}
                confirmText="Remove"
            />
        </li>
    );
}

/** Albums and tracks that are complete on this device. */
export function SavedAlbumList({
    albums,
    canReachServer,
}: {
    albums: readonly SavedAlbum[];
    canReachServer: boolean;
}) {
    return (
        <section aria-label="Saved music">
            <SectionHeader title="Saved music" size="sm" />
            <ul className="space-y-3">
                {albums.map((album) => (
                    <SavedAlbumCard
                        key={album.key}
                        album={album}
                        canReachServer={canReachServer}
                    />
                ))}
            </ul>
        </section>
    );
}
