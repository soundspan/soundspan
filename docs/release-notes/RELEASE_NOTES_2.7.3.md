# [2.7.3] Release Notes - 2026-12-11

## Release Summary

2.7.3 is a security and maintenance release. It fixes a way for any signed-in user to stall the server with one oversized request, and it moves the images to patched dependencies. The rebuilt images also pick up the current Debian security updates, including fixes for ffmpeg, OpenSSL, Kerberos, PAM, zlib, and libtiff. Nothing changes in how soundspan looks or behaves.

## Before you upgrade

**Warning:** If you run a version earlier than 2.0.0, do not upgrade directly
to 2.7.3. Complete the 2.0.0 breaking changes first. See
[Upgrading from an earlier version](#upgrading-from-an-earlier-version).

- If you already run 2.0.x or later, this is a plain rolling update: pull the new images and restart. There are no database migrations, and no setting is required.
- If you upgrade from a version before 2.7.0, read the [2.7.0 release notes](https://github.com/soundspan/soundspan/blob/2.7.3/docs/release-notes/RELEASE_NOTES_2.7.0.md) first.

## Fixed

- None documented in this release.

## Security

- A signed-in user can no longer stall the server by sending a very long artist, title, or album name when matching songs to YouTube Music or TIDAL. The clean-up that runs before a match search slowed down sharply on long text: a 200,000-character name blocked the server for about 15 seconds, during which no other request was answered. Match text is now cut to 1,024 characters before clean-up. Real names are far shorter, so matching results do not change.
- The backend and frontend move to patched versions of `ws`, `cross-spawn`, `minimatch`, `glob`, `engine.io`, `dompurify`, and `effect`, and the Python images move to patched `filelock`, `opentelemetry-api`, `urllib3`, `msgpack`, and `certifi`. These clear every open npm and pip-audit advisory.
- All images are rebuilt on current Debian security updates.

## Added

- None documented in this release.

## Changed

- The frontend moves to Next.js 16.4.6 and framer-motion 14.14.0.
- The TIDAL and YouTube Music sidecars move to FastAPI 0.165.0, pydantic 2.14.4, httpx 0.29.0, uvicorn 0.56.0, yt-dlp 2026.11.23 or newer, and a refreshed Python 3.15 base image.
- These are maintenance updates with no intended behavior change.

## Deprecated

- None documented in this release.

## Removed

- None documented in this release.

## Accessibility

- No accessibility improvements documented in this release.

## Admin/Operations

- No configuration changes. The track-match length limit is built in and has no setting.

## Deployment and Distribution

- Docker image: `ghcr.io/soundspan/soundspan`
- Helm chart repository: `https://soundspan.github.io/soundspan`
- Helm chart name: `soundspan`
- Helm chart reference: `soundspan/soundspan`

```bash
helm repo add soundspan https://soundspan.github.io/soundspan
helm repo update
helm upgrade --install soundspan soundspan/soundspan --version 2.7.3
```

## Breaking Changes

- None documented in this release.

## Known Issues

- None documented in this release.

## Compatibility and Migration

- No manual migration steps required for standard Docker and Helm deployments. There are no database migrations and no new settings.

## Upgrading from an earlier version

If you are upgrading from a version earlier than 2.0.0, you must complete the
2.0.0 upgrade before you install 2.7.3. The 2.0.0 release contains breaking
changes that later releases depend on. Read the
[2.0.0 release notes](https://github.com/soundspan/soundspan/blob/2.0.0/docs/release-notes/RELEASE_NOTES_2.0.0.md)
and complete the
[2.0.0 upgrade guide](https://github.com/soundspan/soundspan/blob/2.0.0/docs/UPGRADING_TO_2.0.0.md).

## Full Changelog

- Compare changes: [2.7.2...2.7.3](https://github.com/soundspan/soundspan/compare/2.7.2...2.7.3)
- Full changelog: https://github.com/soundspan/soundspan/blob/2.7.3/CHANGELOG.md
