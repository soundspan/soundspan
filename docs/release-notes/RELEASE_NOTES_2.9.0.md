# [2.9.0] Release Notes - 2026-12-23

## Release Summary

Soundspan 2.9.0 adds music you can save to your device and play without a connection, a personal station that keeps playing, and private listening statistics with a Year in review. You can also continue a queue from another device, tell soundspan which artists and genres you like, and steer Alchemy blends away from a sound. Library songs you play in the web player now reach Last.fm and ListenBrainz.

## Before you upgrade

**Warning:** If you run a version earlier than 2.0.0, do not upgrade directly
to 2.9.0. Complete the 2.0.0 breaking changes first. See
[Upgrading from an earlier version](#upgrading-from-an-earlier-version).

- From 2.8.0, no manual steps are required with the default settings. Six database migrations run at startup. One of them copies song details onto existing plays, so a very large play history needs more time. Back up first, as with every upgrade.
- If you set `RUN_DB_MIGRATIONS_ON_STARTUP=false`, run `npm run db:migrate` from the upgraded backend before you start the services.
- From 2.7.x or earlier, follow the [2.8.0 migration procedure](https://github.com/soundspan/soundspan/blob/2.9.0/docs/UPGRADING.md#recording-size-migration) as well. It needs downtime and free disk space.
- On split Compose and Kubernetes, stop all old instances before you start the new version. If old and new instances run together, some plays can count twice.
- Reload open player tabs after the upgrade. A tab that still runs the old player keeps the old counting.

**Scrobbling changes for connected accounts.** Library songs and songs from connected servers now scrobble from the web player. Before, only TIDAL and YouTube Music songs did. A song scrobbles after half its length or 4 minutes, whichever comes first. Songs of 30 seconds or less do not scrobble, and neither do songs you skip early. Read the [upgrade guide](https://github.com/soundspan/soundspan/blob/2.9.0/docs/UPGRADING.md#290-plays-are-counted-when-heard-and-web-plays-scrobble).

## Added

- **Music on this device.** Open an album and choose **Save to this device**. Saved music plays without a connection from **On this device**, which also shows progress and storage. Before you disconnect, open that page and wait until it no longer says that it is getting ready for offline use. The player uses the saved copy when you are connected too. To change its quality, remove it and save it again. It works for music stored on your server, and it needs HTTPS or `localhost`. Offline access lasts 30 days after your last connection. When you sign out, you choose whether the saved music stays. See [Playing music without a connection](https://github.com/soundspan/soundspan/blob/2.9.0/docs/USAGE_GUIDE.md#playing-music-without-a-connection).
- **Personal station.** Select **Play my station** on Home or Radio. It mixes songs you know with songs you have not played, and it adds more before the queue ends. Tune variety, energy and sources on the Radio page. Automatic Match Vibe waits while the station is on.
- **Statistics and Year in review.** My History shows your top recordings, artists and albums, listening days and discoveries for a period or a calendar year. Only you can see them. They count plays, not minutes.
- **Continue from another device.** Open a music queue that you played on another device in the last 24 hours. The other device is not changed, but it must run the updated player. Soundspan saves up to 100 songs around the current one. Listen Together queues and queues with podcasts are not offered.
- **Listening preferences.** New listeners can pick artists and genres on Home, or skip it. Anyone can change the choices under **Settings → Account**.
- **Less like this.** On the Vibe Map, set an Alchemy ingredient to **More like** or **Less like**.

## Changed

- The web player keeps its shuffle order after a reload.
- The Shuffle All tile states that it plays up to 100 random songs.

## Fixed

- A song enters your history once, when you start to hear it. Preloading, reconnecting and seeking no longer add plays.
- Songs played with the screen locked enter your history and scrobble.
- Statistics keep the title, artist and album of a song after it is deleted. The **Recent** list does not show plays of deleted songs. For songs deleted before this upgrade, the details cannot be restored.
- When a queue holds the same song twice, moving to the other entry starts it from the beginning.
- Adding a song that is already in an Alchemy blend keeps the results on screen.

## Removed

None documented in this release.

## Accessibility

- Alchemy weight sliders and **Play blend** have larger touch targets. **Add to blend** starts a blend without a keyboard.

## Admin/Operations

- No settings were added or removed.
- New Prometheus metrics cover personal station refills. See the [metric reference](https://github.com/soundspan/soundspan/blob/2.9.0/docs/observability/README.md).
- The vibe provider and All-in-One images fix CVE-2026-145808 in transformers. The Prisma command-line tool fixes CVE-2026-139877 in mysql2. Soundspan does not use the affected `transformers serve` command or MySQL.

## Deployment and Distribution

- All-in-One image `ghcr.io/soundspan/soundspan:2.9.0`
- Helm chart `soundspan/soundspan` version `2.9.0` from [the chart repository](https://soundspan.github.io/soundspan/index.yaml)

```bash
helm repo add soundspan https://soundspan.github.io/soundspan
helm repo update
helm upgrade --install soundspan soundspan/soundspan --version 2.9.0
```

## Breaking Changes

None documented in this release.

## Known Issues

- Saved music was tested in Chromium. Safari, Firefox and installed apps are not tested yet. A browser can delete saved music when the device runs low on space.
- The browser stores saved music without encryption. On a shared device, choose **Remove from this device** when you sign out.
- If you clear your history while another device is offline, plays that wait on that device can return when it reconnects.
- YouTube Music can reject personalized mixes. They remain unavailable until the next successful refresh.

## Compatibility and Migration

The migrations add columns, tables and indexes, and copy song details onto existing plays. They remove no data.

API clients keep their play counting. Clients that call `POST /api/plays` without a `playId` are recorded and scrobbled at once, as before. The fields `playedAt` and `completed` need a `playId`. A request that sends one of them without it gets a 400 answer. See [scrobbling](https://github.com/soundspan/soundspan/blob/2.9.0/docs/INTEGRATIONS.md#lastfm-and-listenbrainz-scrobbling).

## Upgrading from an earlier version

If you are upgrading from a version earlier than 2.0.0, you must complete the
2.0.0 upgrade before you install 2.9.0. The 2.0.0 release contains breaking
changes that later releases depend on. Read the
[2.0.0 release notes](https://github.com/soundspan/soundspan/blob/2.0.0/docs/release-notes/RELEASE_NOTES_2.0.0.md)
and complete the
[2.0.0 upgrade guide](https://github.com/soundspan/soundspan/blob/2.0.0/docs/UPGRADING_TO_2.0.0.md).

## Full Changelog

- Compare changes: [2.8.0...2.9.0](https://github.com/soundspan/soundspan/compare/2.8.0...2.9.0)
- Full changelog: https://github.com/soundspan/soundspan/blob/2.9.0/CHANGELOG.md
