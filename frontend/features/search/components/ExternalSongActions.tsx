import { useRef, useState } from "react";
import { Download, Send } from "lucide-react";
import { toast } from "sonner";
import { TrackMenuButton } from "@/components/ui/TrackOverflowMenu";
import type { SearchProviderMatch } from "@/lib/searchMatchStore";
import { type SongDownload, songDownload } from "../externalAcquisition";
import { useExternalAlbums } from "../hooks/useExternalAlbums";
import type { DiscoverResult } from "../types";

interface ExternalSongActionsProps {
    /** Stable key of the row. */
    rowKey: string;
    track: DiscoverResult;
    match: SearchProviderMatch | null;
}

/**
 * Menu items that bring an external song or its album into the library. They
 * mount when the menu opens and stay as they are then, because a late result or
 * right would move an item under the pointer. The server checks the rights.
 */
export function ExternalSongActions({
    rowKey,
    ...current
}: ExternalSongActionsProps) {
    const actions = useExternalAlbums();
    const [shown] = useState({ ...current, ...actions });
    const { track, match, policy, kind, addSong, addAlbum } = shown;
    const hasSong = songDownload(track, match, policy) !== null;
    // A late catalog can show that the matched recording is another one.
    // A second click must not bring the song in from another service.
    const chosen = useRef<SongDownload | null>(null);
    const addCurrentSong = () => {
        chosen.current ??= songDownload(current.track, current.match, policy);
        if (chosen.current) return addSong(chosen.current, rowKey);
        toast.info("This song is no longer available from a service");
    };
    // Last.fm names no album. A guess could bring in the wrong one.
    const { artist, album } = track;
    return (
        <>
            {kind && artist && album && (
                <TrackMenuButton
                    onClick={(e) => {
                        e.stopPropagation();
                        void addAlbum({
                            artist,
                            title: album,
                            track: track.name,
                        });
                    }}
                    icon={
                        kind === "request-album" ? (
                            <Send className="h-4 w-4" />
                        ) : (
                            <Download className="h-4 w-4" />
                        )
                    }
                    label={
                        kind === "request-album"
                            ? "Request album"
                            : "Add album to library"
                    }
                />
            )}
            {hasSong && (
                <TrackMenuButton
                    onClick={(e) => {
                        e.stopPropagation();
                        void addCurrentSong();
                    }}
                    icon={<Download className="h-4 w-4" />}
                    label="Add song to library"
                />
            )}
        </>
    );
}
