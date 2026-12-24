import { Download, Send } from "lucide-react";
import { TrackMenuButton } from "@/components/ui/TrackOverflowMenu";
import type { SearchProviderMatch } from "@/lib/searchMatchStore";
import { songDownload } from "../externalAcquisition";
import { useExternalAlbums } from "../hooks/useExternalAlbums";
import type { DiscoverResult } from "../types";

interface ExternalSongActionsProps {
    track: DiscoverResult;
    match: SearchProviderMatch | null;
}

/** Menu items that bring an external song or its album into the library. */
export function ExternalSongActions({
    track,
    match,
}: ExternalSongActionsProps) {
    const { policy, kind, acquire, addAlbumOfSong } = useExternalAlbums();
    const song = songDownload(track, match, policy);
    return (
        <>
            {kind && track.artist && (
                <TrackMenuButton
                    onClick={(e) => {
                        e.stopPropagation();
                        void addAlbumOfSong(track);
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
                        void acquire(song);
                    }}
                    icon={<Download className="h-4 w-4" />}
                    label="Add song to library"
                />
            )}
        </>
    );
}
