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
    const searchesMusic = discoverType !== "podcasts" && searchText.length >= 2;
    const { songs, ...catalogPages } = useCatalogSongs(
        searchText,
        searchesMusic,
    );
    const catalogAlbums = useCatalogAlbums(searchText, searchesMusic);
    const catalogArtists = useCatalogArtists(searchText, searchesMusic);
    const aliasInfo = catalogArtists.alias;
    const { data: podcastData, isFetching: isPodcastFetching } =
        useDiscoverSearchQuery(query, "podcasts", PODCAST_LIMIT);

    const discoverResults = useMemo<DiscoverResult[]>(
        () => [
            ...catalogArtists.artists,
            ...songs,
            ...(podcastData?.results ?? []),
        ],
        [catalogArtists.artists, songs, podcastData],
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
        similarArtists,
        aliasInfo,
        isLibrarySearching: isLibrarySearching || isLibraryFetching,
        isDiscoverSearching:
            catalogPages.isSearching ||
            catalogArtists.isSearching ||
            catalogAlbums.isSearching ||
            isPodcastFetching,
        hasSearched,
    };
}
