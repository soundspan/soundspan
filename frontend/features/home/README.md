# Home Feature Domain

Start-here guide for `frontend/features/home`.

## Start Here

1. Route entrypoints: `frontend/app/explore/page.tsx`, `frontend/app/library/page.tsx`, `frontend/app/page.tsx`, `frontend/app/radio/page.tsx`
2. Primary tests and route entrypoints for this domain are listed below.
3. Targeted verification commands:
- `npm --prefix backend test -- --runInBand src/routes/__tests__/libraryRuntime.test.ts src/routes/__tests__/homepageRuntime.test.ts`
- `npm --prefix frontend run test:component`
- `npm --prefix frontend run test:unit`

## Directory Contents

| Path | Kind |
| --- | --- |
| `components/ArtistsGrid.tsx` | components |
| `components/AudiobooksGrid.tsx` | components |
| `components/ContinueFromDeviceRow.tsx` | components |
| `components/ContinueListening.tsx` | components |
| `components/FeaturedPlaylistsGrid.tsx` | components |
| `components/HomeHero.tsx` | components |
| `components/LibraryRadioStations.tsx` | components |
| `components/libraryRadioStationsGenreSelection.ts` | components |
| `components/MixesGrid.tsx` | components |
| `components/PodcastsGrid.tsx` | components |
| `components/PopularArtistsGrid.tsx` | components |
| `components/RecommendedArtistsGrid.tsx` | Recommended For You cards on Home and Explore. A missing picture loads when its card comes near the viewport. |
| `components/StaticPlaylistCard.tsx` | components |
| `hooks/useArtistSuggestions.ts` | Hides a suggested artist, undoes it and looks up missing pictures |
| `hooks/useHomeData.ts` | hooks |
| `types.ts` | root |

Home also renders `TastePromptCard` from [`listening-preferences`](../listening-preferences/README.md) while the listener's taste setup is pending, and `StationCard` from [`station`](../station/README.md).

## Update Rule

- When adding/removing significant files or changing behavior in this domain, update or verify this README and keep the targeted commands below accurate in the same change set.
