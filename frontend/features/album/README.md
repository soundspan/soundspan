# Album Feature Domain

Start-here guide for `frontend/features/album`.

## Start Here

1. Route entrypoints: `frontend/app/album/[id]/page.tsx`, `frontend/app/artist/[id]/page.tsx`
2. Primary tests and route entrypoints for this domain are listed below.
3. Targeted verification commands:
- `npm --prefix backend test -- --runInBand src/routes/__tests__/artistsRuntime.test.ts`
- `npm --prefix frontend run test:component`

## TIDAL track matching

The album and artist views share [TIDAL availability](../../hooks/useTidalStatus.ts) and [matching](../../hooks/useTidalMatches.ts) for the signed-in listener. A new visit can reuse a positive status for 60 seconds or an unavailable result for five seconds. Inactive matches expire after one minute. Leaving a view cancels work that has no other observer.

Discovery albums include every track in the matching window. Other albums exclude local files. Matching examines up to 10,000 tracks, the library page ceiling. It uses the first valid persisted result in provider preference order. Remaining tracks use consecutive batches of up to 50 within one 15-second matching budget. A failed batch leaves completed matches playable. Unresolved tracks keep their existing fallback. Incomplete work is eligible for retry on the next visit.

## Directory Contents

| Path | Kind |
| --- | --- |
| `albumActionVisibility.ts` | action visibility and acquisition policy |
| `albumHydration.ts` | source-specific album hydration |
| `albumPlayback.ts` | playback mapping |
| `components/AlbumActionBar.tsx` | components |
| `components/AlbumHero.tsx` | components |
| `components/SimilarAlbums.tsx` | components |
| `components/TrackList.tsx` | components |
| `hooks/useAlbumActions.ts` | hooks |
| `hooks/useAlbumAcquisition.ts` | acquisition hook |
| `hooks/useAlbumData.ts` | hooks |
| `hooks/useAlbumPlaybackActions.ts` | playback and queue hook |
| `hooks/useAlbumPreferenceActions.ts` | album preference hooks |
| `hooks/useAlbumRequest.ts` | hooks |
| `hooks/useTidalGapFill.ts` | hooks |
| `hooks/useTrackDeepLink.ts` | hooks |
| `hooks/useYtMusicGapFill.ts` | hooks |
| `types.ts` | root |

## Update Rule

- When adding/removing significant files or changing behavior in this domain, update or verify this README and keep the targeted commands below accurate in the same change set.
