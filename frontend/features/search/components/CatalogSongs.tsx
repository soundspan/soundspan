import Link from "next/link";
import { ChevronRight } from "lucide-react";
import type { CatalogPages } from "../hooks/catalogPages";
import { useLoadMoreOnScroll } from "../hooks/useLoadMoreOnScroll";
import type { DiscoverResult } from "../types";
import { CatalogStatus } from "./CatalogStatus";
import { DiscoverTracksList } from "./DiscoverTracksList";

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
            {(songs.length > PREVIEW_ROWS || pages.hasMore) && (
                <div data-tv-section="search-show-all-songs">
                    <Link
                        href={showAllHref}
                        data-tv-card
                        data-tv-card-index={0}
                        className="group mt-2 inline-flex items-center gap-1 px-3 text-sm font-semibold text-gray-400 transition-colors hover:text-white"
                    >
                        Show all songs
                        <ChevronRight className="w-4 h-4 group-hover:translate-x-1 transition-transform" />
                    </Link>
                </div>
            )}
        </>
    );
}
