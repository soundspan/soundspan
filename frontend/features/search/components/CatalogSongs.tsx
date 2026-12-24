import Link from "next/link";
import { ChevronRight } from "lucide-react";
import type { CatalogProvider } from "@/lib/api/catalogSearch";
import type { CatalogSongs as CatalogSongPages } from "../hooks/useCatalogSongs";
import { useLoadMoreOnScroll } from "../hooks/useLoadMoreOnScroll";
import type { DiscoverResult } from "../types";
import { DiscoverTracksList } from "./DiscoverTracksList";

const PREVIEW_ROWS = 10;
const PROVIDER_NAMES: Record<CatalogProvider, string> = {
    deezer: "Deezer",
    tidal: "TIDAL",
    youtube: "YouTube Music",
    lastfm: "Last.fm",
};

interface CatalogSongsProps {
    /** Songs to show, without those that the library already lists. */
    songs: DiscoverResult[];
    pages: Omit<CatalogSongPages, "songs">;
    /** Show every song and load more on scroll, instead of a preview. */
    showAll: boolean;
    showAllHref: string;
}

function CatalogStatus({ pages }: Pick<CatalogSongsProps, "pages">) {
    const { isSearching, isLoadingMore, failedProviders } = pages;
    const failed = failedProviders.map((name) => PROVIDER_NAMES[name]);
    const text =
        isSearching || isLoadingMore
            ? "Loading more songs..."
            : failed.length > 0
              ? `No answer from ${failed.join(", ")}. Some songs may be missing.`
              : null;
    return (
        <p role="status" className="px-3 py-2 text-sm text-gray-400">
            {text}
        </p>
    );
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
                <CatalogStatus pages={pages} />
            </>
        );
    }
    return (
        <>
            <DiscoverTracksList tracks={songs} limit={PREVIEW_ROWS} />
            {songs.length === 0 && <CatalogStatus pages={pages} />}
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
