# [2.10.0] Release Notes - 2026-12-26

## Release Summary

**Soundspan 2.10.0 protects your music files. Update soon.** Earlier versions could delete or replace files in your music folder that nobody asked them to touch. We checked every place where soundspan deletes, moves or replaces files, and fixed the ones that could hit yours. It also keeps discovery working without a paid Last.fm account, suggests artists and new releases from outside your library, searches more music catalogs, and brings your podcasts to Subsonic apps. You can keep a song out of your recommendations, and admins can approve and limit album requests per user.

## Before you upgrade

**Warning:** If you run a version earlier than 2.0.0, do not upgrade directly
to 2.10.0. Complete the 2.0.0 breaking changes first. See
[Upgrading from an earlier version](#upgrading-from-an-earlier-version).

- Back up your database and your music folder separately. The built-in backup does not contain music files. Keep the backup from before the upgrade: you need it to go back to 2.9.0.
- Update all images together, also the TIDAL and YouTube Music sidecars. An older sidecar can still replace files in your music folder.
- On split Compose and Kubernetes, stop all old instances and workers before you start the new version. Without Last.fm Pro, an old worker that still runs can clear stored similar artists after the migration.
- From 2.9.0, eight database migrations run at startup. They remove no data. A large library or request history needs more time.
- If you set `RUN_DB_MIGRATIONS_ON_STARTUP=false`, run `npm run db:migrate` from the upgraded backend before you start the services.
- From 2.8.0, read the [2.9.0 notes](https://github.com/soundspan/soundspan/blob/2.10.0/docs/release-notes/RELEASE_NOTES_2.9.0.md) as well. Songs you play in the web player start to scrobble to connected accounts, and open player tabs need a reload.
- From 2.7.x or earlier, also follow the [2.8.0 migration procedure](https://github.com/soundspan/soundspan/blob/2.10.0/docs/UPGRADING.md#recording-size-migration). It needs downtime and free disk space.
- **Hourly library scans start** unless you turned `Auto sync library` off. The switch is on by default, but it had no effect before. If only a part of your music is on a share that goes offline, a scan hides its songs until a scan finds the files again. soundspan deletes songs from the library, with their likes and playlist entries, when they stay hidden for 90 days (`TRACK_REMOVAL_RETENTION_DAYS`). Turn the switch off under `Admin → Cache & Automation` if that can happen to you. See [Hourly library scans](https://github.com/soundspan/soundspan/blob/2.10.0/docs/UPGRADING.md#hourly-library-scans).
- If you filter outgoing traffic, allow `api.deezer.com` and `api.listenbrainz.org` for the backend and the worker. Search text goes to Deezer.

## Your music files

These situations could cost you files before this release:

- **An admin deleted an artist.** soundspan removed the whole top folder of the artist's files. When the files were in `Singles/Artist/Album`, that was all of `Singles`. It also removed folders named like the artist, and told Lidarr to delete the artist's files. Now only the files of the artist's scanned tracks go, and folders that are empty afterwards. Artwork, playlists and new files stay, and so do files whose size or date changed after the last scan. Lidarr deletes nothing itself.
- **A download in Lidarr needed attention.** Every five minutes, soundspan removed downloads with a warning or a waiting import from the Lidarr queue, together with their data. That included downloads that you started in Lidarr, and healthy ones that were about to be imported. Now it removes a failed download only when it belongs to a running request of soundspan.
- **An admin downloaded a TIDAL album or song that was already there.** The download could replace your own file with the same name, or an earlier TIDAL download of the song. It could also delete the FLAC or M4A copy of an earlier TIDAL download. Now existing files stay. To get a song in another quality, delete it first.
- **A Soulseek download had the name of an existing file.** The file was replaced. Now the download gets a numbered name, unless both files have the same size.
- **Discover Weekly ran in the legacy download mode.** It could delete albums that another listener still had, or music that you owned. Now it deletes files only when Lidarr had none for the album before the download, all of them came after it, and nobody liked or requested the album. The default mode never downloads or deletes music files.

**Deleting still deletes.** When you delete an artist, album or track in soundspan, the files of those songs go, also files that you added yourself.

Files that are already gone cannot be restored by this update. If you miss music, check your backups, the recycle bin of Lidarr if you set one, and `Activity → Blocklist` in Lidarr. The blocklist also names the downloads that soundspan removed.

## Added

- **Recommended For You** on Home and Explore suggests artists that your library does not have, and says why. Hide one with **Not interested**.
- **New Releases For You** lists recent albums, EPs and singles by artists you play or like. **Release Radar** has its own page, also shows announced releases, and works without Lidarr.
- **Trending Now** on Explore plays the current chart, with songs that fit your taste first.
- **Don't recommend this song.** The menu of a song can keep it out of your station, radio, Match Vibe, mixes and Trending Now. It works for library, linked-server, TIDAL and YouTube Music songs, and only for you. The song still plays when you choose it or play its album. See [Songs you do not want recommended](https://github.com/soundspan/soundspan/blob/2.10.0/docs/USAGE_GUIDE.md#songs-you-do-not-want-recommended).
- **Request rules per user.** Admins can let a user's album requests start downloading without a review, and limit how many requests a user has open or makes in 7 days. The 7-day limit replaces the daily limit for that user. Nothing changes until you set a rule. See [Settings for one user](https://github.com/soundspan/soundspan/blob/2.10.0/docs/USAGE_GUIDE.md#settings-for-one-user-admins).
- **More search catalogs.** Search finds songs, artists and albums in Deezer and TIDAL, and songs in YouTube Music. You can download or request albums from the results. See [Search catalogs](https://github.com/soundspan/soundspan/blob/2.10.0/docs/INTEGRATIONS.md#search-catalogs).
- **Podcasts in Subsonic apps.** Apps such as Tempus, DSub2000 and Ultrasonic show the podcasts you subscribe to. How an episode saves and resumes its position depends on the app and its settings. See [Podcasts in Subsonic clients](https://github.com/soundspan/soundspan/blob/2.10.0/docs/SUBSONIC_CLIENTS.md#podcasts).
- **Share one TIDAL account.** Admins can let all users stream with the account that downloads use. Everyone then sees the mixes of that account, and personal links are not used. It is off by default, and sharing may be against TIDAL's terms. See [Share one TIDAL account](https://github.com/soundspan/soundspan/blob/2.10.0/docs/INTEGRATIONS.md#share-one-tidal-account).
- **Save songs users play.** Admins can let soundspan download TIDAL and YouTube Music songs that someone has heard for half their length or 4 minutes. Songs of 30 seconds or less do not count. While this is on for TIDAL, a lossless TIDAL copy can take the place of an older YouTube download. The old file moves to `.soundspan-replaced`, which soundspan never empties. Saving is off by default. It needs music requests and a music folder that supports hard links. See [Saving songs users play](https://github.com/soundspan/soundspan/blob/2.10.0/docs/INTEGRATIONS.md#saving-songs-users-play).
- **Your own user and group for media files** in the split Compose stack, with `SOUNDSPAN_UID` and `SOUNDSPAN_GID`. The default stays `1000`. Before you change it on an existing install, change the owner of the volumes. The individual images also run on OpenShift. See [File ownership](https://github.com/soundspan/soundspan/blob/2.10.0/docs/DEPLOYMENT.md#file-ownership-uid-and-gid).

Trending Now, New Releases For You, Recommended For You, shared TIDAL, saved songs and the search catalogs are based on ideas and work by @SupremeMortal.

## Changed

- **Discovery and artist pages work without Last.fm Pro.** Last.fm sends data only to API keys whose owner pays for Pro. Similar artists, charts, and best-known songs and albums now come from Deezer, and genres from ListenBrainz or Deezer. You need no key and no new setting. A key with Pro still puts Last.fm first. Scrobbling works with a free key. See [Music data sources](https://github.com/soundspan/soundspan/blob/2.10.0/docs/INTEGRATIONS.md#music-data-sources).
- After the upgrade, soundspan looks up artists of your library again that have no similar artists or genres yet. This runs in the background and takes a while for a large library.
- soundspan scans the music folder every hour while `Auto sync library` is on, so files that you add yourself show up without a manual scan.
- Radio, Match Vibe and mixes leave out songs you dislike. Dislikes from old versions and other apps count too.
- Trending Now replaces Popular Artists on Explore. Popular Artists stays on Home.
- Search shows Soulseek files in their own section below the songs.
- **Add song to library** for TIDAL songs waits in a queue that survives a restart.
- The buttons in the desktop player accept clicks just outside their icons. Such a click used to open the full player.

## Fixed

- Last.fm without Pro no longer erases stored similar artists and mood tags when you start a metadata or mood tag re-run.
- Search shows YouTube Music songs again for people with a linked account. They could disappear until the next restart.
- A library scan no longer hides a song whose file was added while the scan ran.
- Album covers and podcast covers that stayed empty in some places load again, also on linked servers.
- With `CSP_ENFORCE=true`, previews of missing playlist songs play again, and pictures from other sites load.
- TIDAL and YouTube Music downloads no longer bring an album when you pick a single, or the other way round, as long as the service says which one it is.
- Seeking works in TIDAL songs that play in Hi-Res.
- TIDAL downloads sign in again when the admin session has expired.
- Search no longer hides live versions and remixes of songs that you own.
- The web player continues a podcast episode from the position of your other device.
- PostgreSQL starts in the split Compose stack, and the backend starts with an empty `JWT_SECRET`.
- A separate worker waits up to 15 minutes for the database migrations of its version. Then it stops with an error.
- A background job that failed right after a start runs again after the next restart.

## Removed

- Library scans no longer move music from a `Soulseek` folder to `Singles`. Your music in `Soulseek` is scanned where it is.

## Accessibility

None documented in this release.

## Admin/Operations

- New optional variables: `SOUNDSPAN_UID`, `SOUNDSPAN_GID` and `REQUESTS_FROM_PLAYS_PER_USER_PER_DAY` (default 500).
- Failed downloads that do not belong to a running request of soundspan stay in the Lidarr queue. Remove them in Lidarr.
- Album requests that are approved automatically download under the oldest admin account. Albums that the library may already have still wait for a review.
- If soundspan cannot write to the music folder, delete an artist's files yourself. Otherwise the next scan adds them again.
- With `DISCOVERY_MODE=legacy`, albums that Discover Weekly downloaded before this upgrade become library albums at its next run, because nothing proves who added their files. Delete the ones you do not want.
- New Prometheus metrics cover saved songs. See the [metric reference](https://github.com/soundspan/soundspan/blob/2.10.0/docs/observability/README.md).

## Deployment and Distribution

- All-in-One image `ghcr.io/soundspan/soundspan:2.10.0`
- Helm chart `soundspan/soundspan` version `2.10.0` from [the chart repository](https://soundspan.github.io/soundspan/index.yaml)

```bash
helm repo add soundspan https://soundspan.github.io/soundspan
helm repo update
helm upgrade --install soundspan soundspan/soundspan --version 2.10.0
```

## Breaking Changes

None for people who use soundspan in the browser or in Subsonic apps.

For programs that call the soundspan API:

- `GET /api/recommendations/for-you` returns suggestions. `heroUrl` and `albumCount` are gone, `id` is not an artist id, `mbid` can be `null`, and `limit` is at most 20.
- `GET /api/releases/radar` can return `musicbrainz` as well as `lidarr` in `source`.
- While TIDAL sharing is on, requests for a personal TIDAL sign-in return 409.
- `GET /api/requests` and `GET /api/requests/mine` list songs saved from plays only with `origin=play`.
- `GET /api/requests/availability` returns `null` for `dailyCap` and `remainingToday` when a user has a 7-day limit. `POST /api/requests` can answer 429 with `weekly_cap` or `open_cap`, and a new request can already be `approved`.
- `POST /api/library/remote-tracks/{id}/preference` stores `thumbs_down`, and `GET` returns it. Before, `POST` only removed the like and answered `clear`. Both answer 400 for a TIDAL id that is not a plain positive number.

## Known Issues

- Mood tags of songs come only from Last.fm, so new ones need a key with Pro.
- Without Last.fm Pro, typing mistakes in artist names are not corrected, and two artists with the same name can be mixed up.
- Podcasts in Subsonic apps are not tested on a device yet.
- Saved music was tested in Chromium. Safari, Firefox and installed apps are not tested yet.
- YouTube can refuse to list the playlists of a linked YouTube Music account.
- YouTube Music can reject personalized mixes. They remain unavailable until the next successful refresh.

## Compatibility and Migration

The migrations add columns and tables, and mark artists for another lookup. They remove no data. Settings stay as they are, but `Auto sync library` now takes effect.

## Upgrading from an earlier version

If you are upgrading from a version earlier than 2.0.0, you must complete the
2.0.0 upgrade before you install 2.10.0. The 2.0.0 release contains breaking
changes that later releases depend on. Read the
[2.0.0 release notes](https://github.com/soundspan/soundspan/blob/2.0.0/docs/release-notes/RELEASE_NOTES_2.0.0.md)
and complete the
[2.0.0 upgrade guide](https://github.com/soundspan/soundspan/blob/2.0.0/docs/UPGRADING_TO_2.0.0.md).

## Full Changelog

- Compare changes: [2.9.0...2.10.0](https://github.com/soundspan/soundspan/compare/2.9.0...2.10.0)
- Full changelog: https://github.com/soundspan/soundspan/blob/2.10.0/CHANGELOG.md
