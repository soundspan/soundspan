# [2.7.5] Release Notes - 2026-12-13

## Release Summary

2.7.5 replaces the withdrawn 2.7.4 release. It restores the frontend dependencies used in 2.7.3 and keeps playback controls in view as the player loads and opens. It also fixes two fresh-install failures and retains the library, backend and streaming updates prepared for 2.7.4.

## Before you upgrade

**Warning:** If you run a version earlier than 2.0.0, do not upgrade directly
to 2.7.5. Complete the 2.0.0 breaking changes first. See
[Upgrading from an earlier version](#upgrading-from-an-earlier-version).

- Skip 2.7.4. From 2.7.3 or 2.7.4, update the Helm chart or all image pins to 2.7.5 and restart. No database migration or settings change is required. Reload any open player tabs after the update.
- If you upgrade from a version before 2.7.0, read the [2.7.0 release notes](https://github.com/soundspan/soundspan/blob/2.7.5/docs/release-notes/RELEASE_NOTES_2.7.0.md) first.

## Fixed

- The player overlay stays on screen as it opens and closes. Playback buttons stay above the tabs on short screens. In landscape on phones and tablets, the artwork and track details sit beside the controls.
- Desktop playback controls stay centered as audio quality information loads. The player reserves space for Match Vibe while it checks availability.
- The all-in-one image starts with a generated PostgreSQL password and reuses it on restart when no password is supplied.
- Fresh installs report YouTube Music as disabled until settings exist. Opening the player during setup no longer returns a server error from the status check.

## Added

- No new features documented in this release.

## Changed

- The frontend uses the runtime dependencies from 2.7.3, including Next.js 16.4.6, Framer Motion 14.14.0 and React Query 5.108.4.

## Deprecated

- None documented in this release.

## Removed

- Nothing removed in this release.

## Accessibility

- No accessibility improvements documented in this release.

## Admin/Operations

- No admin/operations updates documented in this release.

## Deployment and Distribution

- Docker image: `ghcr.io/soundspan/soundspan`
- Helm chart repository: `https://soundspan.github.io/soundspan`
- Helm chart name: `soundspan`
- Helm chart reference: `soundspan/soundspan`

```bash
helm repo add soundspan https://soundspan.github.io/soundspan
helm repo update
helm upgrade --install soundspan soundspan/soundspan --version 2.7.5
```

## Breaking Changes

- None documented in this release.

## Known Issues

When a track artist differs from the album artist, the scanner can associate the track artist’s MusicBrainz ID with the album artist. This also affects 2.7.3.

## Compatibility and Migration

Compared with 2.7.3, scans and backfills recognize FFmpeg’s extended streamhash output and skip streams with no audio packets. This preserves matches for moved or retagged tracks and prevents unrelated empty streams from matching.
Library scans use music-metadata 13.2.0. The backend uses Axios 1.22.0 and Helmet 9.0.0. The streaming sidecars use FastAPI 0.168.0. TIDAL uses tidalapi 0.9.0 with request backoff. YouTube Music uses Deno 2.9.9 and requires yt-dlp 2026.12.6 or later.

## Upgrading from an earlier version

If you are upgrading from a version earlier than 2.0.0, you must complete the
2.0.0 upgrade before you install 2.7.5. The 2.0.0 release contains breaking
changes that later releases depend on. Read the
[2.0.0 release notes](https://github.com/soundspan/soundspan/blob/2.0.0/docs/release-notes/RELEASE_NOTES_2.0.0.md)
and complete the
[2.0.0 upgrade guide](https://github.com/soundspan/soundspan/blob/2.0.0/docs/UPGRADING_TO_2.0.0.md).

## Full Changelog

- Compare changes: [2.7.3...2.7.5](https://github.com/soundspan/soundspan/compare/2.7.3...2.7.5)
- Full changelog: https://github.com/soundspan/soundspan/blob/2.7.5/CHANGELOG.md
