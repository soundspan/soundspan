import { useState } from "react";
import { Download, Send } from "lucide-react";
import { TrackMenuButton } from "@/components/ui/TrackOverflowMenu";
import type { SearchProviderMatch } from "@/lib/searchMatchStore";
import { songDownload } from "../externalAcquisition";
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
 * mount when the menu opens and keep what they knew then, because a late result
 * or right would move an item under the pointer. The server checks the rights.
 */
export function ExternalSongActions({
    rowKey,
    ...current
}: ExternalSongActionsProps) {
    const { addSong, addAlbum, ...rights } = useExternalAlbums();
    const [{ track, match, policy, kind }] = useState({
        ...current,
        ...rights,
    });
    const song = songDownload(track, match, policy);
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
            {song && (
                <TrackMenuButton
                    onClick={(e) => {
                        e.stopPropagation();
                        void addSong(song, rowKey);
                    }}
                    icon={<Download className="h-4 w-4" />}
                    label="Add song to library"
                />
            )}
        </>
    );
}
