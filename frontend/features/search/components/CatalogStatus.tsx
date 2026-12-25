import type { CatalogProvider } from "@/lib/api/catalogSearch";

const PROVIDER_NAMES: Record<CatalogProvider, string> = {
    deezer: "Deezer",
    tidal: "TIDAL",
    youtube: "YouTube Music",
    lastfm: "Last.fm",
};

interface CatalogStatusProps {
    pages: {
        isSearching: boolean;
        isLoadingMore?: boolean;
        failedProviders: CatalogProvider[];
    };
    what: "songs" | "albums" | "artists";
}

/** Say that a full list still loads, or which catalogs did not answer. */
export function CatalogStatus({ pages, what }: CatalogStatusProps) {
    const { isSearching, isLoadingMore, failedProviders } = pages;
    const failed = failedProviders.map((name) => PROVIDER_NAMES[name]);
    const text =
        isSearching || isLoadingMore
            ? `Loading more ${what}...`
            : failed.length > 0
              ? `No answer from ${failed.join(", ")}. Some ${what} may be missing.`
              : null;
    return (
        <p role="status" className="px-3 py-2 text-sm text-gray-400">
            {text}
        </p>
    );
}
