# Discover Feature Domain

Start-here guide for `frontend/features/discover`.

## Start Here

1. Route entrypoints: `frontend/app/discover/page.tsx`, `frontend/app/mix/[id]/page.tsx`
2. Primary tests and route entrypoints for this domain are listed below.
3. Targeted verification commands:
- `npm --prefix backend test -- --runInBand src/routes/__tests__/discoverRuntime.test.ts src/routes/__tests__/mixesRuntime.test.ts`
- `npm --prefix backend test -- --runInBand src/services/__tests__/hybridSimilarity.test.ts src/services/discovery/__tests__/discoveryRecommendationsService.test.ts`
- `npm --prefix frontend run test:unit`
- `(cd frontend && node --test --experimental-test-module-mocks --import tsx --import ./tests/componentTestEnv.ts tests/component/providerGapFillHooks.component.test.ts)`

## Playback sources

Discover Weekly skips provider checks for local lists. Only unavailable tracks with a title and artist need a search. The album, artist and Discover views share provider status per listener. The playback choice follows the original track position, even for repeated IDs. A verified TIDAL match takes priority over a public YouTube Music match.

After an outage, changing the search inputs retries expired availability checks. Like and similarity changes keep existing matches. Changing accounts or disconnecting a provider retires its personal matches.

## Directory Contents

| Path | Kind |
| --- | --- |
| `components/DiscoverActionBar.tsx` | components |
| `components/DiscoverHero.tsx` | components |
| `components/DiscoverSettings.tsx` | components |
| `components/HowItWorks.tsx` | components |
| `components/TrackList.tsx` | components |
| `components/UnavailableAlbums.tsx` | components |
| `hooks/useDiscoverActions.ts` | hooks |
| `hooks/useDiscoverData.ts` | hooks |
| `hooks/useDiscoverProviderGapFill.ts` | hooks |
| `hooks/usePreviewPlayer.ts` | hooks |
| `types.ts` | root |

## Update Rule

- When adding/removing significant files or changing behavior in this domain, update or verify this README and keep the targeted commands below accurate in the same change set.
