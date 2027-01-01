# Integrations Guide

soundspan works standalone, but these integrations unlock additional discovery and playback workflows.

For environment and secret setup, see [`CONFIGURATION_AND_SECURITY.md`](CONFIGURATION_AND_SECURITY.md).

## Admin connection tests

Run **Test Connection** from the soundspan web app in both all-in-one and split deployments. Enter credentials as text. The backend sends the Last.fm metadata key check to `https://ws.audioscrobbler.com/2.0/`. Allow that destination through the backend's outbound network policy. The test also tells you when the key is valid but its owner has no Last.fm Pro subscription: see [Last.fm data](#lastfm-data).

The Lidarr and Audiobookshelf tests connect directly from the backend and bypass environment proxies. Use a trusted HTTP or HTTPS service name with an optional port and path prefix. Prefer HTTPS to protect the key in transit. Leave credentials, queries and fragments out of the URL.

Docker and LAN names can resolve to private IPv4 or unique local IPv6 addresses. Use a service name for private addresses. The tests reject private IP literals, `localhost`, `.localhost`, `.local` and `.internal` names. Each test checks all resolved addresses and uses only those answers for its connection. One blocked answer, including a loopback, link-local or metadata address, stops the test before it sends credentials.

The Lidarr, Audiobookshelf, Last.fm, Fanart.tv, OpenAI and Spotify tests reject HTTP redirects to keep credentials at the intended destination. When a connection test route logs a failure, it identifies the provider or authentication step and omits submitted credentials, service addresses and raw provider errors. Check the selected provider's settings and logs for details.

## Lidarr

Connect soundspan to Lidarr to request/download new music and trigger imports.

### What you get

- Browse artists/albums you do not own
- Request downloads from soundspan
- Discover Weekly playlist import flows
- Automatic library sync via webhook

### Setup

1. Open **Admin** → **Download Services**
2. Enable Lidarr
3. Set Lidarr URL (for example `http://lidarr:8686`)
4. Set Lidarr API key (Lidarr → Settings → General)
5. Test and save

Use Lidarr 2.9.4 or later. The first stable version that works is 2.9.6.

### The webhook

When you save a change of the Lidarr settings while Lidarr is enabled, soundspan creates or updates a webhook with its own name in Lidarr. To set the webhook up again, select `Save` on the Admin page without any change. Both need the server and API key in the Admin settings. A key that comes only from the environment is not enough. The setup wizard does the same if its connection test succeeds. Lidarr uses the webhook to report downloads that started, finished or failed. You do not need to add anything in Lidarr.

- soundspan creates a random secret and stores it encrypted. Lidarr sends it with each call in the `x-webhook-secret` header. soundspan rejects calls without the correct secret.
- soundspan never shows or logs the secret. Lidarr shows it to its own admins in the settings of the webhook.
- Each setup sends the stored secret to Lidarr again. Other headers that you add to the webhook in Lidarr stay.
- Lidarr versions before 2.9.4 cannot send the header, so soundspan rejects their calls. Update Lidarr, then save the settings without any change.

