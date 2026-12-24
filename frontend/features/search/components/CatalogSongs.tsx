import type { CatalogPages } from "../hooks/catalogPages";
import { useLoadMoreOnScroll } from "../hooks/useLoadMoreOnScroll";
import type { DiscoverResult } from "../types";
import { CatalogStatus } from "./CatalogStatus";
import { DiscoverTracksList } from "./DiscoverTracksList";
import { ShowAllLink } from "./ShowAllLink";

const PREVIEW_ROWS = 10;
interface CatalogSongsProps {
    /** Songs to show, without those that the library already lists. */
    songs: DiscoverResult[];
    pages: CatalogPages;
    /** Show every song and load more on scroll, instead of a preview. */
    showAll: boolean;
    showAllHref: string;
}

/** The search page's songs from outside the library. */
export function CatalogSongs({
    songs,
    pages,
    showAll,
    showAllHref,
}: CatalogSongsProps) {
    const canLoad =
        showAll && pages.hasMore && !pages.isLoadingMore && !pages.isHolding;
    const end = useLoadMoreOnScroll(canLoad, songs.length, pages.loadMore);

    if (showAll) {
        return (
            <>
                <DiscoverTracksList tracks={songs} limit={null} windowed />
                <div ref={end} />
                <CatalogStatus pages={pages} what="songs" />
            </>
        );
    }
    return (
        <>
            <DiscoverTracksList tracks={songs} limit={PREVIEW_ROWS} />
            {songs.length === 0 && <CatalogStatus pages={pages} what="songs" />}
            {(songs.length > PREVIEW_ROWS || pages.hasMore) && (
                <ShowAllLink href={showAllHref} label="Show all songs" />
            )}
        </>
    );
}
