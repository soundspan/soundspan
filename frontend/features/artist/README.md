# Artist Feature Domain

Start-here guide for `frontend/features/artist`.

## Start Here

1. Route entrypoints: `frontend/app/album/[id]/page.tsx`, `frontend/app/artist/[id]/page.tsx`
2. Primary tests and route entrypoints for this domain are listed below.
3. Targeted verification commands:
- `npm --prefix backend test -- --runInBand src/routes/__tests__/artistsRuntime.test.ts`
- `npm --prefix frontend run test:component`

## Directory Contents

| Path | Kind |
| --- | --- |
| `components/ArtistActionBar.tsx` | components |
| `components/ArtistBio.tsx` | components |
| `components/ArtistHero.tsx` | components |
| `components/AvailableAlbums.tsx` | components |
| `components/Discography.tsx` | components |
| `components/index.ts` | components |
| `components/PopularTracks.tsx` | components |
| `components/SimilarArtists.tsx` | components |
| `hooks/index.ts` | hooks |
| `hooks/useArtistActions.ts` | hooks |
| `hooks/useArtistAlbumRequests.ts` | hooks |
| `hooks/useArtistData.ts` | hooks |
| `hooks/useDownloadActions.ts` | hooks |
| `hooks/useTidalTopTracks.ts` | [Listener-scoped matching](../album/README.md#provider-track-matching) for gaps without a known album. Discovery artists can use an MBID. |
| `hooks/useTrackAlbumResolutions.ts` | hooks |
| `hooks/useYtMusicTopTracks.ts` | YouTube Music fallback for positions without a TIDAL match |
| `artistAlbumVisibility.ts` | root |
| `types.ts` | root |

## Update Rule

- When adding/removing significant files or changing behavior in this domain, update or verify this README and keep the targeted commands below accurate in the same change set.