If the setup fails, soundspan still saves your settings and logs `Webhook setup failed`. Make sure that Lidarr can reach the [callback URL](#networking-note), then save without any change.

To set your own secret, send `lidarrWebhookSecret` to `POST /api/system-settings`. Use up to 1024 ASCII characters. Send `null` to replace it with a random one. WARNING: while `LIDARR_WEBHOOK_ALLOW_UNAUTHENTICATED=true` is set, `null` only removes the secret, and soundspan then accepts calls from anyone.

### Your files and downloads in Lidarr

- soundspan never asks Lidarr to delete an artist's files. When you delete an artist in soundspan, Lidarr stops managing it, and only the files of its scanned tracks are deleted.
- The automatic queue cleanup removes failed downloads that soundspan requested, and lets Lidarr search again. Downloads that you start in Lidarr stay in its queue.

### Networking note

Lidarr must reach the soundspan callback URL. Lidarr calls it before it accepts a new webhook.

- AIO: default callback uses `host.docker.internal:3030`
- Split stack: usually `http://backend:3006` on compose network
- Custom Docker networking: set `SOUNDSPAN_CALLBACK_URL` to a reachable soundspan address

```yaml
environment:
    - SOUNDSPAN_CALLBACK_URL=http://YOUR_SOUNDSPAN_IP:3030
```

## Audiobookshelf

Connect your Audiobookshelf instance for audiobook playback in soundspan.

Audiobook detail metadata and section navigation are served from soundspan's
local cache. A scheduled sync keeps that cache in step with Audiobookshelf: it
adds new books within a few minutes and removes books that were deleted in
Audiobookshelf, together with their cached covers and listening progress.
Removals are deliberately cautious: a book is only removed after it has been
absent from two complete, verified library listings taken several minutes
apart, and an unreachable server or an incomplete listing never triggers
removals. Books without a recorded source library are never removed
automatically. Scheduled or manual sync also validates chapter coverage and
backfills section data for rows that do not have it yet. Multi-file
part boundaries are playable because the stream proxy exposes all files as one
byte-addressable audiobook resource.

### Setup

The configured user's library permissions apply to soundspan searches and
syncs. Choose a user with access only to the book libraries you want to share.
Keep the key private. Omit it from screenshots and support reports.

1. Sign in to Audiobookshelf as an administrator.
2. Open **Settings → API Keys**.
3. Create an active key for the selected user.
4. Copy the key when Audiobookshelf displays it.
5. In soundspan, open **Admin → Media Servers**.
6. Turn on **Enable Audiobookshelf**.
7. Set **Server URL** to the address reachable from the backend, such as `http://audiobookshelf:13378`.
8. Paste the key into **API Key**.
9. Select **Test Connection**.
10. To send audiobook progress to Audiobookshelf, select the owner of the key in **Send Progress For**. See [Progress](#audiobookshelf-progress).
11. Save the settings after the test succeeds.
12. After sync, verify that books from the intended libraries appear.

Audiobook search queries the accessible book libraries' indexes directly.
It does not send search terms to external metadata providers.

### Turn Audiobookshelf off

**Warning: when you turn off Enable Audiobookshelf and save, soundspan deletes the audiobook progress of every user in the audiobooks of your own server.** Progress in audiobooks of linked servers stays. Turning it on again does not bring the progress back.

The Admin page asks for a confirmation before it saves this change. `Cancel` saves nothing and keeps your changes on the page.

An admin page that was open before another administrator changed settings does not undo that change when it saves other settings. See [saving the admin settings](CONFIGURATION_AND_SECURITY.md#saving-the-admin-settings).

### Audiobookshelf progress

soundspan keeps a separate audiobook position for each user. The API key belongs to one Audiobookshelf user, so soundspan can send progress to that account only.

- **Send Progress For** names the soundspan user who owns the key. When this user listens to an audiobook or resets it, soundspan also updates the position in Audiobookshelf.
- The default is **Nobody**. Then all progress stays in soundspan.
- The progress of all other users always stays in soundspan.
- soundspan does not read positions from Audiobookshelf.
- If you replace the key with the key of another person, select that person too.
- If you delete the named user, the setting goes back to **Nobody**.
- If you set up Audiobookshelf in the setup wizard, the setting is **Nobody**. Select the owner in the admin settings afterwards.

## Soulseek

soundspan can connect directly to Soulseek for discovery/download flows.

> Disclaimer: You are responsible for legal use in your jurisdiction.

### Setup

1. Open **Admin** → **Download Services**
2. Enter Soulseek username/password
3. Optional: select **Test Connection** to check the login. The test opens its own short Soulseek session and closes it when it finishes.
4. Save

### Notes

- Use the Soulseek account only for soundspan. The Soulseek server allows one session per account: when another client (or the **Test Connection** check) logs in with the same account, it ends soundspan's session. soundspan logs in again on its next search or download, which ends the other client's session in turn.
- Overlapping searches and manual connections share one login attempt. Connection setup has a ten-second deadline. Disconnecting discards an unfinished login and ignores results from the old connection.
- A UI search collects results for 15 seconds per attempt. Download searches use 45 seconds. After repeated empty results or errors, soundspan can reconnect and retry once when no other search or download uses the connection.
- Each backend process runs up to 64 batch searches at a time and queues up to 2,000 more. Interactive searches have a separate queue. A full queue returns a failure for the affected track. A queued search can wait up to 64 minutes. After admission, the two-minute deadline includes both login and retry time.
- Disconnecting Soulseek or shutting down the process stops batch intake, removes waiting searches and cancels batch transfers. The client collects active search replies until its timer ends. These searches keep their slots until they finish. Soundspan ignores late results.
- If a batch gets no files and a search reaches its queue limit or deadline, Activity asks you to retry. A Spotify import retry does not start a fallback download in this case.
- A download never replaces a file. If the name is taken by a file of another size, the download gets a numbered name such as `Song (2).flac`.
- Each download attempt uses a separate partial file. Soundspan cancels timed-out transfers and removes partial files after cancellation or failure, including writes that finish late. Completed files stay in the library.
- Discovery results include filename, size, bitrate, and parsed metadata
- Download progress appears in Activity Panel
- Quality/availability depends on peer uptime and speed
- Album downloads prefer one uploader's complete album folder: a folder is only chosen when it covers at least 90% of the requested tracks and its contents clearly belong to the same album. When no folder qualifies, tracks are assembled one by one from the best individual matches.

## YouTube Music

Stream unowned tracks from YouTube Music. Search and playback work without a Google account. A linked account is needed only for your own YouTube Music library, mixes and private playlists.

> Disclaimer: Uses unofficial libraries (`ytmusicapi`, `yt-dlp`).

### Requirements

- Running `ytmusic-streamer` sidecar
- To let users link their accounts: a Google OAuth client configured as "TVs and Limited Input devices"

### Admin setup

1. Open **Admin** → **YouTube Music**
2. Enable it
3. Optional: create an OAuth client in Google Cloud Console, and enter its client ID and secret
4. Save

### Link an account (optional)

Each user can link their own account when the admin has set an OAuth client.

1. Open **Settings** → **Integrations** → **YouTube Music**
2. Select **Open Google Sign-In Page**
3. Complete the provider authorization flow
4. Choose quality and save

Songs you like from YouTube Music appear in your Library with a YouTube badge. This works without signing in. See [Your Library](USAGE_GUIDE.md#your-library).

The player can use public YouTube Music audio without a linked account. Audio and quality lookups require a Soundspan session and an enabled integration. Disconnecting or replacing a linked account discards pending audio and stops pending quality lookups for that connection. Audio already playing can finish. Closing the player cancels pending requests for audio and quality information.

The backend allows up to four attempts per YouTube Music catalog search or stream metadata request. Each attempt has up to 30 seconds, or 60 seconds for a batch. The total time limit includes 8.75 seconds for ordinary retry delays. A shorter caller deadline can end the request first. A provider pause that exceeds the remaining time stops the lookup.

Album, artist and song detail requests to the YouTube Music sidecar use a single 30-second attempt and accept up to 8 MiB of JSON. The backend checks the returned identifier. The three catalog routes discard pending results when the linked account changes. Album and artist IDs each occupy one URL path segment. A song ID is an 11-character video ID.

Library metadata repair can try the public client if the linked account cannot read a song. A rate limit, busy response or timeout (HTTP 429, 503 or 504) stops the lookup and preserves the supplied metadata.

Album matching searches up to 50 tracks at once. It then searches once more for the tracks still unmatched and adds the album title when a track has one. If that second search fails, those positions stay empty. A rate limit (HTTP 429), a sign-in failure (HTTP 401 or 403), a provider pause (HTTP 503 with `Retry-After`), an invalid reply or a failed connection on the first search ends the album match. If the first search fails for another reason, such as a timeout or a server error, the backend searches for the tracks one at a time, up to three in parallel. Each single-track search can try up to three query forms. The remaining single-track searches stop when one of them times out, meets one of the errors above, or fails on every form with a server error or a failed connection. Completed matches stay in their original positions.

### Quality settings

| Setting  | Approximate bitrate |
| -------- | ------------------- |
| Low      | ~64 kbps            |
| Medium   | ~128 kbps           |
| High     | ~256 kbps           |
| Lossless | Best available      |

### Memory and the playback fallback

The sidecar looks up each song with YouTube clients that do not need YouTube's JavaScript player. One lookup uses about 60 MB. If YouTube stops serving a song to those clients, that song does not play.

The sidecar can retry such songs with yt-dlp's full client set. That retry runs YouTube's JavaScript player in a Deno process of about 300 MB. The sidecar runs one retry at a time.

> Warning: Give the sidecar at least 512 MB of memory before you turn the fallback on. With less memory, a retry can run the sidecar out of memory and stop every song that is playing.

To turn the fallback on, set `YTMUSIC_JS_CLIENT_FALLBACK=true` on the `ytmusic-streamer` container. With Helm, set `ytmusicStreamer.env.YTMUSIC_JS_CLIENT_FALLBACK: "true"`. The sidecar logs at startup whether the fallback is on, and logs each retry. Regular YouTube URL playback and downloads do not use the fallback.

### API access modes

All routes below still require soundspan authentication and
`ytMusicEnabled=true`. Only the routes that read a user's own library and mixes
need a linked account. The catalog and stream routes use the linked account when
the user has one, and the public client otherwise.

| Mode                                                        | Endpoints                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Normally works without a linked account (sidecar-dependent) | `GET /api/browse/ytmusic/charts`, `GET /api/browse/ytmusic/categories`, `GET /api/browse/ytmusic/playlist/:id`, `POST /api/ytmusic/search`, `POST /api/ytmusic/match`, `POST /api/ytmusic/match-batch`, `GET /api/ytmusic/stream-info-public/:videoId`, `GET /api/ytmusic/stream-public/:videoId` |
| Linked account when present, public client otherwise         | `GET /api/ytmusic/album/:browseId`, `GET /api/ytmusic/artist/:channelId`, `GET /api/ytmusic/song/:videoId`, `GET /api/ytmusic/stream-info/:videoId`, `GET /api/ytmusic/stream/:videoId` |
| Linked account required                                     | `GET /api/ytmusic/library/songs`, `GET /api/ytmusic/library/albums`, `GET /api/browse/ytmusic/mixes` |

## Music data sources

Discovery and artist pages need facts that no library holds, such as which artists are similar. soundspan asks these services in order and takes the first answer:

| Data | First, with a [Last.fm Pro key](#lastfm-data) | Then, for everyone |
| --- | --- | --- |
| Similar artists | Last.fm | Deezer, up to 20 artists |
| Song chart behind Trending Now | Last.fm | Deezer |
| Popular Artists on Home | Last.fm | Deezer, without listener counts |
| Best-known songs on artist pages | Last.fm | Deezer, without play counts. Songs of the library stand in when no service answers |
| Best-known albums, for Discover Weekly | Last.fm | Deezer |
| Albums of a genre, for Discover Weekly | Last.fm | ListenBrainz, then Deezer |
| Genres of artists and albums | Last.fm | ListenBrainz, then Deezer, which knows broad genres only |
| Usual spelling of an artist name, for downloads | Last.fm, also for typing errors | Deezer, for accents, case and punctuation only |
| Artist biographies | Wikipedia, then Last.fm. For artists outside the library, Last.fm goes first | Wikipedia |
| Similar songs | Last.fm | Library songs of similar artists |
| Mood tags of songs | Last.fm | None |

There is nothing to set up. Deezer and ListenBrainz need no account or key here. They receive artist, album and genre names or MusicBrainz ids from your server, never who listens to them.

Deezer matches artists by name only. For several artists with the same name, soundspan takes the one with the most fans.

## Search catalogs

Search looks for songs, artists and albums outside the library in up to four catalogs at the same time:

| Catalog       | Finds          | Works when                                                                  | Songs or albums per search |
| ------------- | -------------- | --------------------------------------------------------------------------- | ---------------- |
| Deezer        | Songs, artists, albums | Always. It needs no account or key                                          | Up to 300        |
| Last.fm       | Songs, artists | A [Last.fm Pro key](#lastfm-data) is set. It also corrects the spelling of artist names | Up to 300        |
| TIDAL         | Songs, artists, albums | TIDAL is enabled and the user has a linked account or uses the [shared one](#share-one-tidal-account) | Up to 300        |
| YouTube Music | Songs          | YouTube Music is enabled                                                    | Up to 100        |

> **Privacy:** soundspan sends the search text to each of these catalogs. Deezer receives it on every server.

- Each catalog has three seconds to answer the first page. A slow or failed catalog does not hold up the others, and the full song list names it.
- Results are cached for 15 minutes. Failures are not cached. TIDAL results are cached per TIDAL account, because accounts can see different catalogs. At most 20 searches run at once per catalog.
- The admin setting **Playback Sources** decides which service plays a song that both TIDAL and YouTube Music have.
- A song that only Deezer or Last.fm found is matched to TIDAL and YouTube Music by artist, title, length and ISRC when it appears on screen. A song that only your second streaming service listed is matched to the first one in the same way.

Opening, downloading or requesting an album from another catalog needs its MusicBrainz release group. soundspan looks it up on the click, and accepts only a match of both artist and title that leaves no doubt. An album with exactly the same title comes first. Only when there is none, edition labels such as `(Deluxe Edition)` are ignored. MusicBrainz allows one request per second, so a lookup can take a few seconds. API clients can use `GET /api/metadata/album-match`, and send the full title with its edition label.

API clients can read one catalog at a time with `GET /api/search/catalog/{provider}`. `GET /api/search/discover` returns Last.fm and podcast results in one reply.

## Track Mapping and Playlist Import APIs

Playlist matching and Soulseek downloads use a fixed number of workers and keep results in input order. A batch can contain up to 100,000 entries. Provider limits, upload limits and request size limits still apply.

Matching with your library compares artist and title by their letters and numbers in every script. Case, punctuation and Latin, Greek and Cyrillic accents do not count, nor do labels in square brackets and release labels such as `(2011 Remaster)`. A name of symbols only, such as `!!!` or `÷`, matches only the same symbols. soundspan does not translate or transliterate, so `東京事変` does not match `Tokyo Jihen`.

soundspan also exposes provider mapping and playlist import routes for cross-provider workflows:

| Endpoint                                 | Purpose                                                              |
| ---------------------------------------- | -------------------------------------------------------------------- |
| `POST /api/browse/playlists/parse`       | Parse Spotify, Deezer, YouTube Music, and TIDAL playlist URLs before import                     |
| `GET /api/track-mappings/album/:albumId` | Read provider mappings for an album's local tracks                   |
| `POST /api/track-mappings/batch`         | Persist multiple mapping links in one request                        |
| `POST /api/import/preview`               | Resolve playlist tracks (local/YT/TIDAL) without creating a playlist |
| `POST /api/import/execute`               | Create a playlist from a resolved import                             |
| `POST /api/import/jobs`                  | Start a provider-neutral playlist import job                         |
| `GET /api/import/jobs`                   | List the authenticated user's import jobs                            |
| `GET /api/import/jobs/:jobId`            | Read one import job and its current progress                         |
| `POST /api/import/jobs/reconnect`        | Reconnect to an active import for the same source                    |
| `POST /api/import/jobs/:jobId/cancel`    | Cancel a queued or running import job                                |
| `POST /api/import/m3u/preview`           | Parse and preview an uploaded M3U playlist before import             |

Queued imports save the playlist, its items and the job result in one transaction. Retrying the same job cannot create a second playlist. Separate submissions and the direct execute endpoint are independent.

Cancellation during resolution stops playlist creation. If creation has started, it can finish. A completed job includes the playlist ID and records the late cancellation. While cancellation is pending, `updatedAt` retains the worker's revision so that a superseded attempt cannot finish the job.

## TIDAL Streaming

Stream unowned tracks via per-user TIDAL OAuth, or through one account that an admin [shares with all users](#share-one-tidal-account).

> Disclaimer: Requires TIDAL subscription and uses `tiddl` library.

### Requirements

- Running `tidal-streamer` sidecar
- TIDAL enabled in admin settings

### Per-user setup

1. Open **Settings** → **Integrations** → **TIDAL**
2. Select **Open TIDAL Authorization Page**
3. Complete the provider authorization flow
4. Choose quality and save

Streaming auth is separate from admin download auth, unless an admin shares the download account.

Songs you like from TIDAL appear in your Library with a TIDAL badge while you are signed in. See [Your Library](USAGE_GUIDE.md#your-library).

### Quality settings

| Setting      | Format                 |
| ------------ | ---------------------- |
| Low          | AAC 96 kbps            |
| High         | AAC 320 kbps           |
| Lossless     | FLAC 16-bit / 44.1 kHz |
| Max / Hi-Res | FLAC 24-bit / 192 kHz  |

TIDAL sends Hi-Res songs in short segments. The sidecar joins them into one FLAC stream without changing the audio, so you can seek in them. If TIDAL sends segments that cannot be joined, the song still plays but seeking does not work.

### Share one TIDAL account

> **Warning:** Sharing an account may be against TIDAL's terms. Many streams at once may fail or put the account at risk. You are responsible for how your server uses it. soundspan does not limit the number of streams.

An admin can let every user search, browse and stream TIDAL through the [download account](#tidal-downloads). Sharing is off by default.

1. Connect the TIDAL account under **Admin** → **Download Services**.
2. Turn on **Share TIDAL streaming with all users** in the same card.
3. Save.

While sharing is on:

- Everyone sees the mixes and recommendations of the shared account. What users play may change its TIDAL history and recommendations. Play history in soundspan stays separate for each user.
- The TIDAL card is hidden in user settings, and users cannot link their own account. soundspan keeps existing links but does not use them.
- TIDAL always shows on the Explore page.
- Playlist imports and background matching use the shared account.
- The **Streaming quality** setting under **Settings** → **Playback** selects the TIDAL quality:

| Streaming quality   | TIDAL quality |
| ------------------- | ------------- |
| Original (Lossless) | Max / Hi-Res  |
| High (320 kbps)     | High          |
| Medium (192 kbps)   | High          |
| Low (128 kbps)      | Low           |

Original is the default for every user. With it, TIDAL sends the best quality that it has for each song, and Hi-Res songs use several times the data of Lossless ones. Users on slow or metered connections can select a lower quality.

Users see only that TIDAL is available. soundspan never sends them the account name, ID or tokens.

Turn the setting off to return to personal accounts. The server that saves the change applies it at once. Other backend instances follow within about a minute. A song that is already playing can finish. If an admin signs in to TIDAL again, sharing continues with the new account.

## TIDAL Downloads

Use TIDAL as a download source for tracks/albums.

> Disclaimer: Intended for personal use with your own subscription.

### Setup

1. Ensure `tidal-streamer` service is running
2. Open **Admin** → **Download Services**
3. Authenticate via device-code flow
4. Choose download quality and naming template
5. Save

The download account is separate from personal streaming accounts. An admin can [share it for streaming](#share-one-tidal-account). Use the direct sidecar URL. The backend rejects redirects and accepts device links on TIDAL domains over HTTPS. A session check, catalog search or download can retry once when the sidecar returns HTTP 401 and the same account gets a refreshed token. HTTP 400 does not trigger a retry. A pending refresh cannot replace a newer sign-in or undo a country change.

### Existing files

A download never deletes a file, and it replaces only the [broken files](#broken-files) below. If the song is already in the planned place, as FLAC or as M4A, soundspan keeps that file and counts the song as present. To get a song in another quality, delete it in soundspan first.

soundspan checks every TIDAL track before it enters the library. The audio must play and have its full length. A track that fails is missing from the album and counts as failed in Activity, and the other tracks continue. The next download of the album fetches only the missing tracks. The album page has no download button while the album is in the library, so delete the album there first. For one missing song, use [`Add song to library`](#single-songs) where it is offered.

#### Broken files

An album download also repairs broken files, and so does `Add song to library`. These files are replaced after the new download passes the check:

- A file in the planned place that contains no playable audio, such as a saved error page.
- A file with this song's TIDAL tag that is more than 2 seconds shorter than the song on TIDAL, even if it plays. If you shortened such a song yourself, take it back from the folder below.

The old file moves to the hidden folder `.soundspan-replaced` in your music folder. soundspan does not scan or clean that folder. If the new download fails, the old file stays where it is. A shorter file without the TIDAL tag also stays, because it can be another version of the song. Songs that are [saved automatically](#saving-songs-users-play) never repair a file.

### Albums, EPs and singles

A download job searches TIDAL by artist and title, and compares the kind of each result with the kind that MusicBrainz lists for the album you picked. YouTube Music downloads follow the same rules.

- The title decides first: an exact title comes before another edition, such as a deluxe version. Among results with an equally good title, the same kind comes first.
- A single never brings an album with the same title, and an album never brings a single.
- Services disagree on what is an EP. When none of these results has the kind you picked, an EP can stand in for a single or an album, and a single or an album for an EP.
- When MusicBrainz or the service does not tell the kind, artist and title decide.
- When only an album is available for a single, or only a single for an album, the job counts as not found and follows your **When Primary Source Fails** setting.

### Single songs

When a liked TIDAL song's album has no MusicBrainz match, a download job cannot fetch the album. Admins can still download that one song with `Add song to library` in the song's menu in the Library or in Search. The same option replaces `Add album to library` when the library already has the song's matched album but not the song, for example a streaming-only bonus track. The song uses the same quality and naming template as album downloads.

- soundspan downloads these songs one at a time for each worker. Waiting songs survive a restart.
- soundspan then adds just that file to the library, without scanning the rest.
- A failed download is tried once more. If that also fails, the song stays a streaming song and Activity shows the failure. The backend log records the HTTP status, and the TIDAL sidecar log has the cause.

### Saving songs users play

Turn on **Save songs users play** in the TIDAL card under **Admin** → **Download Services** to add TIDAL songs to the library as people listen. It is off by default. YouTube Music has its own switch: see [YouTube Music Downloads](#youtube-music-downloads).

> Warning: Everyone who can play TIDAL songs adds files to the shared library while this is on. Check that you have the disk space.

- Playback does not change. Each user streams as before, and the download uses the admin account.
- A song is saved when someone finishes it: it is longer than 30 seconds, and they heard half of it or 4 minutes. This is the same rule as for scrobbles, so skipped songs are not saved.
- Only that song is downloaded, not its album. It uses your download quality and naming template.
- Each save is a request that is approved automatically. Admins find them under `From plays` on the `Requests` page. The page does not show who played the song.
- Each user's plays can save up to 500 songs in 24 hours. Change it with `REQUESTS_FROM_PLAYS_PER_USER_PER_DAY`.
- Music requests must be on (`FEATURE_REQUESTS`).
- The TIDAL and YouTube Music sidecars must be as new as the backend. An older TIDAL sidecar refuses to save, and the request fails with `The TIDAL sidecar needs an update`.
- The music folder must support hard links or no-overwrite renames, as local disks and most network shares do. Otherwise the song is not saved, and the request fails.

Your own files are protected:

- A song is skipped when the library already has it, on any album and in any quality.
- An automatic download never overwrites or deletes a file. If a file is already in the place where the song would go, soundspan keeps your file. The only file it can replace is a YouTube download, as described below.
- A song that was saved once is not saved again. If you delete it from the library, it stays deleted.

#### Upgrading songs from YouTube

**Upgrade songs from YouTube** appears below the switch and is on by default. When someone finishes a TIDAL song that the library only has as a YouTube download, soundspan downloads it from TIDAL and uses that file instead. Likes, playlists and play counts stay with the song.

The YouTube file is not deleted. It moves to the hidden folder `.soundspan-replaced` in your music folder, with its artist and album folders. soundspan does not scan or clean that folder, so you can restore files from it or empty it yourself.

All of these must be true, or nothing is replaced:

- The library file was downloaded from YouTube by soundspan, still carries soundspan's YouTube tag, and is not lossless.
- The artist, full song title and album are the same, in the library and in the file itself, and the lengths are within 3 seconds.
- **Download Quality** is Lossless or Max / Hi-Res, and TIDAL has the song in lossless quality.
- The music folder supports hard links. Without them, soundspan could not always put a file back under its own name, so it leaves the YouTube file alone.

### File naming template examples

```text
# Default
{album.artist}/{album.title}/{item.number:02d}. {item.title}

# Disc-track format
{album.artist}/{album.title}/{item.volume}-{item.number:02d} {item.title}

# With year
{album.artist}/{album.title} ({album.date:%Y})/{item.number:02d}. {item.title}
```

Default template:

```text
{album.artist}/{album.title}/{item.number:02d}. {item.title}
```

### TIDAL sidecar environment values

| Variable            | Default        | Description                   |
| ------------------- | -------------- | ----------------------------- |
| `TIDAL_TRACK_DELAY` | `3`            | Delay between track downloads |
| `MUSIC_PATH`        | `/music`       | Path for downloaded music     |
| `TIDDL_PATH`        | `/data/.tiddl` | Sidecar cache/config path     |
| `DEBUG`             | _(unset)_      | Enable debug logging          |

Main-channel image:

```bash
docker pull ghcr.io/soundspan/soundspan-tidal-streamer:main
```

`ghcr.io/soundspan/soundspan-tidal-downloader` is published as an alias of `soundspan-tidal-streamer`, and the `tidal-downloader` Compose hostname resolves to `tidal-streamer`.

## YouTube Music Downloads

Use YouTube Music as a download source for albums, the same way TIDAL works.

> Disclaimer: Uses unofficial libraries (`ytmusicapi`, `yt-dlp`). Intended for personal use.

### Setup

1. Ensure the `ytmusic-streamer` sidecar is running
2. Open **Admin** → **YouTube Music** and enable YouTube Music
3. Open **Admin** → **Download Preferences**
4. Choose **YouTube Music (Albums)** as the primary source, or pick **Try YouTube Music** as the fallback for another source
5. Save

No account link is needed for downloads — the sidecar uses public album pages.

### How it works

When a download job runs, soundspan searches YouTube Music for the album, then the sidecar downloads each track and files it under your music folder as `Artist/Album/01. Title.mp3`. The library scanner picks the album up automatically when the job finishes.

A single, an EP and an album can share a title. The rules in [Albums, EPs and singles](#albums-eps-and-singles) decide which one downloads. YouTube Music reports the kind in the language of `YTMUSIC_LANGUAGE`, and soundspan reads the words `Album`, `EP` and `Single`. In a language with other words, artist and title decide.

If the album is not found on YouTube Music, the job follows your **When Primary Source Fails** setting — it can hand off to Soulseek, Lidarr, or TIDAL, or skip.

### Saving songs users play

Turn on **Save songs users play** under **Admin** → **YouTube Music** to add YouTube Music songs to the library as people listen. It is off by default and follows the [same rules as TIDAL](#saving-songs-users-play), with these differences:

- No account is used for the download.
- The song is filed with its album, as `Artist/Album/04. Title.mp3`.
- Only songs that YouTube Music lists on an album are saved. Other videos are skipped, for example a DJ set that you opened by pasting its link.
- A YouTube download never replaces anything.

### Stopping downloads

The sidecar rejects new video and album downloads with HTTP 503 during shutdown. It cancels waiting work and asks active downloads to stop. Both queues share a 20-second shutdown window. After that, the sidecar cancels the remaining async tasks. A running extractor or FFmpeg process can continue until it reaches a cancellation check, finishes or the container stops.

Cancelling an album keeps tracks already installed. The worker checks cancellation before installing each temporary track. Job history is local to the sidecar process and resets on restart.

### Sidecar environment values

| Variable                        | Default  | Description                              |
| ------------------------------- | -------- | ---------------------------------------- |
| `MUSIC_PATH`                    | `/music` | Path for downloaded music                |
| `YT_ALBUM_DOWNLOAD_CONCURRENCY` | `1`      | Album download jobs processed at once    |

## Last.fm and ListenBrainz Scrobbling

Each user can send their soundspan listening history to Last.fm and/or ListenBrainz. Connections are per user, under **Settings** -> **Scrobbling**. Plays from the web app and from connected Subsonic clients both forward.

The web app sends a now-playing update when a song starts. It sends one scrobble when the listen meets the [Last.fm rule](https://www.last.fm/api/scrobbling): the track is longer than 30 seconds and was heard for half its duration or 4 minutes, whichever is earlier. Subsonic clients decide for themselves when to submit a play.

### ListenBrainz setup

No server configuration is needed.

1. Copy your user token from `listenbrainz.org/settings`
2. Open **Settings** -> **Scrobbling**, paste the token, and click **Connect**

### Last.fm data

soundspan works without Last.fm data: see [Music data sources](#music-data-sources). Last.fm sends artist, album, song and chart data only when the owner of the API key has a [Last.fm Pro](https://www.last.fm/pro) subscription. Scrobbling works without Pro. The Pro subscription of a listener does not count, only that of the account that created the key.

When Last.fm refuses the key, soundspan stops asking for data and tries again after an hour. A successful **Test Connection** or a different key ends the wait. Mood tag lookups check the key before each batch of songs. Stored mood tags stay as they are. Search leaves Last.fm out, and **Re-run** for mood tags reports that Last.fm cannot send them.

### Last.fm setup

The server operator must first create a free Last.fm API account (https://www.last.fm/api/account/create) and set two environment values:

```bash
LASTFM_API_KEY=your_api_key
LASTFM_SHARED_SECRET=your_shared_secret
```

`LASTFM_API_KEY` may already be set for metadata enrichment; scrobbling additionally requires the shared secret. Helm users storing keys in an existing Secret must add `LASTFM_SHARED_SECRET` to it.

An API key that an admin saves in soundspan wins over `LASTFM_API_KEY`. The shared secret comes only from the environment. Both must belong to the same Last.fm API account, or Last.fm rejects the connection. If you save a key in soundspan, use the key that belongs to `LASTFM_SHARED_SECRET`.

These two values identify your soundspan server as an application to Last.fm — like an OAuth app credential. They are not a listener account and never receive scrobbles. Each user still connects their own Last.fm account, and each user's plays go to their own Last.fm profile.

The shared secret is intentionally never displayed in any admin screen. The Scrobbling settings page reports which of the two values is missing when Last.fm is unavailable.

Then each user connects their own account:

1. Open **Settings** -> **Scrobbling** and click **Connect Last.fm**
2. Approve the connection on the Last.fm page that opens
3. Return and click **I've approved — finish connecting**

### Notes

- Each service has its own enable toggle; **Disconnect** removes the stored credential
- API clients that log plays through `POST /api/plays` should send a `playId` (a UUID they generate). Retries with the same `playId` never duplicate the play or its scrobble. `POST /api/plays/{playId}/complete` sends the scrobble. Without a `playId`, each request logs a play and scrobbles it immediately
- API clients that only request `GET /api/library/tracks/{id}/stream` get a play in their history, but no scrobble. A client that logs its own plays adds `recordPlay=client` to the stream URL so the play is not counted twice
- Scrobbles and now-playing updates are delivered in the background; playback is never delayed. A scrobble that fails is retried up to two times. A now-playing update that fails is dropped, because it could replace the update of a newer song
- If a service rejects a stored credential, that connection is disabled and the user is asked to reconnect

## Podcasts

Podcast discovery and subscriptions require no credentials. Search uses the
iTunes discovery catalog. Subscriptions use each podcast's RSS feed for episode
metadata and playback.

1. Open **Podcasts**
2. Search the iTunes catalog or add an RSS feed
3. Subscribe to keep the feed in your library

Subscribed podcasts also appear in [Subsonic clients](SUBSONIC_CLIENTS.md#podcasts), with shared positions.

## OpenSubsonic API Compatibility

soundspan exposes a Subsonic/OpenSubsonic-compatible `/rest` surface.

- Full contract and known-gap policy: [`OPENSUBSONIC_COMPATIBILITY.md`](OPENSUBSONIC_COMPATIBILITY.md)
- Split deployment client URL guidance: use frontend base URL
- Backend-direct deployments can target backend URL directly

Local smoke check:

```bash
cd backend
npm run test:smoke:subsonic-proxy
```

---

## See also

- [Configuration and Security](CONFIGURATION_AND_SECURITY.md) — Secret handling and external access settings
- [Environment Variables](ENVIRONMENT_VARIABLES.md) — Complete env var reference by container
- [Deployment Guide](DEPLOYMENT.md) — Docker and compose deployment options
- [Usage Guide](USAGE_GUIDE.md) — Navigation, playback behavior, and administration
