# Explore Feature Domain

Start-here guide for `frontend/features/explore`.

## Start Here

1. Route entrypoints: `frontend/app/explore/page.tsx`, `frontend/app/explore/tidal-mix/[id]/page.tsx`, `frontend/app/explore/tidal-playlist/[id]/page.tsx`
2. Primary tests and route entrypoints for this domain are listed below.
3. Targeted verification commands:
- `npm --prefix backend test -- --runInBand src/routes/__tests__/libraryRuntime src/routes/__tests__/homepageRuntime.test.ts`
- `npm --prefix frontend run test:component`
- `npm --prefix frontend run test:unit`

## Directory Contents

| Path | Kind |
| --- | --- |
| `browseTrack.tsx` | shared TIDAL browse track types, mappers, and list |
| `browseCollectionCopy.ts` | pure copy + duration formatting for browse collection pages |
| `hooks/useBrowseCollection.ts` | hooks |
| `hooks/useBrowseCollectionActions.ts` | hooks |
| `components/BrowseCard.tsx` | components |
| `components/BrowseCollectionPage.tsx` | components |
| `components/FeaturedShelvesSection.tsx` | components |
| `components/ExploreDegradedNotice.tsx` | components |
| `components/MadeForYouSection.tsx` | components |
| `components/MoodPills.tsx` | components |
| `components/MoodsGenresSection.tsx` | components |
| `components/PersonalShelves.tsx` | Recommended For You and New Releases For You, directly below Made For You. A placeholder keeps the place of a loading shelf |
| `components/ProviderTabSection.tsx` | components |
| `components/TidalFeaturedShelvesSection.tsx` | components |
| `components/TidalMixesSection.tsx` | components |
| `components/TidalMoodsGenresSection.tsx` | components |
| `components/TrendingSongs.tsx` | Trending Now: chart songs in a grid, with the row and the matching of [search](../search/README.md). Asks streaming services only near the viewport |
| `components/YtMusicMixesSection.tsx` | components |
| `genreClassification.ts` | root |
| `hooks/useExploreData.ts` | hooks |
| `hooks/useTidalExploreEnabled.ts` | Requires the listener's TIDAL connection and Explore preference. A shared account ignores the preference. [Personal browse queries](../../hooks/usePersonalBrowse.ts) isolate TIDAL pages and YouTube Music mixes by listener. A confirmed connection reuses its pages. Relinking in Settings, or a connection check that finds the link gone, discards them. They cancel abandoned reads and hide results during connection checks or after a failed refresh. |
| `hooks/useTrendingSongs.ts` | hooks |
| `hooks/useUserSettingsExplorePrefs.ts` | Cache only the two [Explore preferences](../../lib/explorePreferences.ts) for the active listener. Keep providers hidden until preferences load. A confirmed save cancels older reads and updates both flags. |

## Update Rule

- When adding/removing significant files or changing behavior in this domain, update or verify this README and keep the targeted commands below accurate in the same change set.
