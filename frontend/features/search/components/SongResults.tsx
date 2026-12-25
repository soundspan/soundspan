import type { useRemoteTrackAcquisition } from "@/features/library/hooks/useRemoteTrackAcquisition";
import type { selectSearchSongGroups } from "../searchSongGroups";
import type { CatalogSongs as CatalogSongPages } from "../hooks/useCatalogSongs";
import { CatalogSongs, PREVIEW_ROWS } from "./CatalogSongs";
import { LibraryTracksList } from "./LibraryTracksList";
import { ShowAllLink } from "./ShowAllLink";
import { SongsSubheading } from "./SongsSubheading";
import { StreamingLikesList } from "./StreamingLikesList";

/**
 * Report whether the external songs have a place on the page. The full list
 * stays without rows, so that it can load further pages and name the catalogs
 * that did not answer. The preview then links to it or names them itself.
 */
export function offersCatalogSongs(
    songCount: number,
    pages: Omit<CatalogSongPages, "songs">,
    { showDiscover, showAll }: { showDiscover: boolean; showAll: boolean },
): boolean {
    if (songCount > 0) return true;
    const hasFailure = pages.failedProviders.length > 0;
    return (
        showDiscover &&
        (pages.hasMore || hasFailure || (showAll && pages.isSearching))
    );
}

interface SongResultsProps {
    groups: ReturnType<typeof selectSearchSongGroups>;
    catalogPages: Omit<CatalogSongPages, "songs">;
    acquisition: ReturnType<typeof useRemoteTrackAcquisition>;
    showLibrary: boolean;
    showDiscover: boolean;
    showAll: boolean;
    showAllHref: string;
}

/** Library songs first, then liked streaming songs, then songs from catalogs. */
export function SongResults({
    groups,
    catalogPages,
    acquisition,
    showLibrary,
    showDiscover,
    showAll,
    showAllHref,
}: SongResultsProps) {
    const { libraryTracks, streamingTracks, unownedDiscoverTracks } = groups;
    const showsCatalogs = offersCatalogSongs(
        unownedDiscoverTracks.length,
        catalogPages,
        { showDiscover, showAll },
    );
    const hasMoreSongs =
        (showLibrary && libraryTracks.length > PREVIEW_ROWS) ||
        (showsCatalogs &&
            (unownedDiscoverTracks.length > PREVIEW_ROWS ||
                catalogPages.hasMore));
    const hasOwnGroups =
        (showLibrary && libraryTracks.length > 0) || streamingTracks.length > 0;
    return (
        <>
            {showLibrary && libraryTracks.length > 0 && (
                <LibraryTracksList
                    tracks={libraryTracks}
                    limit={showAll ? null : PREVIEW_ROWS}
                />
            )}
            <StreamingLikesList
                tracks={streamingTracks}
                acquisitionPolicy={acquisition.policy}
                onAcquire={acquisition.acquire}
            />
            {showsCatalogs && (
                <>
                    {hasOwnGroups && unownedDiscoverTracks.length > 0 && (
                        <SongsSubheading>More songs</SongsSubheading>
                    )}
                    <CatalogSongs
                        songs={unownedDiscoverTracks}
                        pages={catalogPages}
                        showAll={showAll}
                    />
                </>
            )}
            {!showAll && hasMoreSongs && (
                <ShowAllLink href={showAllHref} label="Show all songs" />
            )}
        </>
    );
}
