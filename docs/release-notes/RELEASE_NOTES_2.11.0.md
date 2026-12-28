# [2.11.0] Release Notes - 2026-12-28

## Release Summary

**Soundspan 2.11.0 runs on ARM, and songs no longer disappear from your library at night.** You can now run it on a 64-bit ARM computer, such as an ARM cloud server or a Raspberry Pi 5. This release also fixes a fault that removed songs from the library, with their likes and playlist entries, although the files were still there. Lidarr can report finished downloads again, Subsonic apps remove the correct song from a playlist, and Docker Compose passes on settings that it ignored before.

## Before you upgrade

**Warning:** If you run a version earlier than 2.0.0, do not upgrade directly
to 2.11.0. Complete the 2.0.0 breaking changes first. See
[Upgrading from an earlier version](#upgrading-from-an-earlier-version).

- Back up your database first. From 2.10.0, there are no database migrations.
- **Docker Compose: check your `.env` file.** About 40 settings had no effect before, and more in the All-in-One file. They can start to work now. For example, `ADMIN_RESET_PASSWORD` resets the password of the first admin account at every start and clears its Subsonic password, and `TRACK_REMOVAL_RETENTION_DAYS=0` lets the next cleanup delete removed songs for good. See [what to check](https://github.com/soundspan/soundspan/blob/2.11.0/docs/UPGRADING.md#docker-compose-passes-on-your-settings).
- **All-in-One: going back needs an extra step.** The image moves to Redis 8, and an earlier version cannot read its data. An earlier version also brings back the fault that removes songs at night. See [Go back to an earlier AIO version](https://github.com/soundspan/soundspan/blob/2.11.0/docs/UPGRADING.md#go-back-to-an-earlier-aio-version).
- **Helm with an Audiobookshelf token:** the token in `config.audiobookshelfToken` had no effect before and can start to work now. See [the Audiobookshelf setting](https://github.com/soundspan/soundspan/blob/2.11.0/docs/UPGRADING.md#the-audiobookshelf-setting-of-the-helm-chart).
- **Lidarr: save the settings once after the upgrade.** Open `Admin → Download Services`, check that the address and API key of Lidarr are entered there, and save, even if nothing changed. Then test the soundspan entry in Lidarr under `Settings → Connect`. Lidarr 2.9.4 or later is needed. See [Lidarr webhook](https://github.com/soundspan/soundspan/blob/2.11.0/docs/UPGRADING.md#lidarr-webhook).
- From 2.9.0 or earlier, also read the [2.10.0 notes](https://github.com/soundspan/soundspan/blob/2.11.0/docs/release-notes/RELEASE_NOTES_2.10.0.md). That version runs database migrations and starts hourly library scans.

## Songs that disappeared at night

Discover Weekly keeps a list of the albums that it recommends. When an album in your library had the same title as a recommended album by another artist, soundspan took yours for a Discover Weekly download. A second *Greatest Hits* was enough. The daily check then removed its songs from the library. The next scan added them again, but without their likes, ratings and playlist entries.

- A recommendation with the same title is no longer enough. soundspan now looks for proof of a download.
- The daily check no longer removes songs.
- Albums that were marked by mistake return to your library when the new version starts. Songs that are missing at that moment come back with the next library scan.

Your music files were never touched. Likes, ratings and playlist entries that are already lost do not come back.

## Added

- **ARM support.** All images run on 64-bit ARM Linux, and Docker selects the correct one. Tempo, key, moods and tags matched exactly in our test songs. See [Supported Hardware](https://github.com/soundspan/soundspan/blob/2.11.0/docs/DEPLOYMENT.md#supported-hardware).

## Changed

- Mood, decade and all-songs radio start faster in large libraries, and so does workout radio for analyzed songs.
- In production, the API description at `/api/docs` needs a sign-in to the web app. Set `DOCS_PUBLIC=true` to keep it public.
- The images use newer base software: Debian 13 and Node.js 26, and Python 3.14 for audio analysis. Your songs are not analyzed again.

## Fixed

**Songs and analysis**

- Empty and unreadable files are marked as failed, with the reason. Before, they were shown as analyzed.
- Opus songs no longer crash the analyzer and delay other songs. They can still get loudness, but no tempo, key or moods.
- `AUDIO_ANALYSIS_ENABLED=false` really stops the analysis in the All-in-One image. The songs wait until you turn it on again.
- Vibe text search in the split stack and on Kubernetes uses its vocabulary again, which improves the matches.

**Subsonic apps**

- An app removes the song that you selected from a playlist. With TIDAL, YouTube Music or removed songs in the playlist, it could remove a different one.
- TIDAL, YouTube Music and removed songs stay in a playlist when an app saves the whole list.
- Public playlists of other users open, with their real owner and cover.
- Starred albums show up in album lists, and albums include their volume leveling data.

**Lidarr and Discover Weekly**

- Lidarr can report finished downloads. soundspan rejected every report before, and new installs could not set this up.
- Albums that soundspan requested from Lidarr show up even when its report does not arrive.
- In the legacy download mode, one slow album no longer blocks Discover Weekly.

**Audiobooks**

- Saving the admin settings no longer deletes audiobook progress while Audiobookshelf is turned off. It deleted the progress of all users, also in audiobooks of linked servers. Progress that is already lost does not come back.
- Covers load when Audiobookshelf is turned on and its address and key are set only as environment variables.

**Installation**

- `.env.example` works for both Docker Compose stacks once you fill in the required secrets.
- The worker of the split stack can reach the TIDAL and YouTube Music services.
- The [Lidify migration guide](https://github.com/soundspan/soundspan/blob/2.11.0/docs/MIGRATING_FROM_LIDIFY.md) explains how to keep your database. Before, soundspan started empty.

## Security

- **Failed sign-ins in Subsonic apps are limited.** After 30 failures in 15 minutes, soundspan blocks that username or API key for the address they came from. After 150, it blocks the address. An app that only stops songs is no longer locked out.
- **Check your logs if you use Audiobookshelf.** If they contain `is an invalid header value`, the text next to it can be your API key. Create a new key in Audiobookshelf and delete the old one. This could happen when a pasted key contained a line break.
- With an Audiobookshelf key only in the environment, covers in the library sent that key to the server address in the admin settings, `http://localhost:13378` by default. The key now goes only to its own server.
- Visitors without a sign-in can no longer read the API description in production.

## Deprecated

- `DEEZER_API_KEY` and `config.deezerApiKey` in the Helm chart. They have no effect, and you can remove them.

## Removed

None documented in this release.

## Accessibility

None documented in this release.

## Admin/Operations

- Failed registrations with an invite count once toward the limit of 40 failed sign-in requests in 15 minutes. They counted twice before.
- The published images cannot use a graphics card for analysis. The documentation said that they could. See [GPU support](https://github.com/soundspan/soundspan/blob/2.11.0/docs/ADVANCED_ANALYSIS_AND_GPU.md#gpu-support).
- With `DISCOVERY_MODE=legacy`, some downloads of Discover Weekly can move to the library, for example another edition than the requested one. No song is lost.
- Discover Weekly batches in the legacy mode that have been open for more than 2 hours are marked as failed after the upgrade.
- If you run the audio analyzer without the published image, install `ffprobe`. It now checks every file.
- `scripts/k8s-rollout-slo-check.sh` reports repeated skips of scheduled jobs. Before, this part of the check always passed.

## Deployment and Distribution

- All-in-One image `ghcr.io/soundspan/soundspan:2.11.0`, for `amd64` and `arm64`
- Helm chart `soundspan/soundspan` version `2.11.0` from [the chart repository](https://soundspan.github.io/soundspan/index.yaml)

```bash
helm repo add soundspan https://soundspan.github.io/soundspan
helm repo update
helm upgrade --install soundspan soundspan/soundspan --version 2.11.0
```

## Breaking Changes

None for people who use soundspan in the browser or in Subsonic apps.

For programs that call the soundspan API:

- `GET /api/system-settings` does not return `lidarrWebhookSecret` anymore. `POST /api/system-settings` answers 400 for a secret with more than 1024 characters or with characters other than printable ASCII.
- A Subsonic app that is blocked after failed sign-ins gets a Subsonic error with code 0.

## Known Issues

- ARM is tested on a native ARM server and an emulated Raspberry Pi 4 processor, not on a physical Raspberry Pi. The first analysis of a large library takes a long time on a small board.
- Songs with more than two channels, such as Dolby Atmos, get no tempo, key or moods, like Opus songs.
- The Subsonic playlist changes are not tested with a real app yet.
- Mood tags of songs come only from Last.fm, so new ones need a key with Pro.
- Saved music was tested in Chromium. Safari, Firefox and installed apps are not tested yet.
- YouTube can refuse to list the playlists of a linked YouTube Music account.

## Compatibility and Migration

From 2.10.0, there are no database migrations. Existing analysis and vibe data stay valid. The All-in-One image keeps PostgreSQL 16 and moves from Redis 7.0 to 8.0.

## Upgrading from an earlier version

If you are upgrading from a version earlier than 2.0.0, you must complete the
2.0.0 upgrade before you install 2.11.0. The 2.0.0 release contains breaking
changes that later releases depend on. Read the
[2.0.0 release notes](https://github.com/soundspan/soundspan/blob/2.0.0/docs/release-notes/RELEASE_NOTES_2.0.0.md)
and complete the
[2.0.0 upgrade guide](https://github.com/soundspan/soundspan/blob/2.11.0/docs/UPGRADING_TO_2.0.0.md).

## Full Changelog

- Compare changes: [2.10.0...2.11.0](https://github.com/soundspan/soundspan/compare/2.10.0...2.11.0)
- Full changelog: https://github.com/soundspan/soundspan/blob/2.11.0/CHANGELOG.md
