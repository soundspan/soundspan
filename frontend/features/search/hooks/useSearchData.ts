import { MAX_CATALOG_QUERY_LENGTH } from "@/lib/api/catalogSearch";
import {
    useSearchQuery,
    useDiscoverSearchQuery,
    useDiscoverSimilarArtistsQuery,
} from "@/hooks/useQueries";
import type { SearchResult, DiscoverResult, AliasInfo } from "../types";
import { deriveDiscoverySelection } from "../discoverySelection";
import { type CatalogAlbums, useCatalogAlbums } from "./useCatalogAlbums";
import { useCatalogArtists } from "./useCatalogArtists";
import { type CatalogSongs, useCatalogSongs } from "./useCatalogSongs";
import { useMemo } from "react";

const PODCAST_LIMIT = 20;
const NO_ALBUMS: CatalogAlbums["albums"] = [];

interface UseSearchDataProps {
    query: string;
    libraryType?:
        "all" | "artists" | "albums" | "tracks" | "audiobooks" | "podcasts";
    discoverType?: "music" | "podcasts" | "all";
    libraryLimit?: number;
    similarArtistsLimit?: number;
    source?: "all" | "local" | "peers";
}

interface UseSearchDataReturn {
    libraryResults: SearchResult | null;
    discoverResults: DiscoverResult[];
    /** Loading state of the external songs in `discoverResults`. */
    catalogPages: Omit<CatalogSongs, "songs">;
    /** Albums from outside the library, with their loading state. */
    catalogAlbums: CatalogAlbums;
    /** Loading state of the external artists in `discoverResults`. */
    artistPages: Pick<CatalogSongs, "isSearching" | "failedProviders">;
    similarArtists: DiscoverResult[];
    aliasInfo: AliasInfo | null;
    isLibrarySearching: boolean;
    isDiscoverSearching: boolean;
    hasSearched: boolean;
}

/**
 * Executes useSearchData.
 */
export function useSearchData({
    query,
    libraryType = "all",
    discoverType = "all",
    libraryLimit = 20,
    similarArtistsLimit = 6,
    source = "all",
}: UseSearchDataProps): UseSearchDataReturn {
    const {
        data: libraryResults,
        isLoading: isLibrarySearching,
        isFetching: isLibraryFetching,
    } = useSearchQuery(query, libraryType, libraryLimit, source);

    const searchText = query.trim();
    const searchesMusic =
        discoverType !== "podcasts" &&
        searchText.length >= 2 &&
        searchText.length <= MAX_CATALOG_QUERY_LENGTH;
    const { songs, ...songPages } = useCatalogSongs(searchText, searchesMusic);
    const { albums, ...albumPages } = useCatalogAlbums(
        searchText,
        searchesMusic,
    );
    // Library music removes its external copies. Show external songs and albums
    // only once the library has answered, so that nothing disappears from the
    // screen.
    const catalogPages = {
        ...songPages,
        isHolding: songPages.isHolding || isLibrarySearching,
    };
    const catalogAlbums = {
        ...albumPages,
        albums: isLibrarySearching ? NO_ALBUMS : albums,
        isHolding: albumPages.isHolding || isLibrarySearching,
    };
    const { artists, ...artistPages } = useCatalogArtists(
        searchText,
        searchesMusic,
    );
    const aliasInfo = artistPages.alias;
    const { data: podcastData, isFetching: isPodcastFetching } =
        useDiscoverSearchQuery(query, "podcasts", PODCAST_LIMIT);

    const discoverResults = useMemo<DiscoverResult[]>(
        () => [
            ...artists,
            ...(isLibrarySearching ? [] : songs),
            ...(podcastData?.results ?? []),
        ],
        [artists, isLibrarySearching, songs, podcastData],
    );

    // Derive top artist for the similar artists query, using the same
    // exact-match-aware selection the search page shows as the top result.
    const topArtist = useMemo(() => {
        const selection = deriveDiscoverySelection({
            discoverResults,
            query,
            aliasCanonical: aliasInfo?.canonical,
            libraryTopName: null,
            showDiscover: true,
        });
        const seed = selection.topArtist;
        return seed ? { name: seed.name, mbid: seed.mbid || "" } : null;
    }, [discoverResults, query, aliasInfo]);

    // Separate query for similar artists -- fires after discover results load
    const { data: similarData } = useDiscoverSimilarArtistsQuery(
        topArtist?.name || "",
        topArtist?.mbid || "",
        similarArtistsLimit,
    );

    const similarArtists = useMemo(() => {
        return similarData?.similarArtists || [];
    }, [similarData]);

    const hasSearched = query.trim().length >= 2;

    return {
        libraryResults: libraryResults || null,
        discoverResults,
        catalogPages,
        catalogAlbums,
        artistPages,
        similarArtists,
        aliasInfo,
        isLibrarySearching: isLibrarySearching || isLibraryFetching,
        isDiscoverSearching:
            catalogPages.isSearching ||
            artistPages.isSearching ||
            catalogAlbums.isSearching ||
            isPodcastFetching,
        hasSearched,
    };
}
