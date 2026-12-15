# Podcast Feature Domain

Start-here guide for `frontend/features/podcast`.

## Start Here

1. Route entrypoints include `frontend/app/podcasts/page.tsx`, `frontend/app/podcasts/genre/[genreId]/page.tsx` and `frontend/app/podcasts/[id]/page.tsx`.
2. Primary tests and route entrypoints for this domain are listed below.
3. Targeted verification commands:
- `npm --prefix backend test -- --runInBand src/routes/__tests__/podcastsCoreRuntime.test.ts src/routes/__tests__/podcastsDiscoveryRuntime.test.ts`
- `npm --prefix backend test -- --runInBand src/services/__tests__/podcastDownloadRuntime.test.ts`
- `(cd frontend && node --test --import tsx tests/unit/apiPodcastGenre.test.ts)`
- `(cd frontend && node --test --experimental-test-module-mocks --import tsx --import ./tests/componentTestEnv.ts tests/component/usePodcastGenre.component.test.ts)`
- `npm --prefix frontend run test:journeys`

## Genre discovery

Genre links open a preview or an existing subscription. Artwork has an empty text alternative because the adjacent title names the link. The query owns cancellation and loads 20 results per page up to the backend limit of 200. The grid keeps the first occurrence of each show. An offline query waits for a connection. An HTTP or response validation failure keeps the existing links and offers a retry. The backend can return an empty list on provider failure, so the client cannot distinguish that response from an empty result.

## Directory Contents

| Path | Kind |
| --- | --- |
| `components/ContinueListening.tsx` | components |
| `components/EpisodeList.tsx` | components |
| `components/EpisodeOverflowMenu.tsx` | components |
| `components/index.ts` | components |
| `components/PodcastActionBar.tsx` | components |
| `components/PodcastHero.tsx` | components |
| `components/PreviewEpisodes.tsx` | components |
| `components/SimilarPodcasts.tsx` | components |
| `hooks/index.ts` | hooks |
| `hooks/usePodcastActions.ts` | hooks |
| `hooks/usePodcastData.ts` | hooks |
| `hooks/usePodcastGenre.ts` | hooks |
| `index.ts` | root |
| `types.ts` | root |
| `utils.ts` | root |

## Update Rule

- When adding/removing significant files or changing behavior in this domain, update or verify this README and keep the targeted commands below accurate in the same change set.
