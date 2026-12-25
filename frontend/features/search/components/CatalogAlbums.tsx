import { SectionHeader } from "@/components/layout/SectionHeader";
import type { ExternalAlbum } from "../catalogMerge";
import { type CatalogPages, hasCatalogActivity } from "../hooks/catalogPages";
import { useExternalAlbums } from "../hooks/useExternalAlbums";
import { useLoadMoreOnScroll } from "../hooks/useLoadMoreOnScroll";
import { CatalogAlbumCard } from "./CatalogAlbumCard";
import { CatalogStatus } from "./CatalogStatus";
import { ShowAllLink } from "./ShowAllLink";

const PREVIEW_ALBUMS = 10;

interface CatalogAlbumsProps {
    /** The search text. */
    query: string;
    albums: ExternalAlbum[];
    pages: CatalogPages;
    /** Show every album and load more on scroll, instead of a preview. */
    showAll: boolean;
    showAllHref: string;
}

/** The search page's albums from outside the library. */
export function CatalogAlbums({
    query,
    albums,
    pages,
    showAll,
    showAllHref,
}: CatalogAlbumsProps) {
    const actions = useExternalAlbums(query);
    const canLoad =
        showAll && pages.hasMore && !pages.isLoadingMore && !pages.isHolding;
    const end = useLoadMoreOnScroll(canLoad, albums.length, pages.loadMore);
    // The albums above can hold the whole first page. Later pages then still
    // need the link to the full list.
    const hasLaterAlbums = pages.hasMore && !pages.isHolding;
    const hasNews = showAll
        ? hasCatalogActivity(pages)
        : hasLaterAlbums || pages.failedProviders.length > 0;
    if (albums.length === 0 && !hasNews) return null;

    const hasMoreToShow =
        !showAll && (albums.length > PREVIEW_ALBUMS || pages.hasMore);
    // Without more albums, no link leads to the full list that names a failure.
    const showsStatus =
        showAll ||
        albums.length === 0 ||
        (!hasMoreToShow && pages.failedProviders.length > 0);
    const visible = showAll ? albums : albums.slice(0, PREVIEW_ALBUMS);
    return (
        <section>
            <SectionHeader
                title="More albums"
                rightAction={
                    hasMoreToShow ? (
                        <ShowAllLink href={showAllHref} />
                    ) : undefined
                }
            />
            <div
                className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 2xl:grid-cols-8 3xl:grid-cols-10 gap-4"
                // A section without cards would stop a remote.
                data-tv-section={
                    visible.length > 0
                        ? "search-results-catalog-albums"
                        : undefined
                }
            >
                {visible.map((album, index) => (
                    <CatalogAlbumCard
                        key={album.id}
                        album={album}
                        index={index}
                        actions={actions}
                    />
                ))}
            </div>
            {showAll && <div ref={end} />}
            {showsStatus && <CatalogStatus pages={pages} what="albums" />}
        </section>
    );
}
