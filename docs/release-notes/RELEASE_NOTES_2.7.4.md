# [2.7.4] Release Notes - 2026-12-13

## Release Summary

SoundSpan 2.7.4 restores exact matching for moved or retagged songs on systems where FFmpeg produces an extended checksum report. It also prevents empty audio streams from matching unrelated tracks and updates dependencies across the app and streaming services.

## Before you upgrade

**Warning:** If you run a version earlier than 2.0.0, do not upgrade directly
to 2.7.4. Complete the 2.0.0 breaking changes first. See
[Upgrading from an earlier version](#upgrading-from-an-earlier-version).

- If you run 2.7.3, update the images you use and restart the services. No database migration or configuration change is required.
- If you run an earlier 2.x version, check the [upgrade guide](https://github.com/soundspan/soundspan/blob/2.7.4/docs/UPGRADING.md) for any steps that apply to your installation.

## Fixed

- Library scans and backfills preserve audio hashes on FFmpeg versions that emit the extended `streamhash` report. This restores exact matching for moved and retagged tracks.
- Library scans and backfills skip hashing streams with no audio packets to prevent false matches between unrelated tracks.

## Added

- No new features documented in this release.

## Changed

- Library scans and audio hash backfills use `music-metadata` 13.2.0. Scans retain track and disc numbers, album artist credits, MusicBrainz identifiers, and ISRCs.
- The streaming sidecars use FastAPI 0.168.0. TIDAL uses `tidalapi` 0.9.0 with request backoff. YouTube Music uses Deno 2.9.9 and requires `yt-dlp` 2026.12.6 or later.
- The frontend uses Next.js 16.5.1 and Framer Motion 15.0.2. The backend uses Axios 1.22.0 and Helmet 9.0.0.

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
helm upgrade --install soundspan soundspan/soundspan --version 2.7.4
```

## Breaking Changes

- None documented in this release.

## Known Issues

When the track artist differs from the album artist, the scanner can associate the track artist’s MusicBrainz ID with the album artist. This issue also affects 2.7.3.

## Compatibility and Migration

Valid audio hashes remain compatible across the upgrade. The fix prevents new empty-stream hashes. It does not rewrite previously stored hashes or undo earlier matches.

## Upgrading from an earlier version

If you are upgrading from a version earlier than 2.0.0, you must complete the
2.0.0 upgrade before you install 2.7.4. The 2.0.0 release contains breaking
changes that later releases depend on. Read the
[2.0.0 release notes](https://github.com/soundspan/soundspan/blob/2.0.0/docs/release-notes/RELEASE_NOTES_2.0.0.md)
and complete the
[2.0.0 upgrade guide](https://github.com/soundspan/soundspan/blob/2.0.0/docs/UPGRADING_TO_2.0.0.md).

## Full Changelog

- Compare changes: [2.7.3...2.7.4](https://github.com/soundspan/soundspan/compare/2.7.3...2.7.4)
- Full changelog: https://github.com/soundspan/soundspan/blob/2.7.4/CHANGELOG.md
