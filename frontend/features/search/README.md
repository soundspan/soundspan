# Search Feature Domain

Start-here guide for `frontend/features/search`.

## Start Here

1. Route entrypoints: `frontend/app/search/page.tsx`; Trending Now on `frontend/app/explore/page.tsx` reuses the song row
2. Primary tests and route entrypoints for this domain are listed below.
3. Targeted verification commands:
- `npm --prefix backend test -- --runInBand src/routes/__tests__/searchRuntime.test.ts src/routes/__tests__/searchCatalog.test.ts src/routes/__tests__/browseRuntime.test.ts`
- `npm --prefix backend test -- --runInBand src/services/__tests__/searchService.test.ts`

## Directory Contents

| Path | Kind |
| --- | --- |
| `components/AliasResolutionBanner.tsx` | components |
| `components/CatalogAlbumCard.tsx` | components |
| `components/CatalogAlbums.tsx` | components |
| `components/CatalogSongs.tsx` | components |
| `components/CatalogStatus.tsx` | components |
| `components/DiscoverPodcastsGrid.tsx` | components |
| `components/DiscoverTrackRow.tsx` | components |
| `components/DiscoverTracksList.tsx` | components |
| `components/EmptyState.tsx` | components |
| `components/ExternalSongActions.tsx` | components |
| `components/LibraryAlbumsGrid.tsx` | components |
| `components/LibraryAudiobooksGrid.tsx` | components |
| `components/LibraryPodcastsGrid.tsx` | components |
| `components/LibraryTracksList.tsx` | components |
| `components/SearchFilters.tsx` | components |
| `components/ShowAllLink.tsx` | components |
| `components/SimilarArtistsGrid.tsx` | components |
| `components/SongResults.tsx` | components |
| `components/SongsSubheading.tsx` | components |
| `components/SoulseekResults.tsx` | components |
| `components/SoulseekSongsList.tsx` | components |
| `components/StreamingLikesList.tsx` | components |
| `components/TopResult.tsx` | components |
| `components/TopResultAndSongs.tsx` | components |
| `components/TVSearchInput.tsx` | components |
| `components/YouTubePlaylistPreviewCard.tsx` | components |
| `components/YouTubePreviewCard.tsx` | components |
| `hooks/catalogPages.ts` | hooks |
| `hooks/useCatalogAlbums.ts` | hooks |
| `hooks/useCatalogArrivals.ts` | hooks |
| `hooks/useCatalogArtists.ts` | hooks |
| `hooks/useCatalogSongs.ts` | hooks |
| `hooks/useExternalAlbums.ts` | hooks |
| `hooks/useLoadMoreOnScroll.ts` | hooks |
| `hooks/useProviderPages.ts` | hooks |
| `hooks/useSearchData.ts` | hooks |
| `hooks/useStreamingMatches.ts` | streaming copy of each external song, shared with Trending Now on Explore |
| `hooks/useSearchTrackMatches.ts` | hooks |
| `hooks/useSoulseekSearch.ts` | hooks |
| `hooks/useYouTubePlaylist.ts` | hooks |
| `hooks/useYouTubeUrl.ts` | hooks |
| `albumIdentity.ts` | root |
| `catalogMerge.ts` | root |
| `discoverTrackPlayback.ts` | root |
| `discoverySelection.ts` | root |
| `externalAcquisition.ts` | root |
| `searchAlbumGroups.ts` | root |
| `searchSongGroups.ts` | root |
| `songDedup.ts` | root |
| `songIdentity.ts` | root |
| `types.ts` | root |

## Update Rule

- When adding/removing significant files or changing behavior in this domain, update or verify this README and keep the targeted commands below accurate in the same change set.
