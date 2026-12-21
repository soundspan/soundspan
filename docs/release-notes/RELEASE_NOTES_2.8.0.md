# [2.8.0] Release Notes - 2026-12-21

## Release Summary

Soundspan 2.8.0 supports recordings over 2 GiB, improves playback and queue handling, and adds an Imports tab for admins. Audiobook search uses the libraries available to the configured Audiobookshelf user. This release also updates container security packages and better separates listener data on shared devices.

## Before you upgrade

**Warning:** If you run a version earlier than 2.0.0, do not upgrade directly
to 2.8.0. Complete the 2.0.0 breaking changes first. See
[Upgrading from an earlier version](#upgrading-from-an-earlier-version).

- From 2.7.x, back up first and allow for a longer first startup. Soundspan automatically migrates the database to support files over 2 GiB. The service is unavailable during migration.
- All-in-One users can stop the container, update the image and start it again. No manual SQL is required.
- Split Compose and Kubernetes users must stop all old application instances, workers and analyzers. Start one upgraded backend and wait for migration to finish before starting the other services. Read the [upgrade guide](https://github.com/soundspan/soundspan/blob/2.8.0/docs/UPGRADING.md#recording-size-migration) before upgrading.

The migration widens two file size columns. PostgreSQL locks and rewrites `Track` and `TranscodedFile` and rebuilds their indexes. The five-second timeout covers each lock attempt only. Allow up to twice the space of those tables and indexes, plus room for write-ahead logs. Keep a verified backup and the existing data volume.

## Playback and library

- Pause, resume and seek respect your latest action while audio buffers. Switching tracks cancels pending work.
- Shuffle preloads the correct song. Shuffle and generated playlists avoid consecutive tracks by the same artist when possible.
- Volume and stream details work with touch and keyboard controls.
- Retrying an interrupted playlist import avoids duplicate playlists. Scans detect size changes even when timestamps match.

## Admin and security

- Check background playlist imports under **Activity → Imports**.
- For Audiobookshelf 3, replace legacy user tokens with an [active API key](https://github.com/soundspan/soundspan/blob/2.8.0/docs/INTEGRATIONS.md#audiobookshelf). Keep existing valid keys.
- The standalone backend includes the Prisma engine for migrations without Internet access.
- All eight images include Debian security updates. The streaming services and frontend also include dependency updates.
- Queues and resume positions follow the signed-in listener. Unsynced queues without an owner may disappear. Volume stays device-wide.
- For the Queue Dashboard behind a plain HTTP reverse proxy, forward the browser host and port. Set [TRUST_PROXY_HOPS](https://github.com/soundspan/soundspan/blob/2.8.0/docs/CONFIGURATION_AND_SECURITY.md) to the actual number of trusted proxy hops.
- Remove the unused `TRACK_MAPPING_STALENESS_INTERVAL_MS` setting.

## Deployment and distribution

- All-in-One image `ghcr.io/soundspan/soundspan:2.8.0`
- Helm chart `soundspan/soundspan` version `2.8.0` from [the chart repository](https://soundspan.github.io/soundspan/index.yaml). Follow the [migration procedure](https://github.com/soundspan/soundspan/blob/2.8.0/docs/UPGRADING.md#recording-size-migration) before upgrading.

## Known Issues

YouTube Music can reject personalized mixes. Automatic mode retries the known invalid-argument error once with the TV client. If both requests fail, mixes remain unavailable until the next successful refresh.

## Compatibility and Migration

Upgrade receiving federation peers before syncing recordings over 2 GiB. After migration, reverting only the images can break scans, transcodes and peer sync.

## Upgrading from an earlier version

If you are upgrading from a version earlier than 2.0.0, you must complete the
2.0.0 upgrade before you install 2.8.0. The 2.0.0 release contains breaking
changes that later releases depend on. Read the
[2.0.0 release notes](https://github.com/soundspan/soundspan/blob/2.0.0/docs/release-notes/RELEASE_NOTES_2.0.0.md)
and complete the
[2.0.0 upgrade guide](https://github.com/soundspan/soundspan/blob/2.0.0/docs/UPGRADING_TO_2.0.0.md).

## Full Changelog

- Compare changes: [2.7.5...2.8.0](https://github.com/soundspan/soundspan/compare/2.7.5...2.8.0)
- Full changelog: https://github.com/soundspan/soundspan/blob/2.8.0/CHANGELOG.md
