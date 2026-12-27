# Album Feature Domain

Start-here guide for `frontend/features/album`.

## Start Here

1. Route entrypoint: `frontend/app/album/[id]/page.tsx`
2. Primary tests and route entrypoints for this domain are listed below.
3. Targeted verification commands:
- `npm --prefix backend test -- --runInBand src/routes/__tests__/artistsRuntime.test.ts`
- `npm --prefix frontend run test:component`

## Provider track matching

The album and artist views share [provider availability](../../hooks/useProviderStatus.ts) and [matching](../../hooks/useProviderMatches.ts) for the signed-in listener. TIDAL requires a personal connection, unless an admin shares one account with all users. YouTube Music also supports public matching. A visit can reuse a positive status for 60 seconds or an unavailable result for five seconds. Inactive matches expire after one minute. Leaving a view cancels work that has no other observer.

Peer tracks always use their owning server. Discovery albums may include preview paths. Other albums and artist top tracks exclude local files. A known album also excludes an artist top track. Each provider skips recordings with a valid identity on that service.

Matching examines up to 10,000 positions, the library page ceiling. Both providers share one album mapping request. Each uses its first valid persisted result in server order. Remaining tracks use consecutive batches of up to 50 within a 15-second budget per provider. TIDAL takes precedence over YouTube Music regardless of reply order. Partial TIDAL results preserve pending YouTube Music work. A complete TIDAL result cancels the fallback. Failed batches leave completed matches playable. Incomplete work can retry on the next visit.

## Directory Contents

| Path | Kind |
| --- | --- |
| `albumActionVisibility.ts` | action visibility and acquisition policy |
| `albumHydration.ts` | source-specific album hydration |
| `albumPlayback.ts` | playback mapping |
| `components/AlbumActionBar.tsx` | components |
| `components/AlbumHero.tsx` | components |
| `components/AlbumSaveToDevice.tsx` | components |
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
