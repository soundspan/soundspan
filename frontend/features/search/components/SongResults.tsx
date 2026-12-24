import type { useRemoteTrackAcquisition } from "@/features/library/hooks/useRemoteTrackAcquisition";
import type { selectSearchSongGroups } from "../searchSongGroups";
import type { CatalogSongs as CatalogSongPages } from "../hooks/useCatalogSongs";
import { CatalogSongs } from "./CatalogSongs";
import { LibraryTracksList } from "./LibraryTracksList";
import { SongsSubheading } from "./SongsSubheading";
import { StreamingLikesList } from "./StreamingLikesList";

interface SongResultsProps {
    groups: ReturnType<typeof selectSearchSongGroups>;
    catalogPages: Omit<CatalogSongPages, "songs">;
    acquisition: ReturnType<typeof useRemoteTrackAcquisition>;
    showLibrary: boolean;
    showAll: boolean;
    showAllHref: string;
}

/** Library songs first, then liked streaming songs, then songs from catalogs. */
export function SongResults({
    groups,
    catalogPages,
    acquisition,
    showLibrary,
    showAll,
    showAllHref,
}: SongResultsProps) {
    const { libraryTracks, streamingTracks, unownedDiscoverTracks } = groups;
    const hasOwnGroups =
        (showLibrary && libraryTracks.length > 0) || streamingTracks.length > 0;
    return (
        <>
            {showLibrary && libraryTracks.length > 0 && (
                <LibraryTracksList
                    tracks={libraryTracks}
                    limit={showAll ? null : 10}
                />
            )}
            <StreamingLikesList
                tracks={streamingTracks}
                acquisitionPolicy={acquisition.policy}
                onAcquire={acquisition.acquire}
            />
            {unownedDiscoverTracks.length > 0 && (
                <>
                    {hasOwnGroups && (
                        <SongsSubheading>More songs</SongsSubheading>
                    )}
                    <CatalogSongs
                        songs={unownedDiscoverTracks}
                        pages={catalogPages}
                        showAll={showAll}
                        showAllHref={showAllHref}
                    />
                </>
            )}
        </>
    );
}
