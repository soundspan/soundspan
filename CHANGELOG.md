# Changelog

All notable changes to soundspan are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

### Changed

- **Security updates of dependencies.** The backend and frontend move to `ws` 8.23.4. A client could send a message in very small parts and block the backend while it read them. The backend also moves to `js-yaml` 4.3.3, `glob` 15.0.20 and `minimatch` 11.0.31. No change in behavior is intended.

### Fixed

- **TIDAL albums no longer contain broken songs.** When TIDAL refused a track or sent only a part of it, soundspan saved the answer as the song, reported a success, and kept the broken file at the next try. Every track now must play and have its full length, as for single songs. A track that fails counts as failed and leaves no file, and the rest of the album continues. The next download of an album also replaces broken files from before, and moves the old ones to `.soundspan-replaced`. See [broken files](docs/INTEGRATIONS.md#broken-files).
- **Subsonic clients show your genres.** The genre list, the songs of a genre and the albums of a genre were always empty, because they read a table that soundspan does not fill. They now use the same genres as the `Listening preferences` picker, and the counts match the lists. See [the compatibility notes](docs/OPENSUBSONIC_COMPATIBILITY.md#implementation-gaps-inside-already-implemented-endpoints).
- **Genres work in mixes, radio, search and recommendations.** These features also read the table that soundspan does not fill. The daily genre mix never appeared. Subsonic clients got no random songs for a genre, and a search with a genre found no songs. Similar songs, album recommendations, radio from a song and workout radio did not use genres, and the party, workout and focus mixes missed songs that only their artist gives a genre. They now use the same genres as the genre list of Subsonic clients. The `Genres` count on the library health page listed analyzed songs that have a genre, and left out songs that were not analyzed. It now counts exactly the songs for which soundspan has no genre.
- **One bad song no longer stops the analysis of your library.** A song that crashed the analyzer went back into the queue with the other songs of its batch, and crashed it again, without end. Now the analyzer runs these songs one at a time. Only the song that causes the crash uses up its retries, and then it is shown as failed. After a timeout, the analyzer also replaces the stuck process (#1349).
- **The health check of the audio analyzer finds a stuck analyzer.** It looked for a process with the right name and always passed. Now it fails when the analyzer makes no progress for longer than its longest step allows, and Kubernetes restarts the analyzer. The Helm chart does not check an older analyzer image, which lacks the new script (#1349).
- YouTube Music album imports retain the requested release group and name failed songs in partial download history. Partial downloads keep missing songs available for streaming on library albums with catalogue persistence enabled.
- Artist pages no longer cache failed MusicBrainz artist or discography lookups as missing albums.
- YouTube Music album downloads use the same primary player clients as individual song downloads.
- Subsonic hides fileless catalogue placeholders after a local import. The scanner also checks for missing artwork when importing into a cached catalogue album.
- **TIDAL and YouTube Music covers load faster while browsing.** With a full image cache, each new cover read the whole cache folder first, and all other covers waited in line behind it, also those already in the cache. On network storage, that could take a second for each new cover. Now a new cover checks only the images it replaces, and cached covers do not wait. Two backend processes that share the folder no longer delete each other's unfinished images, which could leave a cover missing (#1338).
- **Play on the Playlists page plays TIDAL and YouTube songs.** The Play button on a playlist cover asked your library for these songs, so they were skipped, and after three in a row the player stopped. Now they play as they do on the page of the playlist. If no song can be played or the playlist does not load, a message says so.
- **Playlists are volume leveled.** Playlists, `My Liked`, mixes, mood mixes, playlists of linked servers and Listen Together groups played each song at its original volume, although [volume leveling](docs/USAGE_GUIDE.md#volume-leveling) was on. Measured songs in them can now sound quieter or a little louder than before. For songs from `My Liked`, the full-screen player also names the linked server that they come from.
- **The desktop app window no longer hides controls or gets stuck in place.** With the title bar hidden, the window buttons covered the notifications and user menu, and nothing could move the window. The top bar and the page now start a little lower, below the buttons, and you can drag the space beside the buttons to move the window. The full-screen player, menus, panels and dialogs start below them too. See [the desktop app window](docs/USAGE_GUIDE.md#desktop-app-window) (#1339).
- **Songs in Japanese, Korean, Cyrillic and other scripts are no longer mixed up.** soundspan ignored all letters outside the Latin alphabet when it compared names, so two songs or albums without Latin letters counted as the same. A playlist import could pick an unrelated song from your library, a TIDAL or YouTube Music song could be linked to the wrong library song, a waiting album download could be marked as completed, and streamed songs of equal length could show the lyrics of each other. Names now match by their letters in every script, and names of symbols only, such as `!!!` or `÷`, match only the same symbols. Names that mix scripts can get a lower match score than before. Wrong links that are already stored stay as they are.
- **Streamed songs are no longer linked to a song of another artist.** An equal title could outweigh a different artist. A song on TIDAL or YouTube Music could then count as a library song with the same title by someone else, and a playlist import could pick that library song. Playlists could play the wrong one, and plays and dislikes could count for both. Now the artist must fit too. The background job also finds such links that soundspan made before and releases them without your help. Your playlists, plays, likes and files stay, and links that an administrator set do not change. A streamed song that was released can appear beside your library songs again. See [how artists are compared](docs/ARCHITECTURE.md#artist-check-for-track-mappings).
- **Lyrics in your music files show up.** soundspan looked for the files in the wrong folder, so it never read their lyrics tags and asked LRCLIB for every song. It now reads synced and plain lyrics from the file first, also for songs that it had marked as having no lyrics. Lyrics that it already saved from LRCLIB stay.
- **A short LRCLIB outage no longer hides lyrics for good.** When LRCLIB was busy, failed or answered too late, soundspan saved "no lyrics" for the song and never looked again. It now saves nothing and tries again after a short pause. A song that LRCLIB does not have is looked up again after 30 days, which also repairs songs marked by mistake. See [lyrics](docs/USAGE_GUIDE.md#lyrics).
- **Random songs, radio and mixes use your whole library.** In a large library they picked only from the songs that were added first, so new music did not appear. This concerned random songs in Subsonic apps (the first 5,000 songs), radio from a playlist or from several songs (the first 4,000 songs with analysis), and most Made For You mixes and custom mood mixes (the first 50 to 1,000 matches). They now pick from all songs that match. Between artists with equally many songs, chance decides, and not who was added first. A mix that stays the same for the day still does, unless the library changes.
- **Deep Cuts counts only your own plays.** The mix left out songs that other users of the server had played.
- **The All-in-One container restarts its backend after a crash.** After an unexpected error, the backend closed cleanly and reported success, so the container's process manager left it stopped. It now reports a failure and starts again (#1342).
- **Uninstalling the Helm chart keeps your data.** `helm uninstall` deleted the database, the music volume and the encryption key that the chart had created, although its README said that the volumes stay. A change of `deploymentMode` deleted the old database volume too. These objects now stay, and a reinstall with the same name uses them again. An existing release is protected after its next upgrade. See [the upgrade notes](docs/UPGRADING.md#unreleased-the-helm-chart-keeps-your-data-on-uninstall).
- **Another listener no longer overwrites your position in Audiobookshelf.** soundspan sent the audiobook progress of every user to the one Audiobookshelf account that owns the API key. Now an administrator names the user who owns the key in **Admin → Media Servers**, and only that user's progress and resets are sent. Everyone's position in soundspan stays separate, as before. **With several users, nothing is sent until you name this user: read [what to do after the upgrade](docs/UPGRADING.md#unreleased-name-the-user-who-owns-the-audiobookshelf-api-key).** A server with one user keeps its sync. After a change of the API key, progress is sent with the new key without a restart.
- **An admin page that was open for a while no longer turns Audiobookshelf off.** A page opened before another administrator turned Audiobookshelf on turned it off again when it saved any other setting, and soundspan then deleted the audiobook progress of every user. The page now sends this switch only after you change it. When the server and API key come from a synchronized `.env` file, choosing who sends progress no longer removes the key or replaces the server address in that file. Read [what happens when you turn Audiobookshelf off](docs/INTEGRATIONS.md#turn-audiobookshelf-off).
- **Saving the admin settings changes only what you edited.** The page sent every setting with each save. A page that was open for a while turned Lidarr, TIDAL, YouTube Music and other features off again, turned library deletion back on, and brought back old passwords and keys. Every save, also from a fresh page, removed `LIDARR_API_KEY`, `FANART_API_KEY` and `OPENAI_API_KEY` from a synchronized `.env` file when they were not stored in the settings, and replaced `LIDARR_URL`. Now a save sends only the settings that you changed, and the ones that belong to them, such as a server and its key. To set up the Lidarr webhook again, save without any change. When the stored download source is not set up, the page shows that instead of another source. See [saving the admin settings](docs/CONFIGURATION_AND_SECURITY.md#saving-the-admin-settings).
- **The Admin page warns before it deletes audiobook progress.** Turning Audiobookshelf off deletes the progress of every user in the audiobooks of your server, and the page did not say so. It now asks for a confirmation first.
- **Shuffle plays the whole queue before Match Vibe takes over.** With shuffle on, automatic Match Vibe started when the song at the end of the list came up, at any point of the shuffled order. It then replaced the songs that had not played and turned shuffle off. When the shuffled order ended on another song, the music stopped instead of going on with similar songs. Now it starts with the last song that shuffle plays. The queue page also shows the shuffled order in `Next Up` and `Previously Played`, and moving a song there changes when it plays.
- **New podcast episodes keep coming.** soundspan looked for new episodes only as the last step of music enrichment. When every song and artist was enriched, or enrichment was paused, podcasts stopped updating. Each feed is now checked about once an hour on its own schedule. A feed that fails is tried again in one of the next runs, which start every 5 minutes, and does not stop the others. See [podcast behavior](docs/USAGE_GUIDE.md#podcast-behavior).

## [2.11.0] - 2026-12-28

### Added

- **ARM support.** All images run on 64-bit ARM Linux as well as on Intel and AMD, and Docker selects the correct one. Tempo, key and moods match on both in our test songs. See [supported hardware](docs/DEPLOYMENT.md#supported-hardware) (#915).

### Changed

- **Radio starts faster in large libraries.** Mood, decade and all-songs radio, and workout radio for analyzed songs, pick songs through an index instead of a random sort of all matches. The picks use the same method as `Shuffle` and discovery radio (#1308).
- **Newer base for the images.** The All-in-One, backend and frontend images use Debian 13 and Node.js 26. The audio analyzer and the All-in-One image run Python 3.14 and NumPy 2, with Essentia 2.1b6.dev1438 on Intel and AMD and 2.1b6.dev1485 on ARM. Existing analysis and vibe data stay valid, and nothing is analyzed again. The All-in-One image also moves from Redis 7.0 to 8.0. Read [how to go back to an earlier version](docs/UPGRADING.md#debian-13-images) before you downgrade it.

### Deprecated

- `config.deezerApiKey` in the Helm chart and `DEEZER_API_KEY` are deprecated. They have no effect, because the Deezer requests need no key. You can remove them. Your Deezer results do not change.

### Fixed

- **Songs no longer disappear from the library every night.** When Discover Weekly had recommended an album, soundspan took other albums with the same title for its downloads, such as a second "Greatest Hits". The daily data check then removed their songs with likes, ratings and playlist entries, and the next scan added them again without these. The files were never touched. Now a recommendation with the same title is not enough, and the data check does not remove songs. Albums that were marked by mistake return to the library when the worker starts. Likes, ratings and playlist entries that are already lost do not come back (#1335).
- **Saving the admin settings keeps your audiobook progress.** While Audiobookshelf was turned off, every save of the admin settings deleted the audiobook progress of all users, also in audiobooks of linked servers. Now soundspan deletes progress only when you turn Audiobookshelf off, and only in the audiobooks of your own server (#1336).
- **Bad song files no longer disturb the analysis of other songs.** A file that is empty or has no readable audio is now marked as failed with the reason, and no longer as analyzed. Opus songs could crash the analyzer and delay the other songs in the queue. They can still get loudness and a fingerprint, but no tempo, key or moods (#1312).
- **The Lidify migration guide keeps your library.** The guide did not say how to move the database, so soundspan started empty. It has a tested procedure for the All-in-One container and the split stack, and says which Lidify versions work. See [Migrating from Lidify](docs/MIGRATING_FROM_LIDIFY.md).
- **Docker Compose passes on your settings.** About 40 settings in `.env` had no effect in either Compose stack, and nothing reported it. Among them were `TRUST_PROXY_HOPS`, `SECURE_COOKIES`, `ADMIN_RESET_PASSWORD` and `TRACK_REMOVAL_RETENTION_DAYS`. The All-in-One file left out more, such as the analyzer, transcoding and Lidarr settings. Each one now reaches every container that uses it. **Values that were ignored can start to work: read [what to check in your `.env` file](docs/UPGRADING.md#docker-compose-passes-on-your-settings) before you upgrade.** Nothing changes for settings that you leave out (#1304).
- The worker of the split stack gets the addresses of the TIDAL and YouTube Music services. It looked for them inside its own container, so downloads through them could not work with the `worker` profile or the HA override (#1304).
- A copy of `.env.example` with the required secrets filled in works for the split stack and for All-in-One. It pointed the split stack at a development database, left out `POSTGRES_PASSWORD`, and used names for the analyzer settings that Compose does not read (#1304).
- `NEXT_PUBLIC_LISTEN_TOGETHER_ALLOW_POLLING`, `NEXT_PUBLIC_API_PATH_MODE` and `NEXT_PUBLIC_APP_VERSION` from `.env` apply when you build the split-stack frontend (#1304).
- Helm chart: `config.audiobookshelfToken` reaches the backend and the worker in all deployment modes. The chart set a variable that soundspan does not read. A Secret with the key `AUDIOBOOKSHELF_TOKEN` keeps working. Read [what to check before you upgrade](docs/UPGRADING.md#the-audiobookshelf-setting-of-the-helm-chart) (#1306).
- `scripts/k8s-rollout-slo-check.sh` finds repeated skips of scheduled jobs. It searched for text that the backend never logs, so this part of the check always passed (#1306).
- The install example for separate API and worker pods in the chart README renders (#1306).
- **Turning audio analysis off works in the All-in-One image.** With `AUDIO_ANALYSIS_ENABLED=false`, the container does not start the audio analyzer or the vibe provider. Before, the analyzer kept running and analyzed waiting songs. On every deployment, the switch now also stops the queueing of missing loudness measurements. Songs wait while analysis is off and are analyzed after you turn it on. See [hosts with little memory](docs/DEPLOYMENT.md#hosts-with-little-memory) (#1307).
- The documentation no longer promises GPU acceleration. The published images do not contain the CUDA libraries, so analysis runs on the CPU, also with `--gpus all`. See [GPU support](docs/ADVANCED_ANALYSIS_AND_GPU.md#gpu-support) (#1307).
- **Subsonic clients remove the song you selected.** In a playlist that also has TIDAL, YouTube Music or removed songs, a Subsonic client could delete a different song. It now removes the song at the position that the client shows, and the hidden songs stay in place (#1305).
- **Subsonic clients keep the songs they cannot show.** Some clients save a changed playlist by replacing the whole list. That deleted its TIDAL, YouTube Music and removed songs. They now stay behind the song they followed. If that song is removed, they follow the nearest earlier song that is left. If the client replaces every song, they go to the end.
- **Public playlists open in Subsonic clients.** They show their real owner and their cover, and only the owner can change them. Before, clients listed them as your own and could not open them. `songCount` in `getPlaylists` no longer counts songs that the client cannot see (#1305).
- Subsonic album lists return starred albums. `type=starred` in `getAlbumList` and `getAlbumList2` was always empty (#1305).
- Songs from `getAlbum` and album folders in `getMusicDirectory` include `albumGain` and `albumPeak` when the album is measured (#1305).
- **Failed registrations with an invite count once.** Each one counted twice toward the shared limit of 40 failed sign-in requests in 15 minutes. Requests to the queue dashboard also count once (#1303).
- **No proxy warning from the metrics endpoint.** The default proxy setting no longer logs `ERR_ERL_PERMISSIVE_TRUST_PROXY` on a scrape (#1303).
- **Lidarr can report downloads again.** soundspan rejected every call of the webhook that it set up in Lidarr, and new installs could not create the webhook at all. Saving the Lidarr settings now creates a secret and sends it to Lidarr, and the setup wizard does the same. Existing installs must [save the Lidarr settings once](docs/UPGRADING.md#lidarr-webhook). Lidarr 2.9.4 or later is needed (#1322).
- **Albums imported by Lidarr show up without its webhook.** When the webhook did not arrive, soundspan marked the download as completed but did not scan the library. With `Auto sync library` off, the album stayed missing. The download check, which runs every 2 minutes, now also requests the scan for downloads that soundspan started. An import that arrives about 15 minutes after the download started no longer counts as failed (#1323).
- **Discover Weekly no longer waits for one slow album.** This applies to `DISCOVERY_MODE=legacy`. After 30 minutes, soundspan continues with the albums that it has. When no album arrives within 60 minutes, or a batch is still open after 2 hours, the batch is marked as failed (#1323).
- Audiobook covers load when Audiobookshelf is turned on and its server and API key come only from `AUDIOBOOKSHELF_URL` and `AUDIOBOOKSHELF_API_KEY`. The audiobook pages and the audiobook sync used only the admin settings for covers. While Audiobookshelf is turned off, soundspan does not request covers from it. Saved covers and covers of linked servers still load.
- The backend image has its API description and vibe vocabulary again. `/api/docs` and `/api/docs.json` listed no endpoints, and vibe text search ran without the vocabulary that improves its matches. The API description of every install also includes the Discover endpoints (#1324).

### Security

- **Failed Subsonic sign-ins are limited.** After 30 failed sign-ins in 15 minutes, soundspan blocks that username or API key from that address. After 150, it blocks the address. A blocked app gets a Subsonic error with code 0. Before, failures did not count, and an app that stopped 31 songs in 15 minutes could be locked out. Errors such as "not found" do not count. See [failed OpenSubsonic sign-ins](docs/CONFIGURATION_AND_SECURITY.md#failed-opensubsonic-sign-ins) (#1303).
- **The API documentation needs a sign-in.** In production, `/api/docs` showed the full API description to every visitor. It now asks for a sign-in to the web app, like `/api/docs.json`. Any user can read it. Set `DOCS_PUBLIC=true` to keep it public. See [the upgrade notes](docs/UPGRADING.md#the-api-documentation-needs-a-sign-in) (#1324).
- **An Audiobookshelf API key with a line break stays out of the log.** When a pasted key contained a line break, audiobook sync and playback worked, but new covers failed to load and the error log showed the whole key. soundspan now removes the line break, so covers load too. If your logs contain `is an invalid header value`, create a new API key in Audiobookshelf and delete the old one.
- Audiobook covers in the library follow the same rules as audiobook sync and playback to select the Audiobookshelf server and API key. With an API key from `AUDIOBOOKSHELF_API_KEY` and no key in the admin settings, soundspan sent that key to the server URL in the admin settings, which is `http://localhost:13378` by default. These covers are also no longer requested while Audiobookshelf is turned off.
- `GET /api/system-settings` does not return `lidarrWebhookSecret` anymore. `POST` answers 400 for a secret that Lidarr cannot send: more than 1024 characters, or other than printable ASCII.

## [2.10.0] - 2026-12-26

### Added

- **Don't recommend this song.** The menu of a song can keep it out of your station, radio, Match Vibe, mixes, Trending Now and the next Discover Weekly in recommendation mode. It also counts against the artist in your suggestions. It works for library, linked-server, TIDAL and YouTube Music songs. Select `Undo` in the message, or `Recommend this song again` in the menu, to take it back. See [the usage guide](docs/USAGE_GUIDE.md#songs-you-do-not-want-recommended).
- **Trending Now plays the chart your way.** Explore shows up to 20 songs of the Deezer chart, or of the global Last.fm chart with a [Last.fm Pro key](docs/INTEGRATIONS.md#lastfm-data). Songs of artists you play, or of similar ones, come first in an order that changes every day. The others follow in chart order. Songs that the library or a linked server has play from there, and the rest play from TIDAL or YouTube Music in the order that the admin set. Songs and artists you dislike are left out. The row replaces Popular Artists on Explore. Popular Artists stays on Home. Pages read stored data only. Based on the idea and work of @SupremeMortal in #1013 (#989).
- **New Releases For You and a Release Radar that works without Lidarr.** Explore lists albums, EPs and singles of the last 90 days by the artists you play, like or picked, minus what the library has. Each card has one button: `Download` for admins, `Request` for everyone else. `Show all`, or `Release Radar` in the menu, opens a page that lists all of them and the announced releases of the next 90 days. Lidarr stays optional and adds the calendar of its monitored artists. Dates come from MusicBrainz. The worker looks them up daily, so pages do not wait for it. Select `Not interested` to hide a release for good. Based on the idea and work of @SupremeMortal in #1013 (#989).
- **Recommended For You finds artists outside your library.** Home and Explore suggest up to 20 artists that the library does not have and say why. Suggestions follow your plays and likes from every source, your dislikes, and your saved artists and genres. They change every day. Select `Not interested` to hide an artist for good. Pages read stored data only, so the section does not wait for Last.fm or picture services. Based on the idea and work of @SupremeMortal in #1013 (#989).
- **Podcasts in Subsonic clients.** Apps such as Tempus, DSub2000 and Ultrasonic show the podcasts you subscribe to in soundspan. Play, seek and download episodes there, and continue in the web player from the same position, or the other way round. Manage subscriptions in soundspan. Podcasts stay out of play history and scrobbles. Each app resumes in its own way: see [Podcasts in Subsonic clients](docs/SUBSONIC_CLIENTS.md#podcasts).
- **Share one TIDAL account.** Admins can turn on `Share TIDAL streaming with all users` in the TIDAL download card, so users search, browse and stream without their own link. It is off by default. While it is on, everyone sees the mixes of the shared account, the TIDAL card is hidden in user settings, and the `Streaming quality` setting selects the TIDAL quality, up to Hi-Res with Original. Sharing may be against TIDAL's terms. See [Share one TIDAL account](docs/INTEGRATIONS.md#share-one-tidal-account). Based on work by @SupremeMortal.
- **Save songs users play.** Admins can turn on `Save songs users play` for TIDAL, for YouTube Music, or for both. When someone hears half of a song or 4 minutes of it, the song is longer than 30 seconds, and the library does not have the song, soundspan downloads that song through an automatically approved request. Existing files are never overwritten or deleted. Both settings are off by default. Admins see the saved songs under `From plays` on the `Requests` page, without the listener's name. See [Saving songs users play](docs/INTEGRATIONS.md#saving-songs-users-play). Based on an idea and a first version by @SupremeMortal (#1016).
- **Upgrade songs from YouTube.** While TIDAL songs are saved, a lossless TIDAL copy can replace a song that soundspan downloaded from YouTube Music. Likes, playlists and play counts stay. The old file moves to the hidden folder `.soundspan-replaced`. Turn it off with `Upgrade songs from YouTube`.
- **Search more music catalogs.** Search finds songs and artists outside your library in Deezer and TIDAL as well as Last.fm, and songs in YouTube Music. Deezer needs no account, so external results also work without a Last.fm key. Results appear as each service answers, a song that several services have is one row, and `Show all songs` loads up to 300 songs per service, or 100 from YouTube Music, as you scroll. soundspan sends the search text to Deezer. See [Search catalogs](docs/INTEGRATIONS.md#search-catalogs). Based on work by @SupremeMortal in #1018.
- **Find and add albums from Search.** Search lists albums from Deezer and TIDAL under `More albums`. Open one, download it or request it from the results. The menu of an external song can add its album, or only that song when TIDAL or YouTube Music has it. soundspan asks MusicBrainz for a certain match before it downloads or requests anything.
- **Let trusted users skip the request review.** Admins can turn on `Approve requests automatically` for a user in User Management. That user's album requests start downloading at once, under the oldest admin account. It is off by default. Albums that the library may already have still go to the admins. See [Requesting Music](docs/USAGE_GUIDE.md#requesting-music).
- **Request limits per user.** Admins can limit how many requests a user has open, and how many they make in 7 days. A 7-day limit replaces the daily limit for that user. `GET /api/requests/availability` reports the limits that apply.
- `GET /api/metadata/album-match` finds the MusicBrainz release group of an album by artist and title.
- `GET /api/search/catalog/{provider}` searches one music catalog. `GET /api/system/features` includes `streamingServiceOrder`.
- `REQUESTS_FROM_PLAYS_PER_USER_PER_DAY` limits how many songs one user's plays can save in 24 hours (default 500).
- `GET /api/requests` and `GET /api/requests/mine` accept `origin=play` to list songs saved from plays. Rows include `origin` and `trackTitle`.
- **Choose the owner of your media files.** Set `SOUNDSPAN_UID` and `SOUNDSPAN_GID` to run the split Compose stack with the IDs that your storage needs. The default stays `1000`. Existing installs must change the owner of their volumes first: see [File ownership](docs/DEPLOYMENT.md#file-ownership-uid-and-gid). On Kubernetes, use the [chart's pod security context](docs/KUBERNETES.md#custom-uid-and-gid).
- The individual container images run as any UID in group 0, as OpenShift's `restricted-v2` policy requires. The All-in-One image still needs root. See [OpenShift and arbitrary UIDs](docs/KUBERNETES.md#openshift-and-arbitrary-uids).

### Changed

- Radio, Match Vibe, Made For You mixes and Discover Weekly in recommendation mode leave disliked songs out. Before, they could still play them. Dislikes made through the API or in old versions count too.
- `POST /api/library/remote-tracks/{id}/preference` stores `thumbs_down` for TIDAL and YouTube Music songs. It used to remove the like only and answer `clear`. `GET` returns the dislike. An invalid TIDAL id gets a 400 for `GET` and for every signal.
- **Discovery and artist pages work without Last.fm.** Similar artists, Trending Now, Popular Artists and the best-known songs and albums come from Deezer, and genres from ListenBrainz or Deezer. Neither needs a key. Recommended For You, Discover Weekly, artist pages, artist mixes and song recommendations use them. An API key whose owner has Last.fm Pro still puts Last.fm first. Artists without similar artists or genres are looked up again after the upgrade. See [Music data sources](docs/INTEGRATIONS.md#music-data-sources).
- Release Radar has the same compact header as the other pages, and its title is `Release Radar`. A tall empty banner stood above the old title, `New & Upcoming`.
- Search shows Soulseek files in their own section below the songs. They took the place of library songs on the `All` tab.
- The buttons in the desktop player bar accept clicks a few pixels outside their icons, where a click used to open the full player.
- `GET /api/releases/radar` also lists releases of artists that the user plays, likes or picked. `source` is `lidarr` or `musicbrainz`, each release has `artistCredit`, `type` and `coverPending`, and `isPending` says that lookups still run. While an admin shares one TIDAL account, the routes for a personal TIDAL sign-in answer 409.
- `GET /api/recommendations/for-you` returns suggestions instead of library artist rows: `id` is a suggestion id, `mbid` can be `null`, `reason` and `reasonArtist` explain the pick, and `coverPending` marks a picture that nobody has looked up yet. `heroUrl` and `albumCount` are gone. The largest `limit` is 20.
- `Add song to library` for TIDAL songs uses a durable queue. Waiting songs survive a restart, there is no limit of 25 waiting songs, and only the new file is scanned.
- The individual images set `HOME=/tmp`, name their user as the number `1000` instead of `node` or a service name, and give group 0 write access to their cache, log and data directories. The split Compose containers join group 0, except YouTube Music. The YouTube Music image still starts as root and then drops to that user. Nothing changes for installs that use the default IDs.
- The audio analyzer and All-in-One images include the license notice of the Essentia MusiCNN models in `/app/licenses/essentia-models`. The models are unchanged and allow non-commercial use only.

### Removed

- Library scans no longer move music from a `Soulseek` folder to `Singles`. This was a one-time step for downloads of very old versions, but it also moved folders that people had made themselves. Music in `Soulseek` is scanned where it is.

### Fixed

- A library scan no longer hides a song whose file was added while the scan ran, or whose file could not be checked. This could happen with several workers.
- `Sync Library` ends when it joins a scan that soundspan started itself. The first-run sync page kept waiting after such a scan was done.
- **`Auto sync library` works.** The switch was saved but nothing used it, so files that you added yourself appeared only after a manual scan or a download. soundspan now scans the music folder every hour while the switch is on, which is the default. It skips its turn while another full scan waits or runs. See [Adding and removing files yourself](docs/USAGE_GUIDE.md#adding-and-removing-files-yourself).
- Several album requests sent at the same moment can no longer exceed the request limit of a user.
- **soundspan no longer deletes or replaces files that nobody asked it to touch.** The music folder is shared with Lidarr, other programs and your own copies, but several places treated what they found there as theirs. Every path that deletes, moves or overwrites a file was checked:
  - **Deleting an artist** removed the whole top folder of its files. For `Singles/Artist/Album`, that was all of `Singles`. It also removed any folder named like the artist, and told Lidarr to delete the artist's files. Deleting an artist, album or track now removes only the files of its tracks, and folders that are empty afterwards. Artwork, playlists and files that changed after the last scan stay. soundspan asks Lidarr to stop managing a deleted artist, and Lidarr deletes nothing itself.
  - **The Lidarr queue cleanup** removed every download with a warning or a waiting import, together with its data, also downloads that somebody started in Lidarr and healthy ones that were about to be imported. It now removes only failed downloads that belong to a running request of soundspan.
  - **TIDAL album and track downloads** replaced a file that already had the name, and deleted the copy of a song in another format. They keep every existing file and count the song as present. To replace a song, delete it first.
  - **Soulseek downloads** replaced a file with the same name. They get a numbered name such as `Song (2).flac` instead, unless the existing file has the same size.
  - **YouTube Music album downloads** could replace a file that another program added at the same moment.
  - **Discover Weekly** in the legacy download mode (`DISCOVERY_MODE=legacy`) deleted the rejected albums of last week, even when another listener still had them or the files were yours. When all downloads of an artist failed, it could delete the artist in Lidarr with all files. It now deletes a file only with proof that it downloaded the file itself, and never while another listener has the album.
  - The clean-up of temporary transcodes removes only files with a name that soundspan gave them.
- **YouTube Music songs show up in Search again for linked accounts.** When YouTube refused to list the playlists of a linked account, soundspan switched all YouTube Music searches of that listener to a fallback that finds nothing. Search and song matching then had no YouTube Music results until the next restart. Searches no longer depend on the linked account, and a failed search is reported instead of shown as empty.
- **Last.fm without Pro no longer erases stored data.** Last.fm refuses every data call when the owner of the API key has no Pro subscription. soundspan took that for "no data": a metadata re-run deleted the stored similar artists, and a mood tag re-run deleted the tags. Both keep what is stored. Search hides Last.fm, and soundspan tries the key again every hour. See [Last.fm data](docs/INTEGRATIONS.md#lastfm-data).
- The genre picker of the listening preferences does not offer internal marks such as `_no_mood_tags`.
- The Last.fm key test tells a valid key without Pro from a wrong key.
- A song whose Last.fm lookup fails is tried up to three times in total and then stands in the list of failed items. It was marked as unknown to Last.fm at once.
- Artist enrichment keeps the stored biography and picture when no service sends one.
- TIDAL and YouTube Music downloads respect the kind of the album you pick. A single could bring the album of the same name, because both searched by artist and title only. A single and an album never replace each other. An EP is the second choice for both, because services disagree on what is an EP. When the kind is not known, artist and title decide. See [Albums, EPs and singles](docs/INTEGRATIONS.md#albums-eps-and-singles).
- **Songs with a guest written as `(with A)` match everywhere.** Search and Trending Now treat `luther (with SZA)` and `luther` as one song, like they do with `(feat. SZA)`. They play from the library or a streaming service, whichever spelling it uses. Arrangements such as `(with Strings)` stay songs of their own.
- `Play next`, `Add to queue` and `Add to playlist` in the menu of an external search result use the streaming copy of the song.
- Search keeps live versions and remixes of songs that you own. It hid them as duplicates.
- Search follows the `Playback Sources` order when it looks for a streaming copy. It always tried TIDAL first.
- A separate worker waits until the backend has applied the database migrations of its release. A worker that started first read the old schema and could run with default settings until its next restart. After 15 minutes the worker stops with an error that names the first missing migration.
- TIDAL downloads refresh an expired admin sign-in and try again. The TIDAL sidecar answered 400 instead of 401, so single-song downloads failed until another request refreshed the sign-in.
- YouTube Music album downloads work for artists, albums and songs whose names contain text such as `$HOME` or `%(title)s`.
- PostgreSQL starts in the split Compose stack (`docker-compose.yml`). It exited at once and restarted in a loop, because the password check dropped the command that starts the server.
- The backend starts when `JWT_SECRET` is empty and uses `SESSION_SECRET`, as documented. The split Compose stack passes an empty value when you do not set it, and the backend refused to start.
- The web player starts a finished podcast episode from the beginning. It started at the end when you played it from the show page or after a reload.
- The web player continues a podcast episode from the position of your other device when you press Play, in an open tab and after a reload. It no longer overwrites a later position from the other device before you play. An open show page also refreshes when you return to it.
- **Continue from another device.** A reload saves the paused queue again when the last save was lost, for example because the page closed too early. Until you pressed Play again, other devices were not offered that queue or got an old position.
- The track buttons in the desktop player stay in place when the stream quality appears. On windows between 1025 and 1359 pixels wide they moved down by 2 pixels.
- Builds of the audio analyzer and All-in-One images do not fail when `essentia.upf.edu` is down. They copy the MusiCNN models from a project image and check the same SHA-256 checksums.
- All images of one nightly build get the same `main-<sha>` tag with a seven-character commit. Some older All-in-One and vibe provider tags have eight.
- Seeking works in TIDAL songs that play in Max / Hi-Res quality. The TIDAL sidecar ignored seek requests for these songs.
- A background job that failed right after a start runs again after the next restart. The failed job blocked its successors, so for example the chart of Trending Now stayed empty until the regular run hours later.
- Podcast covers show in the queue. Covers that soundspan had stored did not load there.
- Federated servers get the album covers that a peer has stored. The peer answered with a redirect, which soundspan does not follow between servers.
- Album covers load when soundspan finds them by album id or restores a missing file. The server answered with a redirect that dropped the sign-in token, so the picture stayed empty.
- With `CSP_ENFORCE=true`, Deezer previews of missing playlist songs play again. The covers of podcasts in the queue, related artists, YouTube links in Search and the picture preview of the metadata editor load through the server, so the policy no longer blocks them. The cover routes for albums and podcasts send pictures of other hosts themselves instead of a redirect to that host. See [Browser Content Security Policy](docs/CONFIGURATION_AND_SECURITY.md#browser-content-security-policy).

## [2.9.0] - 2026-12-23

### Added

- **Music on this device.** The web app saves owned albums and tracks and plays them without a connection. Open an album and choose Save to this device. The page On this device shows saved music, progress, the storage budget and free space. The player uses the saved copy when connected too. It needs HTTPS. Offline access lasts 30 days after the last connection to the server. See [Playing music without a connection](docs/USAGE_GUIDE.md#playing-music-without-a-connection).
- `/api/offline` serves local tracks to devices in parts with SHA-256 digests and compares saved files with the library.
- **Listening preferences.** New listeners can pick up to 20 artists and 20 genres from a card on Home, or skip it. Anyone can edit or reset the choices under `Settings -> Account`. The choices shape Favorites radio before the first play and Recommended For You until a listener has played three artists. Their influence fades to zero at 50 different played tracks. Disliked tracks stay out of these selections. Choices are private to each listener.
- **Personal station.** Select `Play my station` on Home or Radio for a mix of familiar and unplayed songs that refills before the queue ends. Tune variety and energy on the Radio page, and choose between your library and all sources. Disliked songs stay out. Songs you add, shuffle and pause keep working. Automatic Match Vibe waits while the station is on.
- **Statistics and Year in review in My History.** See your top recordings, artists and albums, listening days, discoveries, sources and explored library for the last 30, 90 or 365 days, all time, or a calendar year. Play a year's highlights with one click. The views are private and count plays, not minutes.
- `GET /api/plays/statistics` returns these numbers for a period and an IANA time zone.
- **Continue from another device.** Open a music queue that you played on another device in the last 24 hours. Soundspan shows the track, position and any entries it must skip before it replaces the queue. It never changes the other device. A saved queue holds up to 100 entries around the current song. Listen Together queues and queues with podcasts are not offered. Find it on the queue page, in the player’s Up Next panel and, while nothing is loaded, on Home.
- `POST /api/plays` accepts a `playId`, so a retry does not add a second play while the first is in the history. `POST /api/plays/{playId}/complete` marks a finished listen and forwards one scrobble. `playedAt` and `completed` need a `playId`. A `playId` request can carry the original `playedAt` time.
- `GET /api/library/tracks/{id}/stream` accepts `recordPlay=client` from clients that log their own plays.
- **Vibe Map.** Alchemy ingredients can be set to **More like** or **Less like**, so a blend can steer away from a sound. `Add to blend` in the Travel panel starts a blend without a keyboard. `POST /api/vibe/alchemy` accepts an optional `directions` array and lists every track without vibe data in `missingTrackIds`.

### Changed

- The Shuffle All tile and the Radio page state that it plays up to 100 random songs.
- The web player keeps its shuffle order after a reload.
- **Scrobbling from the web player.** Library and peer songs reach Last.fm and ListenBrainz. The player sends a now-playing update when a song starts and one scrobble after half the song or 4 minutes. Songs of 30 seconds or less do not scrobble. Skipped TIDAL and YouTube Music songs are not scrobbled.

### Fixed

- **Same song twice in a queue.** Moving to another entry of the playing song, or using Next while one song repeats, starts the song from the beginning. The player kept the old position before.
- Clearing play history while offline fails at once. It is never sent after a reconnect, so later plays are safe.
- My History no longer presents the size of its list as your total play count. Tracks removed from the library and tracks of an offline peer or a disconnected streaming service stay in the list, marked and without playback.
- Play history counts a song once, when it is heard. Preloaded songs, reconnects and seeks add no plays. Repeating a song adds one play per repetition.
- Statistics keep each song's title, artist and album after the track is deleted, a peer is removed or an unused streaming track is cleaned up.
- `HEAD` requests to the stream endpoint record no play.
- Songs played with the screen locked count and scrobble when they were heard long enough.
- `POST /api/vibe/alchemy` converts `limit` to a whole number: `"12"` counts as 12 and 7.9 as 7. A value that cannot be parsed as a number means the default of 20. A weight or track ID that cannot be converted answers 400 instead of 500. Tracks that cancel to nothing answer 422.
- **Vibe Map.** Adding a track that is already in an Alchemy blend, or one over the limit of 10, keeps the blend results on screen. The weight sliders and `Play blend` have larger touch targets.

### Security

- The vibe provider and the All-in-One image ship transformers 5.27.1, which fixes CVE-2026-145808. Soundspan never runs the affected `transformers serve` command. The Prisma command-line tool resolves mysql2 3.27.0, which fixes CVE-2026-139877. Soundspan does not use MySQL.

## [2.8.0] - 2026-12-21

### Added

- The Imports tab in Activity shows each admin’s background playlist imports on desktop and mobile.

### Changed

- **Automatic database upgrade for files over 2 GiB.** Back up first and plan for a longer first startup. All-in-One users can stop the container, update the image and start it again. Soundspan runs the migration automatically. Split deployments must stop all old instances and start one upgraded backend first. See the [upgrade guide](docs/UPGRADING.md#recording-size-migration) for disk space, downtime and federation requirements.
- Database constraints protect provider links. The periodic repair scan is retired. Remove the unused `TRACK_MAPPING_STALENESS_INTERVAL_MS` setting. Track reconciliation and provider retention still run.
- The combined server uses its documented 12-connection pool when the process role is unset. Compose forwards explicit pool size and timeout settings to each backend process. Numeric settings reject partial values and timer overflows. Database retries reject unsafe delays and attempt counts.
- Playlist previews reuse one matching index. Playlist matching and Soulseek downloads use bounded workers for batches of up to 100,000 entries. Each backend process runs up to 64 Soulseek batch searches at a time and queues the rest. Provider and upload limits still apply.
- Admin tests for Lidarr and Audiobookshelf check resolved addresses, bypass environment proxies and reject redirects. Use a Docker or LAN service name for a private address. Last.fm tests use HTTPS.

### Fixed

- Audiobook search finds indexed books in the libraries available to the configured [Audiobookshelf API key](docs/INTEGRATIONS.md#audiobookshelf).
- The standalone backend image includes the Prisma engine required for startup migrations without Internet access.
- YouTube Music in automatic mode retries with the TV client when the native client reports the known invalid-argument error while loading mixes.
- **Playback.** Pause and resume respect the latest action and saved position during buffering, seeks, retries and podcast progress lookups. Switching tracks cancels pending work. Audiobooks and podcasts retry temporary progress failures and preserve completion when advancing.
- **Player controls.** Volume and stream details support touch and keyboard controls. Stream details stay visible on narrow screens. Shortcuts respect focused controls. Mobile panels restore focus on close, browsers allow zoom and podcast results support keyboard navigation.
- **Queues and radio.** Shuffle preloads the correct track. Shuffle and generated playlists avoid consecutive tracks by the same artist when possible. Favorites and Discovery radio use each listener’s history. Radio skips unplayable tracks. Artist radio keeps the queue when it finds no other songs and reports success only after a queue change. Playlist radio preserves loudness measurements. Match Vibe keeps track and album loudness for upcoming songs.
- **Listen Together.** Match Vibe uses the selected song and asks before adding to a shared queue. Changing songs, listeners or groups discards stale matches. Leaving a group retires pending commands and reconnect playback.
- **Library and peers.** Scans detect size changes even when timestamps match. Playback replaces stale local transcodes and peer downloads. Concurrent peer syncs keep stable IDs. Library shuffle limits reads to the requested page. Recommendations skip catalog-only albums and respect the 20-track limit.
- **Podcasts.** Concurrent subscriptions share a feed. Refreshes save metadata and episodes together. Playback and progress require a matching subscription. Unsubscribing clears progress and download records. The cache publishes only complete files and retries interrupted downloads. Seeking past the size a feed reports works when the episode is longer. Overlapping refreshes of one feed both succeed.
- **Streaming.** TIDAL and YouTube Music stop sign-in when codes expire and respect slower polling requests. Changing accounts discards pending results and cached matches. Closing the player cancels stream setup and quality checks. Existing streams can finish. YouTube Music album matching searches at most three tracks at a time after a failed batch search. It stops early when the sidecar times out, refuses connections or keeps returning server errors. TIDAL requests skip the sidecar health check while the sidecar answers. A TIDAL sidecar that stops answering fails stream setup after 30 seconds, and library and Subsonic playback then try the next source.
- **Offline peers.** Web and Subsonic playback skip disabled providers. TIDAL requires a saved connection. YouTube Music can use its public client.
- **Discovery.** Explore respects provider preferences. Discover Weekly skips provider requests for local playlists. Album and artist pages preserve TIDAL matches when YouTube Music finishes first. Local and peer tracks keep their source.
- **Settings.** Failed preference and app-password loads offer a retry. The display name and preferences save together. Revoking a password hides its one-time value.
- **Activity.** Cancel queued downloads or dismiss running transfers, including a Soulseek album that a worker has started. Dismissed downloads still recover after a restart. A running YouTube Music library album can stop only when its transfer matches and no other job or approved request needs it. Recovery checks outstanding submissions before retrying and resumes a saved YouTube Music transfer after a queue failure. A TIDAL album whose submission stays unconfirmed for 15 minutes starts again and follows the current source settings. Soulseek cancels batch transfers on disconnect or shutdown.
- **Playlist imports.** Retrying an interrupted job avoids duplicate playlists. Superseded workers cannot overwrite newer results. Invalid M3U files return a client error.
- **Analysis.** Audio recovery handles abandoned work independently of Vibe embeddings. Enrichment respects pause and stop during refreshes and checks for outstanding embeddings before reporting completion. Worker startup preserves a stored pause or stop and recovers corrupt progress only while it owns the cycle. Reanalysis removes obsolete moods.
- **Requests and workers.** Browser deadlines cover sign-in refresh and response bodies. Fetch failures and timeouts end the request. Page data that times out is retried once, unless the query sets its own retry rule. Both proxies use the same preview timeout. Discover Weekly and Spotify imports retry standalone reads. Enrichment checks Redis state before retrying control updates.
- **Queue dashboard.** The admin Queue Dashboard opens from Settings. Its sign-in cookie reaches the dashboard and no other admin route.

### Security

- **Container images.** Release builds refresh Debian packages in all eight images to pick up security fixes for the account tools and Expat. Builds stop if a package index fails to download.
- **Dependencies.** The frontend uses Next.js 16.5.2 and Framer Motion 15.0.3. The streaming services use FastAPI 0.168.4 and Uvicorn 0.58.0. Python images that include urllib3 use 2.8.1 for redirect and response handling fixes.
- **Shared browsers.** Queues, selections and resume positions belong to the signed-in listener. Unsynced queues without an owner may disappear from the player. Volume stays device-wide. Signing out clears local credentials and account data even when the server is unreachable.
- **Account access.** Listener settings exclude provider credentials. Sign-in, token renewal and retries check the active account. Personal playlists, mixes and browse results stay with their owner. The YouTube Music sidecar rejects linked credential files.
- **Queue dashboard.** Changes made with the dashboard cookie must come from the dashboard's own origin. On plain HTTP behind a reverse proxy, the proxy must forward the browser's host and port, and `TRUST_PROXY_HOPS` must not be `0`; see [Configuration and Security](docs/CONFIGURATION_AND_SECURITY.md). CORS preflights no longer approve `Forwarded`, `X-Real-IP` or `X-Forwarded-*` request headers.
- **Device linking.** Checking a link code's status requires sign-in and reports only the signed-in listener's own codes.
- **Audiobooks.** An audiobook id in a request reaches only that item on the Audiobookshelf server. It cannot select another Audiobookshelf endpoint or add query parameters.
- **Share links.** Expiry dates must be in the future. The share dialog stops offering expired links for copying. Shared covers disable HTTP caching.
- **Diagnostics.** Browser, proxy, database, provider and worker logs omit credentials and sensitive request details. Error logs keep the cause: the error type, code, HTTP status and a reason with quoted values, URLs, tokens and email addresses masked. Sign-in and search failures in the streaming sidecars log the error type and status only. Activity and queue failures use sanitized messages. Development query logging reports durations through the shared log level and includes the SQL text of slow queries, never its parameter values.
- Updated `semver` to 6.3.2 and 7.8.6 to address excessive work when parsing version ranges ([GHSA-rfgr-cjwv-66j6](https://github.com/advisories/GHSA-rfgr-cjwv-66j6)).

## [2.7.5] - 2026-12-13

### Added

### Changed

- The frontend uses the runtime dependencies from 2.7.3, including Next.js 16.4.6, Framer Motion 14.14.0 and React Query 5.108.4.

### Fixed

- The player overlay stays on screen as it opens and closes. Playback buttons stay above the tabs on short screens. In landscape on phones and tablets, the artwork and track details sit beside the controls.
- Desktop playback controls stay centered as audio quality information loads. The player reserves space for Match Vibe while it checks availability.
- The all-in-one image starts with a generated PostgreSQL password and reuses it on restart when no password is supplied.
- Fresh installs report YouTube Music as disabled until settings exist. Opening the player during setup no longer returns a server error from the status check.

## [2.7.4] - 2026-12-13

**Withdrawn.** Users reported flickering and missing player controls. Skip this version.

### Added

### Changed

- Library scans and audio hash backfills use `music-metadata` 13.2.0. Scans retain track and disc numbers, album artist credits, MusicBrainz identifiers, and ISRCs.
- The streaming sidecars use FastAPI 0.168.0. TIDAL uses `tidalapi` 0.9.0 with request backoff. YouTube Music uses Deno 2.9.9 and requires `yt-dlp` 2026.12.6 or later.
- The frontend uses Next.js 16.5.1 and Framer Motion 15.0.2. The backend uses Axios 1.22.0 and Helmet 9.0.0.

### Fixed

- Library scans and backfills preserve audio hashes on FFmpeg versions that emit the extended `streamhash` report. This restores exact matching for moved and retagged tracks.
- Library scans and backfills skip hashing streams with no audio packets to prevent false matches between unrelated tracks.

## [2.7.3] - 2026-12-11

### Added

### Changed

- The Python images move to `opentelemetry-api` 1.45.2, which fixes CVE-2026-126360. The TIDAL and YouTube Music sidecars also move to FastAPI 0.165.0, pydantic 2.14.4, and a refreshed Python 3.15 base image, and the frontend moves to Next.js 16.4.6. These are maintenance updates with no behavior change.
- Dependency security sweep: the backend and frontend move to `ws` 8.23.2, `cross-spawn` 7.1.2, `minimatch` 11.0.12, and `dompurify` 3.5.1, the backend to `engine.io` 6.6.13, `glob` 14.0.9, and `effect` 3.22.6 (under Prisma's config loader), and the Python images to `filelock` 4.5.0, which together clear the open npm and pip-audit advisories. The TIDAL and YouTube Music sidecars move to httpx 0.29.0, uvicorn 0.56.0, and yt-dlp 2026.11.23 or newer, and the frontend moves to framer-motion 14.14.0. These are maintenance updates with no intended behavior change.

### Fixed

### Security

- A signed-in user can no longer stall the backend by sending a very long artist, title, or album name to the YouTube Music or TIDAL track-match endpoints. The text clean-up before a match search took time that grew with the square of the input length, so a 200,000-character name blocked the server for about 15 seconds. Match text is now cut to 1,024 characters before clean-up.

## [2.7.2] - 2026-11-07

### Added

- YouTube Music has an opt-in playback fallback for songs that the regular clients cannot play. Set `YTMUSIC_JS_CLIENT_FALLBACK=true` on the YouTube Music sidecar, and a failed song lookup or playback download is retried once with yt-dlp's full client set, which includes the clients that need YouTube's JavaScript player. Each retry starts a Deno process of about 300 MB, and the sidecar runs one retry at a time. The setting is off by default; turn it on only when the sidecar has at least 512 MB of memory. The sidecar logs at startup whether the fallback is on, and logs each retry.

### Changed

- The frontend moves to Next.js 16.4.5, and the TIDAL and YouTube Music sidecars move to pydantic 2.14.3 and anyio 4.16.0 (#1002, #1008). These are maintenance updates with no behavior change.

### Fixed

- YouTube Music songs and playlists play again when the YouTube Music sidecar runs with a tight memory limit. The yt-dlp release in 2.7.0 added a YouTube client (`tv_samsung`) to its defaults that needs YouTube's JavaScript player, so every song lookup started a JavaScript solver of about 300 MB inside the sidecar. With a 256 MiB limit, the sidecar ran out of memory and restarted each time a song started, and playback failed. Song lookups and playback downloads now leave that client out and use the same clients as 2.6.1, which return the same audio without the solver; one lookup peaks near 60 MB again. The sidecar also stops asking yt-dlp for `android_music`, a client yt-dlp no longer has and had been silently skipping.

## [2.7.1] - 2026-11-06

### Added

### Changed

### Fixed

### Security

- The audio analyzer and all-in-one images no longer install the Python TensorFlow package, which removes keras 2.15 and protobuf 4.25 and every keras and protobuf advisory that had been accepted against them (#717). The analyzer never loaded that package: Essentia runs the MusiCNN models through its own bundled TensorFlow runtime, which does not change, so analysis results stay the same and nothing is re-analyzed. The all-in-one image's protobuf, still used by the vibe provider's ONNX runtime, moves to 7.36.2, and the analyzer image also drops the base image's unused setuptools and wheel. The analyzer image shrinks from about 3.0 GB to 1.4 GB and the all-in-one image from about 6.2 GB to 4.6 GB.

## [2.7.0] - 2026-11-06

### Added

- Admins can back up the whole server from `Admin → Backup` and restore it on a fresh install from the first-run screen's `Restore from a backup`. The backup holds everything in the database (accounts, settings, service connections, playlists, listening history, library metadata, and audio analysis with vibe embeddings), so nothing needs a rescan or re-analysis; music files, caches, Redis, and deployment config are not included. A passphrase protects the stored credentials in the file and an integrity check covers the rest, and the restore re-protects the credentials with the new server's encryption key, so the new deployment can use a new `SETTINGS_ENCRYPTION_KEY`; API keys, linked devices, and incoming federation peers need issuing again when the API-key pepper changes. A restore works into the same or a newer version, applying newer database changes the way an upgrade does; it runs only while no account exists, never runs SQL from the uploaded file, returns the server to a fresh install when a step fails before your data is loaded, and never removes data it has loaded (a later failure asks for a restart instead); an interrupted restore or a failed cleanup is reported with steps to restore again or reset the database. While it runs, the API and the Subsonic API answer 503, and once it finishes they ask for a restart before serving requests again. The new endpoints are the admin-only `POST /api/backup/session` and its cookie-authorized `GET /api/backup/download`, and the anonymous `/api/restore` status, chunked upload, and start endpoints. `docs/BACKUP_AND_RESTORE.md` lists what a backup restores and what you lose since the last one (#533).
- Backup and restore keep their memory use bounded. A backup reads each row larger than 64 KiB on its own, writes the file in records of at most 16 MiB, and stops, naming the table in the server log, if one row needs more than 16 MiB in the file. A restore reads at most one record ahead of the database, refuses a record larger than 16 MiB, and refuses a file that unpacks to more than 100 times its own size (any file may unpack to 1 GiB) (#533).
- Requesters can follow a music request to the library: `My Requests` (avatar menu and phone side menu) shows `Approved — queued`, `Approved — downloading`, and `In your library` with an `Open album` link, the album page's button moves from `Requested` to `Approved` to `Downloading`, and the "in your library" notification opens the album. Request rows from `GET /api/requests` and `/mine` carry the linked download's `downloadStatus` (#725).
- Admins can retry or decline a failed request from the Requests page: `Retry` starts a new download and sends the requester the approval notice again, and every admin is notified when an approved request fails (#725).
- Declining an album request starts a re-request cooldown: nobody can request that album again for `REQUESTS_DENIED_COOLDOWN_DAYS` days (default 30, `0` turns it off). A request inside the cooldown gets `409` with `code: recently_denied` and `retryAfter`, and the app tells the user the date they can ask again (#725).
- Admin bulk actions on the Requests page: `Approve all from <user>` approves a user's pending requests 25 at a time (`POST /api/requests/bulk/approve`), and `Decline stale` declines pending requests older than 7, 14, 30, or 90 days, 200 at a time, without starting a cooldown (`POST /api/requests/bulk/deny-stale`); the frontend proxy waits up to 90 seconds for both bulk calls instead of the usual 20, and when a batch outlasts the app's 85-second wait, the error message says the server is still working on it. Single and stale declines take an optional reason that the requester sees (#725).
- The admin `Requests` entry in the avatar menu and the phone side menu, and the avatar itself, show how many requests are pending, from the new admin-only `GET /api/requests/counts`; the `Requests` and `My Requests` entries are hidden while music requests are turned off, and `GET /api/requests/availability` reports the server's `deniedCooldownDays` (#725).
- Admins can add a liked TIDAL song to the library when its album has no MusicBrainz match: the song's menu in the Library and Search offers `Add song to library`, which downloads that one song with the TIDAL download settings and scans the library when it finishes. The option needs TIDAL set up as a download source. The new admin-only `POST /api/downloads/tidal-track` queues the download; songs download one at a time and up to 25 can wait (#926).
- Albums of liked TIDAL and YouTube Music songs that had no MusicBrainz match get matched in the background. A worker job checks up to 25 of them an hour and records a match only when MusicBrainz has exactly one album, EP, or single with the same title by the same artist: the same MusicBrainz artist when the artist has one, otherwise the exact artist name. An album beats an EP, which beats a single, and a single counts only when one of the liked songs has the album's title. Edition labels such as `Deluxe Edition` or `2011 Remaster` are ignored, but `Live`, `Remix`, or a bare year never are. Songs on a matched album offer `Add album to library` and `Request album`, while the album keeps its streaming identity. Various Artists albums are skipped, albums without a match are checked again after a week and matched ones after a month, and a MusicBrainz outage leaves albums for the next run. Library and Search song rows carry the match as `album.matchedRgMbid` (#926).
- The page of a streaming album with a background MusicBrainz match offers `Download` (admins) or `Request` for the matched album, and `GET /api/library/albums/:id` returns its `matchedRgMbid`. Once a library album with visible local tracks holds the matched release group, soundspan stops offering it: the album detail response and Library and Search song rows report `matchedInLibrary: true`, a leftover liked song such as a streaming-only bonus track no longer offers `Add album to library` or `Request album` (admins get `Add song to library`, which for a TIDAL song needs TIDAL set up as a download source), and the streaming album leaves the Library `Albums` list and no longer counts toward its artist's album total. An artist page also hides a MusicBrainz discography album that one of its albums already stands for by release group, even when the titles differ (#926).
- Search lists your liked TIDAL and YouTube Music songs that are not in your library in their own `From your streaming services` group, below your library songs and badged by provider, with the same add-to-library menu as the Library; Last.fm matches that duplicate one of them are hidden. `GET /api/search` returns the group as `remoteTracks`, computed per user and never cached, for signed-in `source=all` searches without a genre filter, of type `all` or the first page of type `tracks` (#699).
- The Library list endpoints (`GET /api/library/artists`, `/albums`, `/tracks`) accept `origin=remote` for the signed-in user's liked TIDAL / YouTube Music songs that are not in the library, and `origin=all` now includes them, sorted and paged together with library tracks. Remote rows carry `source`, `streamSource`, provider ids, and `album.rgMbid`; artists and albums gain `remoteSources`, and artist detail lists the user's remote albums. Only connected providers count (TIDAL needs the user's sign-in; YouTube Music only needs to be enabled), a song already linked to a library track is never listed twice, and each provider is capped at the 5,000 most recently liked songs that are not in the library, reported by the new `soundspan_library_remote_rows_capped_total` metric (#699).
- Songs you like on TIDAL or YouTube Music appear in your Library. `All` mixes them in with a TIDAL or YouTube badge, a new `Remote` source button shows only the liked songs you don't have yet, and `Local` still shows only the files on this server. Each user sees only their own likes, a signed-out or disabled service's songs stay hidden until it is back, and streaming-only artists show their streaming album or song counts instead of zero. A streaming song's menu offers `Add album to library` (admins), `Request album` (when requests are on), or `Add song to library` (admins, YouTube Music songs whose album has no MusicBrainz match) instead of `Delete`; once the files arrive and a library scan matches them, the badge goes away. Artist pages list albums with your liked streaming songs alongside your own, and a MusicBrainz album with the same title stays in the artist's available albums, so it can still be downloaded or requested, unless it is the album's own MusicBrainz match (#699).
- The Admin page has an `Open queue dashboard` button that opens Bull Board in a new tab. Because that dashboard is a plain web page that cannot carry the app's login token, the button first grants the browser a 15-minute cookie that works only for the dashboard, and `End dashboard access` revokes it early; typing the dashboard address directly still requires an API key (#897).
- On large libraries the Vibe Map's sample is now stable: the same songs stay on the map from one build to the next instead of a fresh random draw each time, and a song outside the sample is still placed when it plays, next to its closest sampled songs with a dashed beacon, so `Find on map` works for the whole library (#896).
- The Vibe Map now shows when it was last built and how many songs it covers, flags when it is showing a random sample of a very large library, and gives admins a Rebuild button that drops the cached map and builds a fresh one on the spot; a rebuild keeps the current map on screen until the new one is ready, and a failed build now says so instead of spinning for ten minutes (#887).
- While a newer audio analysis is still filling its embedding space, the Vibe Map's status chip shows a `Re-analyzing` badge with the percentage done and explains that the map switches over automatically at the cutover threshold, so a map that seems stuck at the old song count is no longer a mystery (#887).
- The Vibe Map now refreshes itself: when at least 50 songs and a tenth of the map's songs have been analyzed (or removed) since the last build, the server starts a fresh build in the background while the current map stays on screen, checked at most once every five minutes per library; a sampled map also says how many songs it was sampled from, and the new `soundspan_vibe_map_refresh_checks_total` metric reports those checks (#887).
- New Prometheus metrics for vibe map builds (`soundspan_vibe_map_builds_total`, `soundspan_vibe_map_build_seconds`, `soundspan_vibe_map_sampled`) and admin rebuild requests (`soundspan_vibe_map_rebuild_requests_total`), plus an admin-only `POST /api/vibe/map/rebuild` endpoint (#887).
- Helm deployments can set the per-user music-request daily cap through `config.requestsPerUserPerDay`.

### Changed

- soundspan's cookies (the OIDC flow cookie, the queue-dashboard cookie, and the backup-download cookie) follow the scheme the browser used when `SECURE_COOKIES` is unset: `Secure` for an HTTPS request, as the proxy reports it in `X-Forwarded-Proto`, and plain for a plain-HTTP request. Before, unset meant `Secure` whenever `NODE_ENV=production`, so on a plain-`http://` install backup downloads and the queue dashboard failed unless `SECURE_COOKIES=false` was set. An explicit `SECURE_COOKIES=true` or `false` still overrides it; set `true` if your HTTPS proxy does not send `X-Forwarded-Proto`.
- **BREAKING (request API clients):** `GET /api/requests` and `GET /api/requests/mine` return one page as `{ requests, total, offset, limit }` instead of a plain list, and take `status`, `limit` (1–100, default 50), and `offset`; the Requests page shows 25 requests per page with the status filter applied on the server (#725).
- A failed music request's notification says whether the download failed or was stopped before it finished, and that an admin can retry or decline it, instead of only "The download failed." (#725).
- The Library's source buttons (`All` / `Local` / `Peers` / `Remote`) use the shared segmented control and appear whenever peer libraries or a streaming service are available, not only when federation is on (#699).
- The Vibe Map keeps its last loaded map for a few minutes when you leave the page and come back, instead of fetching it again every time, and a background refresh of the map never replaces the dots on screen with a spinner.
- The Library, Audiobooks, and Podcasts pages now share one visual language for their header controls: filter pills, sort/genre/pagination dropdowns, and item counts use the same shared components and styling, and the Podcasts controls moved out of the "My Podcasts" heading into a left-aligned control row matching the sibling pages (#868).
- The consistency sweep now covers the rest of the app: the Playlists source toggle, Requests status filter, Explore provider tabs, Vibe view toggle, and playlist-import source toggle share one segmented-pill component; search result filters use the standard filter pills; section headings across Podcasts, Audiobooks, Search, and Radio share one heading component; and the Releases, Vibe, and podcast genre pages adopt the standard page header (#868).
- Subsection headings on detail and utility pages (artist, album, audiobook, podcast, queue, history, device, releases, discover settings) now share the same heading component as page sections, at a smaller scale, and the artist Discography sort dropdown uses the standard select styling (#868).
- The scheduled Audiobookshelf sync now also removes books that were deleted in Audiobookshelf — including cached covers and listening progress — instead of leaving that cleanup to the manual admin sync button; removals keep every safety guard from the manual path, only run against complete, verified library listings, and wait until a book has been absent from two consecutive verified listings taken several minutes apart (#864).
- Soulseek runs on slsk-client 2. When the Soulseek server ends soundspan's session, for example because another client logged in with the same account, soundspan logs in again on its next search or download. A Soulseek download that runs past its time limit is cancelled instead of continuing in the background, and the `Test Connection` check in the Soulseek settings closes the session it opens. `npm --prefix backend run test:smoke:soulseek` checks login, search, and a small download against the live Soulseek network with your own account (#943).
- The TIDAL and YouTube Music sidecar images run Python 3.15 (`python:3.15-slim`) instead of Python 3.14. Their hash-pinned dependency locks are compiled for Python 3.15 and install the same package versions as before.

### Fixed

- Search's albums no longer list other users' streaming albums. Every streaming-only album on the server, made when someone liked a TIDAL or YouTube Music song on it, showed up in everyone's search, revealed that person's likes, and returned "not found" when another user opened it. Search's shared, cached results now leave streaming albums out, and each user gets their own streaming albums in a separate **Albums from your streaming services** group, by the same rules as the Library: a connected provider, and not an album already in the library. `GET /api/search` returns them as `remoteAlbums` (rows carry `source: "remote"` and `remoteSources`), computed per user and never cached, for signed-in `source=all` searches without a genre filter: up to 6 for `type=all`, or the first page of `type=albums` (#953).
- The download reconciliation cycle no longer fails on a large Lidarr library. It downloaded Lidarr's whole album list every run, and once that list passed the 64 MB response limit, every run failed. The local-library match and the stale-download cleanup in the same cycle stopped with it. The cycle now asks Lidarr only about downloads in progress: one lookup per album by its MusicBrainz ID, and, when that misses, the artist's albums (at most 10 artists of up to 1,000 albums each per run). With no download in progress it makes no Lidarr requests, and a Lidarr failure no longer stops the local-library match.
- TIDAL album downloads work again. TIDAL search results name an album's artists only in a list, so the TIDAL sidecar reported every album's artist as `Unknown`, and the album matcher, which requires the artist to match, rejected every album and failed the download with `Album not found on TIDAL`. The sidecar's `/search` and `/user/search` now report the album's main artists, joined with ` & ` for a collaboration, and the album download result and the `ALBUMARTIST` tag prefer the album's main artist.
- TIDAL and YouTube Music album downloads find albums whose titles are symbols. A title made only of punctuation, such as `( )` or `?`, matches the same title instead of being rejected as empty; a band name such as `!!!` matches the same way. Look-alike characters count as their keyboard twin, so `×` (multiplication sign) finds `x (Deluxe Edition)` and `−` (minus sign) finds `- (Deluxe)`; an exact title still wins over an edition or a look-alike, and the artist must still match. When the first search misses, the search tries the title with look-alikes replaced, then for a symbol-only title the symbols spelled out (`minus`, `plus`, `equals`, `divide`) and the artist alone, at most four searches per album.
- A music request whose download was cancelled no longer stays `Approved` forever: it fails with a notice, and a request whose download failed while the album already reached the library is marked fulfilled instead of failed (#725).
- A download started by approving a music request no longer falls back to a different album by the same artist when every release of the requested album fails; the request fails and an admin can retry or decline it (#725).
- The page of an artist in your library no longer drops its MusicBrainz albums a day after it was first opened. With metadata-catalog persistence on (the default), once the day-long discography cache expired, the page listed only the albums in your library until the saved catalog was a week old, and cached that short list for another day. The page builds the discography from the artist's saved catalog albums, and asks MusicBrainz when the saved catalog cannot be read. A page that cached the short list shows its MusicBrainz albums again within a day.
- The all-in-one container starts against an existing database that has soundspan's tables but no Prisma migration history (no `_prisma_migrations` table). Startup recorded the wrong name for the first migration, ignored the error, and then failed while re-creating tables that already existed; it now records `20251130000000_init` as applied and runs only the later migrations. If recording it fails, startup stops with a `FATAL` message before it changes the database.
- An artist's discography lists the same albums from the saved metadata catalog as from MusicBrainz. With metadata-catalog persistence on (the default), the saved discography left out albums shared with another artist and albums that soundspan already held in another form, such as a library album whose files were all removed or another user's streaming album. The library artist page could also list demo, interview, audio drama, audiobook, and spoken-word releases from a discography saved by the artist discovery page, and the discovery page could leave them out. The saved discography now keeps each artist's MusicBrainz list with its release types and full release dates, and each sync replaces the list. A failed MusicBrainz lookup no longer saves an empty discography for a week: an empty answer is not saved, and the library artist page asks again after two minutes instead of a day. A migration clears every artist's catalog sync time, so each artist's saved discography is rebuilt the next time the artist is opened.
- An album page opened from a MusicBrainz release, rather than its release group, shows the `Download` button as pending while that album downloads; the check used the release id, but downloads are tracked by release group (#926).
- TIDAL album and song downloads that the TIDAL sidecar rejects as unauthorized refresh the TIDAL sign-in and retry once, then fail, instead of retrying without limit.
- Podcasts that publish their episodes only as video (MP4, M4V, or WebM) now list and play those episodes as audio instead of showing none; when an episode has both an audio and a video file, the audio one is used. A one-time migration clears every podcast's cached feed headers so existing subscriptions pick up the missing episodes on their next refresh (#910).
- The Now Playing screen on phones and tablets has a visible `Minimize player` button again (the arrow in the top-left corner), and swiping down on its header no longer triggers the browser's pull-to-refresh, which used to reload the page and stop playback (#909).
- The API Keys settings page now says that a key is sent in an `X-API-Key` header and shows a copy-ready example; sending it as a Bearer token returned an unexplained 401 (#897).
- Native dropdown menus (sort, genre, and pagination on the Audiobooks and Podcasts pages, and other built-in selects) no longer render white text on a white popup; the app now declares its dark color scheme to the browser so native controls match the theme.
- Audiobook listening progress and playback state are now tied to their audiobook at the database level: removing a book — scheduled prune, manual sync, or federation cleanup — atomically deletes its progress rows and nulls the active-audiobook reference in playback state, closing a race where progress saved mid-removal could linger as a phantom entry in Continue Listening; the upgrade migration also removes any orphaned progress rows left behind by earlier removals (#866).

### Security

- The backend, frontend, and all-in-one images now run Node.js 24.22.2, which fixes the Brotli decoder flaw known as Node2Shell (CVE-2026-111497). The flaw let a crafted Brotli-compressed request body or `fetch()` response corrupt server memory. Rebuilt images also get Debian's fixed system Brotli library through their existing `apt-get upgrade` step. The YouTube Music sidecar's Python `brotli` package moves to 1.2.1 for the same flaw. Next.js moves to 16.4.3, fixing two unauthenticated remote code execution flaws (in image optimization and in `use cache` functions) and a Server Actions denial of service. Backend `body-parser`, `multer`, `follow-redirects`, and `fast-uri` move to fixed releases for request-body and upload denial-of-service and credential-leak flaws. The sidecar Python locks pick up fixed `filelock`, `msgpack`, `pyasn1`, `setuptools`, and `oauthlib` releases.
- Artist-name matching (artist pages, recommendations, imports, and Various Artists detection), library folder-name parsing, and Soulseek search ranking now normalize names in linear time. Before, a name holding a long run of spaces made the server spend time that grew with the square of the run's length (#991).
- Every `glob` in the backend now resolves to 14.0.4, and every `minimatch` from 7.x through 11.0.0 in the backend and frontend resolves to 11.0.5, through npm overrides. This fixes a filesystem-walk cancellation bypass and a pattern-expansion denial of service. Their parent packages (`swagger-jsdoc`, `archiver`, Jest, and ESLint) do not yet allow the fixed releases.

## [2.6.1] - 2026-08-26

### Added

- Helm deployments can configure the music-requests feature flag through `config.features.requests`.

### Changed

- CI now verifies that environment variables used by the backend and Python services stay documented and available through a deployment surface.

### Fixed

- Docker Compose and all-in-one deployments can now set every documented optional tuning and integration variable; previously, about 40 documented variables were not forwarded into the containers.
- Connecting Last.fm before approving access no longer shows a generic internal error, and credential or availability problems report clearly.

## [2.6.0] - 2026-08-26

### Added

- Helm deployments can now optionally set library scan concurrency and catalog persistence retention through chart values.
- Audio analysis now stores Chromaprint fingerprints for local tracks and optionally resolves high-confidence MusicBrainz identities through AcoustID when `ACOUSTID_API_KEY` is configured (#763).
- Soulseek album downloads now require one folder to cover at least 90% of requested tracks with at least 0.85 content coherence, then use bounded peer signals only to rank eligible folders before falling back to per-track assembly (#762).
- Per-user Last.fm and ListenBrainz connections can now forward music scrobbles and now-playing updates through documented backend endpoints (#761).
- Artists and albums you browse are now remembered locally, so repeat visits load instantly and survive MusicBrainz outages; a retention sweep clears entries untouched for 180 days (`CATALOG_RETENTION_DAYS`), and `CATALOG_PERSISTENCE=off` disables the feature (#760).
- Search now shows one Songs section: songs you own and songs you don't sit together (external matches carry provider badges and skip anything already in your library) instead of being split across distant "Songs in Your Library" and "Songs to Discover" sections (#756).

- Songs now have shareable links: "Copy link to song" in a track's menu copies a link that opens the album with that song highlighted and starts playing it (browsers may require a tap first on brand-new devices) (#756).
- Songs in search results now have the full row menu and like button, and external "Songs to Discover" play right from the results when a streaming provider match exists (with TIDAL/YouTube badges) instead of only linking to the artist page (#756).

- Popular tracks on the artist page now show the album name as a clickable link, including for tracks that are not in your library (#757).
- Search API supports offset pagination for type-scoped searches.

### Changed

- Download retries, stale-job cleanup, Lidarr queue reconciliation, and notification delivery now use focused internal modules without changing the manager's public behavior (#790).
- Lidarr album acquisition, discovery tags, and reconciliation now use focused internal modules without changing the service API or download behavior (#790).
- The full-screen player's swipe gestures (track skip, swipe-down to close, drawer handle) now run through one tested gesture module, in preparation for further player decomposition.
- The full-screen player's Up Next list now renders only the rows in view, so very large queues open and scroll smoothly, and the Queue, Lyrics, and Related panels fetch their data independently so an open player does less background work.
- Listen Together's connection handling and "ready to play" reporting now run through small tested modules, making group playback behavior easier to verify without changing how sessions work.
- Subsonic search and artist views now share the main library's data layer.
- Internal route handling now shares validation, pagination, and ownership middleware, and enrichment and YouTube Music administrator errors use the documented response format.
- App screens now share one catalog of data-cache keys, so library, playlist, download, and notification views refresh reliably after changes instead of occasionally showing stale lists.
- The TIDAL streamer now uses focused internal modules, and all Python sidecars use one shared-package import prefix without changing their HTTP APIs.
- Worker claims and transient Prisma retries now use shared internal primitives, and worker modules can be imported without registering processors or schedules.
- Internal TIDAL and YouTube provider plumbing now uses shared types and routing adapters, and Deezer API calls now use the shared rate limiter.
- The enrichment worker now idles cheaply when the library is fully enriched.
- Subsonic apps load artist lists much faster on large libraries, and genre shuffle pages now load consistently fast.
- TIDAL and YouTube Music downloads now use identical filename and collision handling, and loudness backfills now measure tracks with multiple workers.
- Federation catalog syncs now batch database writes and refresh only affected artist counts instead of recounting every artist.
- CI now blocks on typechecks, backend tests, and coverage while a split enforcement gate provides faster merge feedback.
- Python sidecar image builds now import their runtime entrypoints from the built container before publishing tags to GHCR (#845).
- Backend Jest tests now use transpile-only TypeScript transforms, six workers, and smaller runtime suites for faster test runs.
- Database indexes now match frequent embedding, library, radio, playlist, and notification queries, while unused single-column audio-feature indexes no longer add write overhead.
- Moved backend Listen Together and federation metrics contracts into cycle-free type modules.
- Moved the shared route error-response helper into utilities and expanded the route module index with an enforced CI coverage check.
- Album covers now resolve through one provider ladder with unified caching, replacing six surface-specific implementations.
- Artist images now resolve through one provider ladder with unified caching, instead of five surface-specific implementations.
- Search now matches songs by artist and album name, tolerates typos, and ranks fallback results by similarity instead of alphabetically.
- Download job metadata updates now flow through guarded helpers instead of ad-hoc merges scattered across the backend.
- TIDAL and YouTube Music library downloads now run through one shared processor with per-source steps, so fixes apply to both sources at once.
- Consolidated repeated backend error handling, download-job state transitions, availability probes, queue event wiring, and value parsing behind shared internal helpers.
- The Python sidecars now share one hardened implementation of their path-safety and runtime helpers instead of maintaining copies.
- The TIDAL playlist and mix explore pages now share one implementation, settings connection tests share one status hook, and dates and durations render through shared formatters. Album pages now show total length compactly (for example "2h 30m").
- Album downloads now use queued, serialized processing, one album at a time across the deployment, with renewable claims, restart recovery, and queue-owned lifecycle reconciliation.
- Lidarr-routed album downloads no longer wait behind in-flight TIDAL/YouTube downloads; the one-at-a-time throttle now applies only to the streaming providers.
- The DCLAP vibe provider now answers malformed requests with the same 422 response the other sidecars use (previously 400).
- Library scans now process several files at once within a configurable bound, making large-library scans significantly faster.

### Deprecated

- `DISCOVERY_MODE=legacy` remains accepted but now serves the modern discovery implementation and logs one deprecation warning at process startup (#795).

### Removed

- The legacy discovery implementation was removed behind an accept-and-redirect shim; `DISCOVERY_MODE=legacy` now serves the modern discovery pages (#795).
- Removed the unused frontend charting dependency (recharts).

### Security

- The metrics endpoint now rate-limits failed access attempts, and internal Subsonic auth-type reporting no longer re-reads credential query parameters.
- The DCLAP vibe provider now refuses requests when its internal secret is missing or left at the default, instead of silently allowing them.

### Fixed

- Docker Compose and all-in-one deployments now pass Last.fm scrobbling and catalog-persistence settings through to the app instead of silently ignoring them.
- Scrobble forwarding now preserves OpenSubsonic millisecond timestamps, disables provider connections after invalid authentication, rate-limits credential validation and Last.fm authorization on the distributed auth tier, rejects stale Last.fm authorization completions, and mounts both Last.fm secret values from a configured Helm existing Secret (#761).
- TIDAL and YouTube Music sidecar containers no longer crash at startup after the `app.py` decomposition when the repository-root path probe runs outside the repository directory layout.
- Album downloads that deliver only part of the requested album now fail with a "Partial download: N/M tracks" status instead of reporting success, and library reconciliation no longer marks a multi-track request complete off a single-track album (#826).
- TIDAL downloads now tag ALBUMARTIST with the album artist instead of the per-track artist, preventing multi-artist album tracks from splitting into phantom single-track albums.
- Artist "Download all missing albums" now skips promotion-, bootleg-, or pseudo-release-only groups, remix/live/demo/compilation groups, and releases where the artist is only a featured credit; MusicBrainz enumeration failures now fail the expansion instead of reporting no missing albums (#824).
- TIDAL and YouTube Music album matching no longer downloads an unrelated release when the requested album is missing; the job now fails over to the configured provider or fails honestly instead (#825).
- Library scans no longer create duplicate albums when album tags differ only by case, diacritics, punctuation, or `&`/`and`; existing scanner-created duplicates in the same directory merge automatically during scan maintenance (#828).
- Lidarr queue removal now uses one explicit replacement policy, preserves duplicate-add recovery and operation-specific timeouts, and bounds cleanup retries so manual release selection suppresses auto-search while download retries remain responsive (#789).
- Album downloads that select Soulseek, including TIDAL or YouTube Music runtime fallbacks and the default setting, now download through Soulseek instead of silently using Lidarr (#788).
- Playing music no longer re-renders large parts of the app once per second: pages and controls now subscribe only to the playback details they actually show, and dragging the volume slider updates just the volume controls instead of rippling through every open page (#785).
- Queued album downloads waiting on the deployment-wide claim now return to Bull with a delay instead of occupying an active worker slot for up to four hours.
- Pressing get-all-missing-albums now queues the artist's albums immediately even while other downloads are running (#808).
- Radio stations now start quickly on large libraries, and genre and decade stations load instantly without recounting the full library on every request (#776). Preferences now reorder the selected station without promoting liked tracks into it or displacing disliked tracks near the cutoff.
- Provider matching now treats accents, punctuation, conjunctions, and album edition suffixes consistently, reducing wrong or missed album and track matches (#791).
- Post-scan download reconciliation no longer risks heavy database load when many downloads are queued.
- Long track lists (Liked Songs, queue, large playlists) now render only the rows on screen instead of every row at once, so pages with thousands of tracks scroll smoothly and no longer stutter once per second during playback (#784).
- Download reconciliation, album recovery, and Lidarr cleanup now use a dedicated fast Bull queue, while long-running maintenance jobs use a separate monitored queue. Reconciliation breaker state is shared through TTL-managed Redis with a process-local outage fallback, so worker replicas coordinate open and half-open states without leaving probes stuck forever (#780).
- Slow or unresponsive Lidarr album-catalog requests now abort within a bounded reconciliation tick instead of piling up overlapping requests and memory use (#779).
- Album genres, label, and release year now populate during normal background enrichment instead of only via the admin per-album tool, and admin re-enrichment now applies the same rules as the background worker.
- Search results now reflect library changes immediately after a scan or deletion; artist-page popular tracks and discography now recognize remasters and editions you own (#758).
- Artist-page popular tracks now show artist identity and use correct Last.fm durations for unowned tracks (#757).
- Tracks you do not own on the artist page keep their row menu, so Go to artist and Go to album stay available (#757).
- Artist-wide downloads now expand through the background album-download pipeline and no longer require Lidarr, allowing TIDAL- and YouTube-only deployments to queue the full discography.
- Artist-wide download jobs now expose durable enumeration progress through the artist MBID instead of leaving the Download All button waiting on per-album rows.
- Album and artist jobs rejected during Redis queue admission now remain pending for automatic recovery instead of becoming stranded failures.
- Retrying a download no longer cuts off album titles that contain a dash.
- Finishing a batch of album downloads now triggers one combined library scan instead of one scan per album, which could crash the background worker.
- Library scans now skip embedded covers during routine metadata parsing and extract new-album covers one at a time to reduce memory spikes.
- Two different TIDAL tracks whose names collapse to the same filename no longer overwrite each other; the second download is saved under a disambiguated name, while legacy files without embedded TIDAL identity still refresh in place at their planned path.
- Album downloads from YouTube Music no longer silently skip a track when two song names collide into the same filename — the second track is saved under a disambiguated name.
- Retrying a failed album download now uses the configured download source instead of always routing to Lidarr.
- TIDAL downloads now convert tracks detected as lossless to real FLAC files. Tracks detected as AAC-only are saved as `.m4a` instead of mislabeled `.flac`; when codec detection is unavailable, the original file is kept as-is.
- Max-quality (Hi-Res) TIDAL downloads are no longer saved as broken files missing their opening data.

## [2.5.0] - 2026-08-23

### Added

- Non-admin users now see per-album Request badges on artist pages (mirroring the admin download badge), with a Requested state for albums they've already asked for. (#663)
- Music requests: non-admin users get a Request button on albums and Release Radar entries they can't download. Admins review the queue on a new Requests page (avatar menu), approve to start the download through the normal path, or decline; requesters get notifications when their request is approved, declined, fulfilled, or fails. One open request per album per user, with a daily per-user cap (`REQUESTS_PER_USER_PER_DAY`, default 10) and a feature switch (`FEATURE_REQUESTS`). (#663)
- Local users can browse active peers' public playlists on demand, follow them with live availability, and copy resolvable tracks into caller-owned local playlists. Peer playlist export uses the existing `social:read` scope; it shares the owner's display name for attribution and never exposes private playlists, account ids, or emails.
- Federation peers can receive privacy-filtered online presence through the new `social:read` scope. Phase 0 deliberately requires `library:read` with `social:read` because social exchange piggybacks on catalog sync; social-only peering is out of scope. Users must enable online presence before they appear to peers, and peer snapshots expire automatically when syncs stop.
- Federation administrators can set the instance display name advertised to peers. Peer health now exposes classified probe failures and the latest embedding federation outcome, including space-mismatch skips.
- Playback source priority is now configurable through the `playbackSourceOrder` system setting, with the default owned-library → peer-library → TIDAL → YouTube Music order and strict provider validation. (#683)
- YouTube Music is now a selectable library download source alongside Soulseek, Lidarr, and TIDAL. Pick **YouTube Music (Albums)** in Admin → Download Preferences (or as the "When Primary Source Fails" fallback) and album download jobs dispatch through the `ytmusic-streamer` sidecar the same way TIDAL jobs do: public album search, per-track downloads with TIDAL-style `Artist/Album/NN. Title` naming and scanner-compatible tags under the shared music volume, live progress on the job row, and an automatic library scan on completion. New sidecar env values `MUSIC_PATH` (default `/music`) and `YT_ALBUM_DOWNLOAD_CONCURRENCY` (default `1`). (#701)

### Changed

- The administrator **Show user status from peers** toggle is removed. Peer presence now appears whenever federation is enabled and cached snapshots exist. Each user still controls their own visibility through **Share online presence**.
- Peer playlists now appear alongside local playlists in the sidebar list and on the Playlists page, badged with the server they come from. The sidebar filter menu gains a "Peer playlists" option and the Playlists page gains an All/Local/Peers source toggle (both only shown when federation is enabled); the Home "From your peers" shelf remains.
- The per-user `sharePresenceToPeers` and `sharePlaylistsToPeers` settings are removed. After upgrade, users who already share presence locally are also visible to federated peers: **Share online presence** now controls visibility everywhere, while **Share listening status** continues to control track details. Every public playlist is shared with peers that have `social:read`. Users who relied on the peer-specific opt-outs must turn off **Share online presence** or make affected playlists private.
- The TIDAL sidecar is renamed from `tidal-downloader` to `tidal-streamer`, matching the `ytmusic-streamer` naming: images now publish under `ghcr.io/soundspan/soundspan-tidal-streamer` (with the old `soundspan-tidal-downloader` name still published as an alias), the compose service and default container name follow (`tidal-streamer` / `soundspan_tidal_streamer`), and the old `tidal-downloader` in-network hostname remains as a network alias so custom `TIDAL_SIDECAR_URL` values keep working. No variable names, ports, APIs, Helm values keys, or TIDAL logins change — the rename requires no operator action. (#701)
- Federation pairing now creates explicit one-way host and client links through an administrator-issued host credential and one-time token only. Outbound peer setup distinguishes unreachable, TLS, authorization, and invalid-peer failures. Existing bidirectional peer rows remain supported. Presence capability is implicit in pairing: the `social:read` grant is issued by default and backfilled to existing library peers, with no per-credential toggle. Users remain hidden unless they enable **Share online presence**. (#708)
- Federated tracks now identify playback as the first-class `peer` source, rank between owned files and streaming providers while their peer is online, and fall back at stream time to a hidden local dedup twin or an existing TIDAL/YouTube Music mapping before reporting `PEER_OFFLINE`; the same ladder applies to OpenSubsonic streams. Offline peers rank below provider copies. During mixed-version rollout, Listen Together snapshots retain legacy `local` source fields plus additive peer-origin metadata so previous pods can validate them while current pods restore the `peer` source. (#683)

### Removed

- The unimplemented release-radar album-download endpoint that always returned HTTP 501 was removed in favor of the music request queue API. (#663)
- Federation pairing-code endpoints and persisted codes were removed. Older peers that support only pairing codes can no longer pair against an upgraded server, and in-flight codes stop working on upgrade. (#708)

### Fixed

- Music request entries now link to matching local artist and album pages.
- Approving a music request now shows the download in the approving admin's activity panel instead of running invisibly under the requester's account. (#663)
- Discover Weekly no longer downloads albums for non-admin users; legacy-mode acquisition is admin-only. (#663)
- Federation sync positional dedup no longer generates a per-track Album self-join that could exhaust database memory on large sync pages (#713).
- Admin-only full audiobook syncs now prune only stable, proven-complete Audiobookshelf listings, stop at cooperative lease deadlines, serialize against incremental syncs through the scheduler claim, protect federated and cover-filename ID collisions, and remove absent local books with their cached covers and listening state (#712).
- Newly added Audiobookshelf books are now discovered automatically after the initial SoundSpan cache has been populated; a lightweight five-minute sync imports only missing local ABS books instead of reprocessing the full audiobook library (#710).

### Security

- Removed npm, npx, and corepack from all Node runtime images to eliminate package-installer and npm-vendored CVE exposure, limited Trivy SARIF uploads to CRITICAL/HIGH findings, and documented the reviewed keras/protobuf deferrals pending the companion dependency upgrade (#671, #717).

## [2.4.1] - 2026-08-22

### Added

### Fixed

- Deployments behind a mandatory egress proxy can restore federation proxy support with the new `FEDERATION_ALLOW_PROXY` administrator opt-in; the 2.4.0 DNS-pinning hardening had disabled `HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` handling on federation egress unconditionally (federation egress is HTTPS-only, so `HTTP_PROXY` never applies). Per-attempt peer address resolution and private-range validation still run and fail closed; only connection pinning is relinquished — proxied requests are connected by the proxy, and `NO_PROXY`-exempt requests connect directly without a pin. Default behavior is unchanged (#673).
- OpenSubsonic full-library searches now load per-user play counts and latest-play timestamps in bounded query chunks, preventing large `search3` syncs from exceeding PostgreSQL's bind-parameter limit and returning a protocol-level error.
- The web client no longer fails successful API calls that return `204 No Content` or an otherwise empty body. The shared request path parsed every success response as JSON, so endpoints such as federation peer deletion reported a parse error ("The string did not match the expected pattern" on Safari/WebKit, "Unexpected end of JSON input" on Chromium) even though the server had completed the operation. Empty bodies now resolve as successful void results.
- The Library Enrichment failures view no longer disagrees with the summary tiles: stale failure-log rows whose track, artist, audio analysis, or vibe embedding has since recovered (for example after a bulk re-queue or an embedding-space migration) are now reconciled against live state when the failures dialog opens, after "Retry all", and at the start of every full enrichment run, so the "View Failures" count converges to what is actually failed. Failure rows also show a sanitized error summary and error code again instead of "Unknown error" (the 2.4.0 sanitization had stripped the detail the dialog rendered), an unfinished enrichment stage no longer rounds up to a misleading "100%", and the dialog's header, tabs, and action bars keep their size instead of being crushed by a long failure list.

### Security

- Refreshed every pinned base-image digest (`node:24-bookworm-slim`, `python:3.11-slim`, `python:3.12-slim`, `python:3.14-slim`, and the `denoland/deno:bin-2.9.5` binary stage) and added `apt-get upgrade` to every shipped image stage so published images always carry current Debian security updates even when the upstream base snapshot lags the security archive. The four Python sidecar images also uninstall pip after their hash-locked installs — pip is build-time tooling only, and its vendored dependencies were the images' last fixable scan findings. Together these clear the fixable HIGH-severity findings reported by Trivy image scanning; the handful of HIGH findings inside npm's own bundled dependencies remain until npm ships fixed bundles and are tracked in #671.

## [2.4.0] - 2026-08-21

### Added

- Explore Quick Start (except Shuffle All), Genre, and Decade tiles now open user-scoped generated playlists without autoplay. Reopening a tile returns its existing station playlist without rebuilding it. Station playlists stay out of web and Subsonic listings, while direct access remains available. Radio and ordinary edits share Playlist-first mutation ordering, and exhausted transient retries return a typed 503 response (#636).
- Per-peer federation health observability: bounded Prometheus sync, catalog, stream, authentication, lease, and quota metrics; an administrator health panel and API; persisted sync/error diagnostics; Grafana panels; and an example federation alert pack (#531).
- Search results now surface external discovery: all matching Last.fm artists render in an Artists section, external track matches render in a Songs to Discover section linking to artist pages, and an exact-name external match wins the Top result over a fuzzy library match (searching "Drake" no longer tops out at an owned "Nick Drake").
- External-track album resolution now discovers a MusicBrainz release group through bounded MusicBrainz, Last.fm, and Deezer fallbacks, exposes distinct miss and timeout results through the authenticated metadata API, and links remote TIDAL and YouTube Music tracks to albums while preserving normalized-title convergence. Existing album identities remain unchanged; canonical release-group MBIDs are stored only on newly created album rows (#644).
- Subsonic client guide (`docs/SUBSONIC_CLIENTS.md`): the mobile positioning statement, a per-feature compatibility matrix for Symfonium, Tempo, DSub2000, Ultrasonic, and play:Sub with per-release re-verification instructions, and the OpenSubsonic extension roadmap.
- Library Health dashboard read model and admin API (metadata gaps, analysis coverage, duplicate clusters, storage and quality analytics).
- Library Insights section on the Admin page: browsable panels for metadata gaps, analysis coverage with retry actions, report-only duplicate clusters, storage breakdown, and low-bitrate album detection.

### Deprecated

- `DISCOVERY_MODE=legacy` is deprecated, no longer receives fixes, and will be removed in a future release; unset `DISCOVERY_MODE` to migrate.

### Changed

- Provider-backed vibe embedding concurrency now accepts 1–32 workers. The Helm backend-worker defaults to two jobs per DCLAP replica, capped at 32, while Compose and AIO retain the single-job default.

### Fixed

- Federation cover-art lookups now reject placeholder and malformed release-group identities before Cover Art Archive or MusicBrainz access, preserve usable persisted covers before routing peer-owned misses through the federation proxy, clear stale native-cover state without redirect cycles or concurrent-cover loss, advertise proxyable peer art to Subsonic clients, and exclude peer albums from local cover enrichment (#680).
- Administrative user deletion now reserves the target with a durable deletion marker, fences new Listen Together memberships, and reconciles committed endings and departures through retry-safe publication and identity-based socket eviction on every backend replica before a guarded final delete. The cleanup replica evicts local socket and manager membership state directly, including when cluster sync is disabled, while each cluster (re)subscription audits its connected sockets against exact `(groupId, userId)` PostgreSQL membership pairs in 100-pair batches. Reconnect flaps coalesce into one active audit and one trailing rerun, and a timed-out non-cancelable Prisma batch retains that single-flight slot until it settles. Historical associations and a final all-user sweep revoke remote-only sockets even when local memory and Redis no longer show membership. One shared abortable deadline bounds collection, locks, reconciliation, and publication, abandons late idempotent effects, releases admission promptly, and prevents post-abort stages from overlapping a retry. Fenced socket mutations now treat a missing authoritative Redis snapshot as an ended group, reject malformed nested snapshots as retryable without poisoning local authority, and recheck the acting user's durable deletion marker inside the acquired lock before hydration. Marked users are revoked from stale connected sockets and local manager state before any mutation can republish them. Cleanup keyset pagination retains rows after earlier pages leave the mutating predicate. During a mixed-version backend window, admin user deletion retains pre-upgrade semantics until all pods run the new version (#667).
- Remote-only liked albums now load with user-scoped, canonical-deduplicated provider tracks, preserve tiddl-native TIDAL and YouTube artwork in playback, expose download/search controls only for real release-group MBIDs, and omit unsupported album-wide preference actions (#666, #665).
- Explore provider-backed sections now report initial-load failures in place without hiding retained data or triggering the global degraded-results banner, while library-backed failures—including radio genres and decades—retain the banner and Retry action. Provider preferences fail closed when settings are unavailable. The YouTube Music sidecar also shares one cancellation-safe library-playlists task per user and response shape, negative-caches upstream HTTP 400 failures per request shape for 10 minutes by default, invalidates old credential-era cache and flight state after credential restore, replacement, or removal, bounds provider transport calls, and drains its dedicated executor during shutdown. The backend preserves sanitized library-playlist 503/504 responses across the sidecar boundary.
- Listen Together group mutations now allocate and revalidate renewable fenced leases atomically, reject new HTTP and socket mutations through one command-owned shutdown admission gate, revalidate membership across socket attachment, preserve Redis and PostgreSQL snapshot version/time monotonicity, classify post-effect publication failures as non-retryable, reject stale or duplicate cluster events before observable emission through durable Redis authority, expire and evict local replay watermarks, coalesce cancellable bounded availability work without stale queue blockage, and bound ready-gate and publication retries with jittered deadlines. PostgreSQL membership transactions now validate the live lease immediately before advancing the durable group fence and again after their writes, so lease loss rolls back joins, departures, host transfers, and group endings. Membership snapshots and direct joined, left, presence, and revocation events carry an optional ordering version; new clients retain a per-group watermark, reject older membership state, accept version-less events until versioned authority is observed, and resync on later version-less membership events. During a mixed-version backend rollout, Listen Together coordination retains pre-upgrade unfenced semantics until all pods run the new version. Shutdown pauses now rehydrate and publish Redis authority under the group fence before PostgreSQL persistence, preserve DB-playing hydration normalization with a versioned pause, and abandon per-group lock waits inside the original drain deadline; cluster effects remain deferred through the post-compute authority check; direct membership fanout revalidates every irreversible stage; late ready-gate acquisition releases admission and local serialization before owner-token lease cleanup; and the monotonic drain deadline cannot renew after expiry. Startup now rejects rather than clamps unsafe lease timing and rejects invalid state-sync/store combinations (#662).
- YouTube Music playback works again under YouTube's SABR delivery enforcement: the sidecar now downloads complete tracks through yt-dlp's `web_safari` HLS path (with Deno-based JavaScript challenge solving) into a bounded least-recently-used local spool and serves player Range requests from the finished file, replacing progressive signed-URL proxying that YouTube no longer honors across range continuations. Concurrent requests for the same track share one download, and the spool is capped at 256 MiB by default (#651).
- Listen Together snapshot adoption now preserves members with live sockets on the receiving backend, removes only missing socketless members, reconciles one host from the persisted identity, restores that identity when a dropped host reconnects, serializes joins, reconnects, departures, and group termination, publishes only committed departure state across backend replicas, removes ended groups instead of recreating active snapshots, retries transient socket-join conflicts, keeps snapshot ordering watermarks monotonic across clock domains, and bounds cross-pod playback-time compensation to two seconds (#659).
- Listen Together membership mutations now capture live playback before committing, overlay only committed membership and host state, drain one shared per-group publication queue before unlocking, retry one transient post-commit publish failure, and emit membership-only or ended events when no authoritative snapshot exists. Exhausted reconnect rejoin attempts now request one bounded group resync while retaining error reporting (#661).
- Listen Together committed departures now remove omitted members exactly, revoke every remaining tab for the departed member, and transfer membership and host state across backend replicas without replacing playback. Revoked tabs receive a direct ordered notice before room removal and fully clear their client session, while publication retries skip completed membership stages instead of duplicating joined or left events. Snapshotless DB fallback joins emit presence-only updates, reconnects no longer duplicate joined events, and frontend resync acknowledgements time out within five seconds (#661).
- Listen Together hosts no longer skip ahead when their system clock runs ahead of the server: routine broadcast echoes do not position-correct the authoritative host, initial browser hydration adopts the compensated group position once, ready-gated starts resume a paused host without seeking, and reconnect reloads restore its captured local position. Follower latency compensation subtracts measured client-server clock offset, and the 5-second host heartbeat carries the group state version so the server discards stale position reports that would otherwise poison a just-started track. Version-less heartbeats from older clients keep their previous behavior.
- Backend database pool connections now enable TCP keepalive with a 10-second initial probe delay, which detects dead pooled connections sooner and reduces "Connection terminated unexpectedly" failures when connections cross NAT hops (NodePort services, firewalls, cross-cluster routing).
- Radio station cards on the /radio page now open generated playlists (like the Explore tiles) instead of instantly replacing the queue, covering dynamically generated genre and decade stations; Shuffle All keeps its instant-play behavior. The shared open flow lives in one helper used by both pages, decade stations outside the generated-playlist API's accepted range are no longer offered, and the hover play-button overlay is gone from station cards — a spinner shows only while a station opens.
- Library and audiobook metadata, local cover-art, and audio-stream handlers now run rate limiting before authentication and use exactly one surface-specific budget per request. Local covers retain a high-volume shared budget without weakening the original 500/minute in-memory protection on external browse image proxies. The backend also overrides vulnerable `deepmerge-ts` 7.1.5 with 8.0.0 (#647).
- Provider outages no longer rapid-skip or repeatedly restart the queue because fatal local and Listen Together failures share one consecutive-error breaker. Error-driven same-track restarts re-arm progress confirmation so genuine recovery resets the breaker, while fresh host or polling media, repeat changes, and explicit manual playback actions also reset it. Tripped followers ignore same-track heartbeats until one of those reset actions occurs.
- Orphan album and artist cleanup now uses independent 100-row transactions with explicit wait and execution budgets, so large or contended runs retain successful batches and continue after an isolated batch failure.
- Stale, unliked, unplayable TIDAL and YouTube Music rows now expire through bounded daily garbage collection without pinning empty albums or artists. Album deletion uses one album-first lock order, retries catalog-link drift in a fresh transaction up to three times, atomically claims every eligible discovery row linked to the same catalog album, rolls back every claimed state when retention wins, preserves content when any linked row is liked or moved, protects rolling-deploy unlinked likes, canonicalizes legacy discovery ownership, carries ownership across release-group MBID corrections without recreating unliked ownership, and writes orphan federation tombstones through one shared path. Active mappings, playlists, likes, recent plays, liked albums, and manual parent overrides remain retained; each run drains up to 5,000 rows per provider and follows scheduled or manual zero-page purges (#649).
- OpenSubsonic playlist replacement and update mutations now share the Playlist-first transaction lock with generated-radio regeneration, preventing concurrent edits from deadlocking, mixing contents, or producing duplicate sort positions.
- Artist Popular Tracks now preserve persisted local and federated preference IDs after provider enrichment and use the same canonical remote ID for playback and heart state, preventing likes from switching identity (#642).
- Orphan cleanup now preserves TIDAL- and YouTube Music-backed albums and artists across scheduled, library, and legacy-discovery cleanup paths, including provider links created concurrently with cleanup (#645).
- Audiobook series and library cover-art routes now preserve Express-decoded percent signs, encoded-looking sequences, and Unicode while retaining compatibility with legacy double-encoded route parameters (#632).
- Artist detail and discovery routes now preserve artist names with percent signs while retaining lookup compatibility for legacy double-encoded names (#632).
- Transient authentication-backend, rate-limit, network, and timeout failures no longer clear browser sessions when Explore triggers concurrent API requests; refresh retries now distinguish temporary unavailability from rejected credentials, apply bounded proactive backoff, discard outcomes and refuse to replay requests from earlier login sessions, and surface retryable partial-load failures in Explore. Dismissed partial-load notices stay dismissed when the same queries fail after a refetch and reappear when a different set of Explore queries fails (#635).
- Popular Artists cards (home and Explore) now open the artist page directly, matching the Related Artists behavior, instead of running a name search.
- Trending Community Playlists cards (home and Explore) no longer show a play-button overlay on hover; the cards only navigate to the playlist and never started playback.
- Vibe embedding queueing now runs alongside ordinary audio analysis and pauses only when the audio queue exceeds its 500-job high-water mark, preventing DCLAP replicas from starving during long analyzer runs.
- The vibe worker now reuses a dedicated blocking Redis connection per queue, applies bounded reconnect backoff, and closes the connection during worker shutdown instead of reconnecting for every job.
- Audio-analyzer reconciliation replicas now lock disjoint pending batches with `FOR UPDATE SKIP LOCKED` and claim each batch in the same transaction, preventing replicas from selecting identical work.
- Stream Info now renders for peer-library tracks, shows the peer's library name, recognizes scanner format labels, and retains peer provenance after playback restoration.
- Federation peer-health scrapes now bound PostgreSQL and Redis collection to five seconds, count and rate-limit warnings for collector failures, retain last-good samples with advancing sync lag during outages, expose never-synced consumers to freshness alerts without plotting epoch-scale dashboard lag, coalesce concurrent lease collection, keep timed-out collection single-flight until its underlying work settles, unref deadline timers, exclude revoked peers from metric series, document the 500-peer collection cap, and keep revoked, host-only, and consumer-only panel states direction-aware. Persisted federation diagnostics also redact common API credential forms and cannot mask an upstream stream error when either best-effort database update fails.
- The audio analyzer now reconnects to PostgreSQL after a server-side connection close instead of waiting for multiple worker failures, so loudness backfill jobs no longer spend retry budget on a stale connection.
- OpenSubsonic `stream` requests now honor `timeOffset` for transcoded audio with fast ffmpeg input seeking. Offset work bypasses the reusable track-and-quality cache, shares the global ffmpeg concurrency cap, uses interval-gated stale sweeping that excludes active temporary files, and cancels and cleans up when clients disconnect (#624).
- OpenSubsonic song and album responses now report the authenticated user's latest `played` timestamp across the shared browse, search, playlist, queue, bookmark, starred, discovery, and now-playing surfaces (#625).
- OpenSubsonic classic play queues now exchange `current` as a song ID and retain legacy integer saves. Classic and index-based queue reads return an empty queue object with required ownership/change metadata when no state exists and retain that metadata when populated. The separate `indexBasedQueue` endpoints use the `playQueueByIndex.currentIndex` wire contract, reject invalid indices with error 10, and remap persisted current state after invisible entries are filtered (#626).
- OpenSubsonic song lists now expose authenticated-user star timestamps, exact 1–5 ratings, non-zero play counts, and derivable bitrates; album payloads also project star timestamps and play counts without per-item queries.
- Classic Subsonic `getArtistInfo` and `getAlbumInfo` endpoints now share the ID3 metadata implementation while returning their required classic envelope keys; classic artist info resolves artist, album, or song IDs, and classic album info resolves album or song IDs while the `*2` variants remain strictly typed.
- OpenSubsonic `estimateContentLength` requests retain exact lengths for fully materialized local transcodes and never substitute an unsafe estimate for original or Range responses.
- Loudness backfill now accepts legacy queued jobs without revision-scoped attempt keys, summarizes compatibility handling once per batch, and applies track-scoped bounded retry budgets instead of flooding logs and skipping failure bookkeeping.
- DCLAP replicas now share one immutable 1,800-second decode cap without changing the established embedding-space identity; leftover `DCLAP_MAX_AUDIO_SECONDS` overrides are ignored with a warning.
- DCLAP inference now decodes bounded waveforms outside the model lock under a separate two-request limit, creates mel segments lazily during serialized inference, reserves queue capacity before executor submission, returns promptly after its 100-second audio budget, and leaves 15 seconds before the backend client abort.
- Retryable vibe-provider failures now persist a bounded retry not-before, keep provider `Retry-After` guidance between the attempt baseline and five minutes, suppress premature producer enqueue attempts, and remain subject to the existing three-attempt limit.
- Vibe worker status discovery now atomically prunes and returns at most 256 registry members, and one-time upgrade cleanup deletes the retired v2 Set registry without disturbing v3 status.
- Vibe-map builds now stay within their worker memory limit during database materialization, coordinate across backend replicas, and back off after failures instead of restarting on every browser poll.
- Federation catalog parsing now bounds forward-compatible unknown-key warning samples, preventing oversized peer envelopes from crashing or creating unbounded warning state.
- Volume leveling no longer steps audibly: mid-track gain changes (switching
  the mode, saving a new target, or a queue-context change) ramp over a short
  interval instead of jumping, and the player's mode/target preferences load
  as one snapshot with bounded retries, so a transient settings failure at
  startup no longer silently disables leveling until the page reloads.
- Library Health panel cache reads validate strict generation-bearing envelopes against the current Redis generation; unreadable or invalid generations, generation mismatches, and corrupt or stale-shaped payloads degrade to recomputation instead of serving stale data, blanking a panel, or hanging indefinitely.
- Library Health quality analytics now classify the scanner's installed-parser AIFF fallback labels, APE/Monkey's Audio, WavPack, and the lossy and lossless Matroska audio-codec families. New and rescanned tracks with missing codec metadata derive a stored label from the parser container or file extension before using the unknown-format fallback; existing rows keep their stored label because this release does not backfill them. Hybrid lossy WavPack remains an accepted report-only residual because the installed parser reports it as PCM. Analysis totals count every visible track with unknown statuses treated as pending, the storage summary reports the real artist count, and duplicate-cluster previews are capped at eight members while counts and sizes are computed from all loaded members and are exact within the loaded bound.
- Library Health cache invalidation now fails closed when Redis cannot advance its generation fence; a successful generation advance makes older envelopes unreadable and suppresses cache writes from older in-flight fills across backend replicas, while key deletion remains a best-effort optimization.
- Removed-track purge progress now mints a unique run ID when each root occurrence starts processing, persists it onto the job so retries reuse one owner, propagates it through continuations, and tolerates persisted legacy roots and old continuations. One-hour Redis leases, conditional refreshes that cannot recreate cleared owners, and arithmetic countdowns with periodic database corrections prevent reusable root job IDs and multi-page purges from corrupting live progress.
- Library Insights drill-downs no longer crash the Admin page: the metadata-gap Genres/Lyrics tabs and the analysis-coverage failure list read fields the API never returned, so expanding them with real data threw a client-side error. Gap tabs and the quality bitrate floor also fetch on selection now instead of requiring a separate Load press.
- Audio replacement and hash-unproven file changes now clear stale track loudness measurements. Album rollups recompute after removal, revival, rebind, reassignment, hard deletion, and same-hash duration corrections, with per-album locking keeping concurrent analyzer saves consistent; they exclude soft-removed tracks and clear when no active measurement remains. Same-hash revival retains its measurements because the audio is unchanged. Updated ReplayGain takes effect from the next playback of the track.
- Loudness backfill now retries transient analyzer failures through a jittered periodic sweep, atomically updates failure counters and their cooldowns, resets exhausted infrastructure-failure budgets after a cooldown, parks permanent content failures until the audio revision changes, expires superseded revision keys, and exposes bounded outcome counters.
- Transient playback recovery now resumes correctly after its automatic reload: the recovery listener was previously cancelled before it could restart playback, and a stale pre-failure position can no longer be restored before the track has made real startup progress.

### Security

- Federation requests now resolve and validate every peer address before each attempt, reject non-global IPv4 and IPv6 special-purpose ranges, and pin connections to validated addresses to prevent DNS-based SSRF and rebinding from receiving peer bearer tokens.
- OpenSubsonic trace logs now strip control characters and Unicode line separators, bound client-supplied fields, and keep form-posted credentials out of structured trace metadata.

### Removed

- The Tauri desktop integration: the `tauri-native` engine mode, the desktop auto-upgrade path, and the `@tauri-apps/*` dependencies. The discontinued desktop app never lived in this repository, and the integration was dead code in every shipping deployment; playback continues on the standard web engines.
- Segmented/DASH streaming: the Video.js engine, the `/api/streaming/v1` session surface, the session/segment/cache services, and the `SEGMENTED_*` and `LISTEN_TOGETHER_SEGMENTED_PLAYBACK_ENABLED` runtime settings. Removed settings are ignored; `STREAMING_ENGINE_MODE=videojs` is invalid and falls back to the default native engine.
- The `soundspan_transcode_cache_requests_total` metric, which was only emitted by the removed segmented-streaming service.

## [2.3.3] - 2026-08-18

### Added

- Added a pre-release scale smoke tier that checks production-volume PostgreSQL
  and Redis query paths plus 45-minute analyzer and DCLAP audio processing
  against real dependencies without extending per-merge verification.

### Changed

- Frontend component-test commands now fail fast with Node.js 24 upgrade
  guidance, and player hooks reject direct React Query imports that the harness
  cannot mock.
- Federation now tolerates fields from newer peers and only sends fields that
  each peer advertises it understands.

### Fixed

- Fixed the 2.3.2 audio-analyzer images failing to start because new loudness
  modules were missing from both the standalone and all-in-one images.

### Security

- Federation token encryption is now enforced through a dedicated cipher
  boundary with an automatic, idempotent startup backfill for plaintext rows,
  and outbound peer URLs reject literal localhost, private, loopback, and
  link-local addresses by default. Internal peer deployments can opt in with
  `FEDERATION_ALLOW_PRIVATE_PEERS=true`.
- Credential-guarding rate limiters now use bounded per-process memory windows
  during Redis outages instead of allowing unlimited authentication attempts.

## [2.3.2] - 2026-08-18

### Added

- Added the OpenSubsonic ReplayGain extension, a configurable server loudness
  target, and per-user normalization-mode groundwork. Web-player application
  lands next.
- **Volume leveling is now on by default.** The web player levels playback
  loudness using the analyzer's EBU R128 measurements: loud tracks are
  turned down toward the server target (default -18 LUFS) and quiet tracks
  get at most +3 dB of boost, never past their true-peak headroom, so
  nothing clips. The default `Automatic` mode preserves album dynamics when
  an album plays in order and levels per track in shuffle, radio, and mixed
  queues. Change or disable it per user under Settings -> Playback ->
  Volume leveling. Tracks without measurements play untouched until the
  background backfill measures them.

- The Subsonic-compatible `/rest` surface now accepts form-encoded POST
  requests (OpenSubsonic `formPost`), fixing playback with Music Assistant
  and other POST-first clients. Read endpoints route POST through a
  read-only allowlist; body parameters never override URL parameters and
  are never copied into loggable URLs. `getPodcasts`/`getNewestPodcasts`
  respond with empty compatibility stubs, album payloads carry a real
  `created` timestamp, and the `getOpenSubsonicExtensions` and
  `getAlbumInfo2` response envelopes now match the published spec.
- Existing libraries now backfill loudness measurements in the background
  without re-running audio analysis.
- Added per-track EBU R128 integrated loudness and true-peak measurement
  groundwork, album rollups, federation propagation, and coverage metrics;
  playback behavior is unchanged until a later rollout step.
- Added an admin control to immediately enqueue a hard purge of all
  soft-removed local tracks without waiting for the retention window.
- Added a Vibe entry to the main navigation (sidebar and mobile quick links)
  with an AI-blue glow accent, so the vibe map is reachable without going
  through a track's context menu.

### Changed

- Restructured the upgrade guides: UPGRADING.md sections are now grouped by
  release version with a plain-language index and AIO-Compose-first
  procedures, and the 2.0.0 guide explains which steps the AIO image handles
  automatically.
- The vibe map endpoint now answers immediately with a building status while
  the projection is computed in the background, and the map page shows build
  progress instead of timing out on first load.

### Deprecated

- The dedicated per-user "Subsonic password" is deprecated in favor of app
  passwords (Settings → Sign-in & Security). The settings field for it has
  been removed; existing Subsonic passwords keep authenticating token-mode
  clients until the legacy credential is removed in a future release.

### Fixed

- The DCLAP provider no longer exhausts memory on very long tracks because
  audio decoding is capped and mel segments stream through inference.
- Purge status no longer reports a purge as running when only the daily
  scheduled sweep is parked in the queue.
- The vibe map no longer fails permanently on memory-constrained deployments:
  the UMAP projection worker runs under an explicit heap ceiling
  (`VIBE_MAP_WORKER_MEMORY_MB`, default 512) and halves its track sample on
  out-of-memory instead of crashing. The projection cache is also scoped to
  the active embedding space, so a space cutover no longer serves the retired
  space's map for up to a day.
- The removed-track purge no longer stalls when a purged track is the only
  linkage of a TIDAL/YouTube track mapping: linkage-only mappings are deleted
  with the track instead of tripping the mapping table's requires-linkage
  constraint. The Library Health section now shows live purge progress
  (remaining count while the sweep runs) and surfaces a stopped purge's
  failure reason with a retry hint instead of failing silently.
- Modernized the Cache & Automation settings section: enrichment cards now
  share the app's status palette (success/warning/error plus the AI accent
  for background stages), a stage that finished with failures shows a
  warning state instead of a green check, the header pill names the analysis
  actually outstanding (audio, vibe embeddings, or both), Re-run and
  Re-enrich controls carry explanatory tooltips, and Re-enrich All asks for
  confirmation before starting an hours-long rebuild.
- Enrichment progress, failure counts, and completion no longer include
  soft-removed tracks, so cleared or purged tracks stop showing as failed
  analysis and the live status no longer sticks on "Processing podcasts"
  after a cycle. Retry Failed Analysis skips removed tracks instead of
  re-queueing files that no longer exist.

## [2.3.1] - 2026-08-18

### Added

### Changed

### Fixed

- Fixed embedding-space index checks so existing matching indexes are not
  rebuilt on every lifecycle tick.
- Fixed vibe worker status reads on large Redis keyspaces by using a bounded
  worker registry and removing expired entries.

## [2.3.0] - 2026-08-17

### Added

- The Helm chart now ships the DCLAP vibe provider component, disabled by
  default for opt-in embedding migrations.
- Added a DCLAP provider target to the default and analysis Docker Bake groups.
- Operators can now start a blue/green vibe embedding migration by pointing
  `VIBE_PROVIDER_URL` at a distinct provider space; Soundspan registers and
  backfills it, cuts over at configured coverage, retains the prior space's
  vectors during the grace period, and then cleans them. Before cutover, unset
  the provider to abandon the migration while the prior space remains active.
  Downgrading 2.3 database state to 2.2 images requires a pre-upgrade database
  backup and restore.
- Added read-only provider-fidelity validation tooling for real-library paired
  cosine, teacher-indexed neighbor overlap, text-query overlap, and inclusive
  same-space gate reports.
- Added a validated vibe-provider HTTP client for text search and
  vocabulary generation, with active-space vector checks and bounded metrics.
- Added backend-driven provider audio embedding behind `VIBE_PROVIDER_URL`,
  with bounded concurrency, graceful draining, status ownership, and
  active-space coverage metrics.
- Added a DCLAP student ONNX provider image with the provider v1
  HTTP contract, offline-vendored model/tokenizer artifacts, lazy idle unloading,
  upstream-matched audio preprocessing, and combined artifact identity.
- Added one-shot vibe-worker cleanup for the retired text-embedding stream,
  consumer group, heartbeat, and non-expiring legacy queue reservations.
- Added a scrape-time gauge for raw provider job depth in
  `audio:clap:queue`.
- Added a real-PostgreSQL integration suite for vibe registry migrations, ANN
  index lifecycle, statement timeouts, and retired-vector cleanup.
- Added starter Grafana panels for provider failures, migration coverage and
  failures, provider queue depth, and suppressed federation exports.
- Added Prometheus alert rules for absent or stale vibe-provider heartbeats,
  provider failures, stalled migrations, failed tracks, queue saturation,
  metrics collection errors, and suppressed federation exports.
- Added TTL-backed per-worker vibe migration and provider state to the system
  status API, with a minimal provider indicator in admin settings.
- Manual re-embed calls now leave automatic backfill headroom in the shared
  provider queue.

### Changed

- Federation embedding-space headers now require the additive canonical
  preprocessing hash whenever an identity tuple is present. The legacy window
  applies only to a fully absent tuple in the seeded teacher space. This
  tightens the unreleased 2.3 exchange contract; no 2.3 release used the prior
  hashless-tuple behavior.
- Vibe cutover now holds failure tails above the configured coverage
  tolerance unless operators explicitly acknowledge them with
  `VIBE_SPACE_CUTOVER_ALLOW_FAILED=true`.
- Embedding-space lifecycle selection now follows the currently configured
  provider and retires abandoned migrations after the configured grace period.
- Upgrade guidance now requires backend and worker Deployments to reach zero
  ready replicas before Helm migration, then restores their saved replica
  counts. It also covers reused values and Compose transition verification.
- Vibe migration coverage telemetry now exposes failed tracks at sampling and
  cutover, while retaining the actionable coverage denominator.
- Migrating-space vibe text scans and lifecycle coverage reads are now bounded
  by a statement timeout, candidate cap, existence query, and two-query sampler.
- Vibe provider registration now rejects preprocessing mismatches for an
  existing model tuple and records the configuration error.
- Federation embedding export now requires the peer to advertise
  embedding-space support once the active space is no longer the original
  teacher space, protecting pre-2.3 peers from storing incompatible vectors.
- During a vibe embedding-space migration, text search now embeds and queries
  in the provider's registered space, returning partial results that grow with
  the backfill instead of using the removed legacy analyzer stream.
- The AIO image now embeds the DCLAP ONNX provider as its vibe embedding
  engine, wired to the backend through `VIBE_PROVIDER_URL`.
- Enabling the Helm DCLAP provider now wires the backend to it automatically
  through `VIBE_PROVIDER_URL`. It replaces the removed torch analyzer while
  keeping the same opt-in default.
- DCLAP is now the default vibe embedding provider in Compose, and the backend
  and worker are wired to it through `VIBE_PROVIDER_URL`.
- Federation embedding sync now verifies the JSON-encoded
  `X-Soundspan-Embedding-Space` response header before storing peer vectors,
  while preserving strict catalog response bodies for released consumers.
- Vibe embeddings are now tracked against a versioned embedding-space registry.
- Confined vibe and analysis vector SQL to the track embedding service layer.
- Release-note generation now always includes the standing 2.0.0 upgrade path
  and accepts repeatable per-release `--upgrade-note` bullets.

### Removed

- Removed the orphaned `clapWorkers` system-settings column.
- Removed the backend's CLAP Redis-stream text-embedding integration and its
  analyzer-only callbacks, worker-control configuration, and detection signals.
- Removed the torch CLAP stack and 2.35 GB checkpoint download from the AIO
  image, substantially reducing its size; existing libraries migrate
  automatically through the backend's blue/green embedding-space migration.
- Deleted the standalone torch CLAP sidecar sources and removed its build,
  scan, test, type-check, dependency-update, and release-image CI coverage.
- Removed the `audioAnalyzerClap` Helm component, so the multi-GB torch image is
  no longer deployed. Libraries with the DCLAP provider enabled migrate
  automatically.

### Fixed

- Provider heartbeats now re-probe reachability each cycle, migration progress
  is visible in settings, coverage sampling is statement-time bounded, and Helm
  upgrade guidance waits for old backend and worker pods to be deleted.
- The legacy global ANN index is now dropped, so space-scoped vector queries
  cannot lose results through cross-space approximation.
- ANN indexes now build only after a space crosses a size floor, and the active
  lifecycle creates a missing index after backfill to heal fresh-install recall.
- Vibe vocabulary blending is now checked against the searched embedding-space
  identity; incompatible or legacy artifacts are skipped with bounded telemetry.
- Metrics endpoints now remain available when Redis-backed vibe queue-depth
  collection fails, while retaining the last successful sample.
- Legacy vibe Redis cleanup is deadline-bounded, restart-durable, safe across
  replica races, retries expired leases, atomically removes only non-expiring
  reservations, and records completion only after every bounded operation.
- Vibe invalidation now increments one generation CAS across manual rebuilds,
  full enrichment, replacement, and stale-claim recovery. Vector storage and
  claim completion share the same transaction, so stale workers cannot commit.
- Workers reject retired or cleaning embedding targets transactionally, then
  re-resolve and requeue once instead of failing the track.
- Active-space ANN indexes now use size bands and rebuild at most once per
  lifecycle tick when a space crosses a band boundary.
- Retired-space cleanup now uses a durable claim across batched vector deletion
  and concurrent ANN index removal, preventing cleanup from deleting vectors
  after a space is reactivated.
- Federation exports now resolve one embedding space per response and fetch
  vectors strictly from that space, preventing cutover-skewed headers and
  vectors.
- Historic vibe retry counts are reset on the first claim for a new target
  space, so migrated tracks receive the full provider retry budget.
- Provider 5xx availability failures now return 503 from vibe search, provider
  contract and space mismatches return 502, and timeouts remain 504.
- Helm accepts absent or null removed analyzer values while rejecting non-null
  legacy configuration.
- DCLAP tokenizer artifacts are byte-verified in both the standalone and AIO
  images.
- The Vibe UI now distinguishes provider-unavailable errors from transient
  provider timeouts.
- Force rebuilding vibe embeddings now preserves active-space vectors, and a
  durable space marker prevents wiped spaces from triggering fresh-install
  cutover behavior.
- Transient vibe-provider failures now receive bounded automatic retries, and
  malformed queue entries cannot demote completed or already-stored tracks.
- Stale vibe claims are now recovered independently of MusicCNN queue state.
- Helm now rejects removed `audioAnalyzerClap.*` values and the conflicting
  `vibeProviderDclap.env.DCLAP_HTTP_PORT` override instead of rendering a broken
  component. Chart releases now wait for the DCLAP provider image.
- Settings no longer shows the retired vibe embedding worker control, which
  targeted an endpoint removed with the torch CLAP analyzer.
- Updated the Vibe and onboarding guidance for the DCLAP provider and current
  analysis memory requirements.
- Provider-unavailable vibe text searches now return 503 while provider
  timeouts continue to return 504.
- Fresh installs with only a provider-backed vibe space now cut over
  immediately instead of stalling behind an active space with no vectors.
- The clap sidecar's embedding upsert now targets the composite
  `(track_id, space_id)` key; against the migrated schema its previous
  single-column conflict target failed every store.
- Fixed the local-profile Docker builds for both audio analyzer sidecars:
  their compose entries now build from the repository root, matching the
  root-relative paths their Dockerfiles have always used.
- Removed the torch CLAP analyzer Compose service and its configuration
  variables, so default installs no longer pull its multi-GB image. Existing
  libraries migrate automatically to the DCLAP embedding space.

### Fixed

- Fixed the local-profile Docker build for the MusicCNN audio analyzer by using
  the repository root, matching the root-relative paths its Dockerfile uses.
- The interface font (Montserrat) is now bundled with the app instead of
  being fetched from Google Fonts at build time, removing a network
  dependency from builds; rendering is unchanged.
- Hardened blue/green vibe migrations so completed post-cutover tails
  self-heal into the target space, text search stays in the active space,
  failed concurrent ANN indexes recover, terminal worker startup retries are
  rate-limited, and rollback stops retired-vector cleanup at the next batch
  boundary.

## [2.2.0] - 2026-08-16

### Added

- Added a blocking CI source-file-size guardrail with a 3,000-line hard cap,
  a frozen per-file baseline above 1,500 lines, and ratchet-down guidance after
  intentional splits. (#485)
- Added bearer-protected Prometheus metrics for backend HTTP traffic, Bull queue state, process resources, cache results, and federation sync outcomes, plus optional Helm ServiceMonitors and a starter Grafana dashboard. (#490)

### Changed

- Reverted the audio analyzer's essentia-tensorflow pin to dev1389, the newest
  build publishing CPython 3.11 wheels: the dev1438 bump never took effect
  because the Docker image installs from the lock, which correctly stayed on
  dev1389 (dev1438 ships CPython 3.14 wheels only). Dependabot now ignores
  essentia-tensorflow for this image until a cp311 build appears or the
  interpreter ceiling moves.
- Split the YouTube Music streamer sidecar into focused client, search, auth,
  streaming, library, download, browse, lifecycle, model, and runtime modules
  while preserving its `app:app` entrypoint and HTTP behavior. (#485)
- Documented the npm security-override lifecycle, removed obsolete backend and
  frontend overrides, and added an enforcement gate for dangling overrides with
  non-blocking warnings for shed candidates. (#492)
- Restructured the programmatic playlist service into focused generator modules without changing its public contract or mix behavior.
- Restructured the frontend audio playback orchestrator into focused policy modules and concern hooks without changing playback behavior.
- Restructured the Spotify import service into focused matching, preview, lifecycle, playlist-building, job-management, and pending-track modules without changing its public contract or import behavior. (#485)
- Restructured the authentication routes into per-concern modules without changing the `/api/auth` contract.
- Restructured the Subsonic-compatible routes into per-domain modules without changing the `/rest` contract.
- Restructured the Discover Weekly service into focused generation, recommendation, batch-lifecycle, persistence, and cleanup modules without changing its public contract.
- Documentation drift sweep: corrected environment/deployment/API references across the docs tree and refreshed the route, feature, and test indexes.
- Audiobook detail loads now serve validated sections and metadata from the local cache instead of fetching Audiobookshelf live. Sections are computed during sync when expanded Audiobookshelf data is available and backfilled lazily on first view for books synced before this change or from minified library listings. The retained `numChapters` column is superseded and no longer refreshed.

### Fixed

- Guarded every Python sidecar against Docker interpreter and uv lock-target
  drift, and documented the TensorFlow 2.15 wheel ceiling that keeps the
  Essentia analyzer on Python 3.11. (#494)
- Fixed broken audiobook navigation for books whose sparse or malformed Audiobookshelf chapter markers do not cover the runtime. Valid multi-file durations now produce named parts, while navigation stays hidden when the current single-file stream proxy cannot play those seek targets. (#487)
- Fixed multi-file audiobooks so playback continues past the first file and seeking works across file boundaries. (#495)
- Fixed broken audiobook navigation for books whose sparse or malformed Audiobookshelf chapter markers do not cover the runtime. Valid multi-file durations now produce named parts. (#487)
- Rate limits for security-sensitive endpoints are now enforced across backend
  replicas and survive backend restarts, while requests degrade open on Redis
  outages instead of failing or hanging. (#489)
- Reaped dead-peer HTTP connections with TCP keepalive, made origin keep-alive
  timeouts reverse-proxy safe, and kept Node's zero idle timeout so paused or
  backpressured streams remain unaffected. (#487)

### Removed

- Retired cookie-session authentication and its Redis store. JWT, API-key,
  Subsonic, and federation transports are unchanged; `SESSION_SECRET` remains
  required as the JWT signing fallback. (#491)
- Removed the never-documented `/api/spotify` endpoints, unused Spotify
  credential settings fields, and unused Link Device settings section. Spotify
  playlist imports through the generic `/api/import` flow are unaffected. (#484)

### Security

- Added a per-request nonce Content Security Policy to every Next-served page, including share pages and PWA navigations. The policy starts in report-only mode and can be enforced with `CSP_ENFORCE=true`; optimized SVG responses retain a separate script-blocking sandbox. (#486)
- Removed the ambient cookie credential surface from backend API
  authentication. (#491)
- Startup administrator password resets now invalidate outstanding access and
  refresh JWTs and clear the dedicated Subsonic password. (#491)

## [2.1.0] - 2026-08-16

### Added

- Added OIDC/SSO login with explicit `(provider, sub)` account links,
  local-password confirmation for email-hinted links, invite-gated account
  provisioning by default, and `OIDC_WEB_BASE_URL` support for same-site web/API
  origins on sibling subdomains or different ports.
- Added revocable `ssap_` app passwords for OpenSubsonic password and token
  authentication. Each secret is encrypted at rest and shown once.
- Added `LOCAL_LOGIN_ENABLED` so operators can hide local login after they
  verify OIDC. Startup rejects configurations that disable every login method.
- Added administrator visibility for SSO-linked and OIDC-only users.
- Added opt-in federated library sharing, disabled by default with
  `FEDERATION_ENABLED=false`:
    - Host instances expose a read-only `/api/federation/v1` manifest, catalog,
      delta, cover, and Range-streaming API through scoped, HMAC-protected peer
      credentials, short-lived pairing codes, and administrator lifecycle
      controls.
    - Consumer instances link peers, run bounded catalog sync and health jobs,
      materialize peer music with local-wins identity deduplication, and proxy
      covers and streams without exposing encrypted outbound tokens to browsers.
      `FEDERATION_SYNC_INTERVAL_MINUTES` controls sync scheduling (default `15`).
      Deleting a peer also permanently removes its mirrored catalog and any
      playlist items that reference those mirrored tracks.
    - Library, search, artist, album, playlist, queue, and now-playing surfaces
      show peer provenance, source filters, and offline state. Deduplicated peer
      copies stay hidden while the matching local track wins.
    - Federated tracks now participate in mixes, radio, recommendations,
      discovery, vibe/similarity, mood buckets, shuffle, Listen Together,
      metadata-based lyrics lookup, and Subsonic metadata/playlists/playback.
      Local-wins deduplication suppresses peer twins while their local winner is
      active. File analysis/enrichment, imports, acquisition/offline downloads,
      share links, and denormalized artist counts remain local-only.
    - Catalog sync carries optional analyzer feature columns with bounded wire
      validation. Complete non-Range peer streams use the consumer's existing
      transcode cache with concurrent-fill coalescing; Range misses pass through
      without partial caching, and audio-hash changes or peer deletion remove
      cached rows and files.
    - Federation-aware deletion cleanup writes track, album, and artist
      tombstones transactionally.
      `FEDERATION_TOMBSTONE_RETENTION_DAYS` controls retention (default `90`;
      minimum `3`).
    - Federation peers can now link bidirectionally as one `BOTH` row. Reciprocal
      pairing uses bounded callbacks and degrades to a working one-directional
      link with a warning when the callback fails. Inbound authentication and
      outbound health now have independent statuses. (#479)
    - Federation now includes podcast catalog listings and full audiobook
      mirrors. Podcast feeds remain native subscriptions and episodes are not
      mirrored. Federated audiobooks support list, detail, search, cover, Range
      streaming, and local progress without requiring Audiobookshelf on the
      consumer. The double proxy inherits the existing Audiobookshelf
      `media.tracks[0]` single-track limitation. Closes #477.
    - Federation peers now have per-peer duplicate visibility and nullable host
      stream caps. Distributed concurrent-stream admission returns typed `429`
      responses with retry guidance, bandwidth caps pace track and audiobook
      streams, and administrators can keyset-page and pin link/unlink dedup
      decisions or reset them to automatic matching. Closes #476.
- Removed library tracks are now retained for automatic revival when their
  files return. `TRACK_REMOVAL_RETENTION_DAYS` configures the retention window
  before the daily purge permanently deletes them (default `90`; `0` purges
  on the next cycle).
- Tracks now store tag-invariant audio hashes, MusicBrainz recording IDs, and
  ISRCs for durable identity matching. New and changed files populate these
  keys during scans, while a bounded resumable worker backfills existing
  libraries automatically.
- The dedicated backend worker image now bundles ffmpeg so scans and the
  audio-hash backfill can compute durable track identity hashes.
- The audio-hash backfill now also populates recording MBID and ISRC tag keys
  for existing unchanged tracks.
- Library Health now distinguishes and counts removed tracks that are pending
  retention purge, shows the configured retention window, and explains that a
  rescan restores a track when its file returns.
- The enrichment failures modal now provides confirmed, tab-specific “Retry
  all” actions for Audio Analysis and Vibe Embeddings failures.

### Changed

- Hardened OIDC and app-password credential mutations with interactive-auth
  checks, race-safe PostgreSQL advisory locks, secure `__Host-` flow cookies,
  and complete bounded app-password authentication scans.
- Administrator role editing now warns when OIDC role management can overwrite
  a linked user's manual role change at their next SSO login.
- Discover Weekly now rotates play-weighted seed artists deterministically each
  user-week and decays scores for artists featured in up to three of the prior
  six weeks.
- Subsonic `getRandomSongs` now uses artist-diversity weighted sampling, then
  tops up from remaining candidates to preserve the requested response size.
- Score-ranked discovery and artist-radio selection now share the common artist
  cap primitive. Narrow artist-radio pools respect the hard artist-share ceiling
  and may return fewer tracks instead of using an uncapped refill.
- Federated audiobook mirror IDs now use the Node.js `randomUUID()` standard
  library API; the direct `@paralleldrive/cuid2` dependency was removed.
- Federation sync now batches per-page identity and local dedup reads, limits
  incremental artist-count recomputation to touched artists, and persists a
  full-sync page cursor. Resumed full syncs perform a fresh catalog-ID pass
  before cleanup so they converge with uninterrupted syncs. (#478)
- Search queries are now limited to 500 characters. Undeclared query
  parameters remain ignored for compatibility with existing callers.
- Library orphan cleanup deletes at most 10,000 albums and 10,000 artists per
  pass to bound each purge cycle.
- Soft-removed tracks retained for recovery no longer seed mixes, radio, or
  recommendations through play or like history.
- Library scans now soft-remove missing tracks instead of cascading immediate
  deletion. Same-path returns and cross-scan moves revive the original track
  row, including its playlists, likes, history, and analysis metadata.
- Library scans now preserve track IDs, playlists, likes, play history, and
  existing analysis when files move, rename, or are retagged. Replacing audio
  at the same path or matching a moved quality upgrade re-queues audio and
  vibe analysis and invalidates embeddings and transcoded cache files.
- Removed playlist items now use a muted, greyed treatment with a restore-file
  tooltip, while other unavailable-provider items keep their existing warning
  treatment.

### Fixed

- OIDC browser flows now bind callback and one-time hand-off tokens to the
  initiating browser, count redirect responses against rate limits, serialize
  role demotion and identity unlink guards, enforce one identity per provider
  for each user, and preserve the original ten-minute expiry across link and
  invite retries.
- Federation pairing now denies reciprocal library sharing by default. The
  consumer sends callback credentials and upgrades to `BOTH` only when an
  administrator explicitly selects bidirectional sharing.
- Federated stream cache fills now accept only complete status-200 responses,
  bypass known oversized responses, enforce a remaining-capacity byte ceiling
  for unknown lengths, remove partial files after overflow or write failure,
  and retry capacity overflows as uncached streams.
- Subsonic playlist listing and item reads again include visible playlist
  tracks from discovery albums while retaining federated local-wins dedup
  suppression.
- Federation deltas now detect artist and album changes through maintained
  update timestamps, recover missing parent rows directly, reject expired
  cursors with a full resync, and anchor initial cursors to host time.
- Federation sync now rechecks deduplication when a matching local file arrives,
  reveals peer copies whose local winner was soft-removed, retries bounded jobs,
  and queues one follow-up when “sync now” overlaps an active run.
- Federation peer calls now cap JSON responses, release rejected stream bodies,
  preserve inbound status during credential rotation, reject duplicate links,
  and avoid logging failed offline plays.
- Soft-removed library tracks are now excluded from library, search, radio,
  recommendation, streaming, Subsonic, sharing, import-matching, and offline
  read surfaces. Playlists and play history retain removed entries as
  unplayable records, while Subsonic playlists omit them.
- Continue Listening and social now-listening no longer expose missing or
  soft-removed local tracks retained for possible revival.
- Background audio-analysis and vibe-embedding producers now use bounded,
  deduplicated Redis admission and leave queued tracks pending until an
  analyzer claims them. Queue wait time no longer consumes the processing
  timeout or creates false stale-processing failures during large library
  imports.
- Retrying all failed analyzer work now resets retry budgets and lets the
  bounded background producer drain the backlog instead of enqueueing every
  failed track at once. Selected vibe failures can also be retried correctly.
- Backend track-mapping reconciliation now reuses a normalized local-library
  index, yields between mapping attempts, and enforces configurable per-run
  row and time limits. The scheduler persists its continuation cursor in Redis
  so bounded runs advance across larger backlogs. Large unmatched backlogs no
  longer block worker readiness probes or Bull lock renewal indefinitely.

## [2.0.2] - 2026-08-13

### Added

### Changed

### Fixed

- M3U playlist import previews no longer fail with a 15-second timeout on
  large libraries. The frontend now gives the M3U preview the same 60-second
  window as URL imports. The backend now matches entries against a prebuilt
  library index instead of re-sorting and re-normalizing every library track
  for each playlist entry, so previews complete in a fraction of the old
  time.

## [2.0.1] - 2026-08-13

### Added

### Changed

### Fixed

- The CLAP analyzer image now ships `pgrep` so the Helm chart's default liveness and readiness probes work (#448).

## [2.0.0] - 2026-08-12

### Added

- Added an opt-in `SECRETS_DB_ONLY` flag (default `false`). When enabled, integration secrets (Last.fm, Fanart.tv, Lidarr, OpenAI, Deezer, Audiobookshelf API keys) are read exclusively from encrypted system settings — the `.env` fallback for those keys is ignored and the settings-driven `.env` sync omits them. Startup fails fast if the settings layer is not readable before services start. Default behavior is unchanged.
- Added repo-wide Prettier and EditorConfig conventions, applied through
  mechanical per-package formatting commits. The six formatting-only commits
  are excluded from blame through `.git-blame-ignore-revs`.
- Added a blocking Python quality gate for Ruff lint/format checks and mypy
  analysis across all four sidecars.

- CI visibility now includes a `Python Sidecar Tests` matrix job in
  `quality-visibility.yml`, running the `pytest` suites for all four sidecars
  (tidal-downloader, ytmusic-streamer, audio-analyzer, and audio-analyzer-clap),
  including their internal-auth and security coverage, on every pull request.
  A new root `npm run verify:python` command runs the four suites locally, and
  both analyzer sidecars now have dedicated `requirements-test.txt` manifests.

### Changed

- API-key settings now show each key's expiry date with expired and
  expiring-soon badges, while API-key, linked-device, and two-factor setup
  actions surface interactive-session step-up failures inline.
- Consolidated component network calls behind the frontend API layer and added
  a boundary ratchet that prevents new direct `fetch()` calls in frontend app,
  component, and feature modules.
- Mypy now runs in strict mode with enumerated, justified per-module exceptions;
  tidal-downloader and ytmusic-streamer are fully strict, including their tests.
- Consolidated environment configuration reads into the backend config module
  for 20 more production files; the config-boundary allowlist shrank from 39
  files to 19.
- Frontend TypeScript now compiles under strict mode.
- Renamed playback telemetry so log names match their emitters:
  `player.howler_startup` → `player.engine_startup`;
  `route.client.signal` / `[SegmentedStreaming.Trace]` →
  `playback.client.signal` / `[Playback.Trace]` for client signals; and
  `[SegmentedStreaming][Metric] client.signal` →
  `[Playback.Metric] client.signal`, with client-ingestion errors moving from
  the `[SegmentedStreaming]` scope to `[Playback]`. Genuinely segmented
  manifest, segment, session, and DASH lifecycle telemetry keeps its existing
  names.
- Split the library routes into named, per-resource sub-routers while preserving
  the `/api/library` mount surface and registration order, completing #124.
- Extracted the library route helpers into typed utility modules as the first
  stage of the `library.ts` decomposition (#124); behavior is unchanged.
- Retained the Python 3.11 Essentia analyzer platform matrix after reevaluating
  current PyPI artifacts: `essentia-tensorflow` 2.1b6.dev1389 remains the newest
  CPython 3.11 manylinux x86-64 build, while 2.1b6.dev1438 is CPython 3.14-only.
  Documented its embedded TensorFlow C 2.5.0 runtime separately from the locked
  TensorFlow 2.15.1 Python package and established a deterministic MusiCNN model
  load/inference baseline without changing analyzer or AIO dependency locks.
- The Rediscover daily mix now builds its candidates from a bounded, indexed
  pool (overplayed tracks excluded via a grouped play query, then a capped track
  fetch) instead of loading and counting plays for the entire track library on
  every cache miss.
- The Subsonic `getPlaylists` endpoint now computes playlist durations with a
  single query over playlist items instead of one aggregate query per playlist,
  removing an unbounded N+1 fan-out that could saturate the database connection
  pool for users with many playlists.
- Promoted the segmented-streaming session service's identity-guarded
  keyed-singleflight into a shared backend helper and rethreaded transcode
  caching, vibe calibration, and both the YouTube Music and TIDAL OAuth-restore
  paths onto it, unifying the short-TTL negative-cache policy for OAuth restores
  and bounding the YouTube Music library limit params.
- Widened the route-error leak ratchet to catch `String(err)`, bare `${err}`,
  `.toString()`, `.name`, `JSON.stringify(err)`, plural `.errors`, and Axios
  `.response.data` interpolation idioms outside logger calls.
- The ytmusic-streamer auth endpoints (`/auth/restore`, `/auth/clear`, and the
  device-code poll success path) now offload credential-file writes and removals
  to the asyncio thread pool, matching the sidecar's established
  `asyncio.to_thread` pattern for blocking work.
- Replaced the three source-scraping `audioAnalyzer*Contract` Jest suites with
  behavioral pytest coverage in `services/audio-analyzer/tests/` for queue claim
  alignment, process-pool crash recovery, stale-failure resolution, and
  TensorFlow-free model loading, plus a producer-side pre-claim assertion in the
  unified-enrichment Jest suite.

- Renamed the backend RSS parser service file to
  `backend/src/services/rssParser.ts` to match the repo-wide camelCase service
  naming convention; imports, tests, and the service index were updated with no
  behavior change.
- Route error responses for Soulseek direct download, enrichment metadata 404s,
  downloads interactive releases, and the YouTube age-restriction case now use
  the canonical single-field `{ error }` envelope; the secondary `message` key
  is removed from those error bodies (the frontend keys on `error`), and the
  admin clear-Lidarr-queue response now reports an error count instead of
  echoing raw Lidarr error strings.
- Browse, discover, and releases routes now share one bounded-integer query
  parser; `limit` and day-range query params are clamped to safe maximums
  (limit <= 100, day ranges <= 365) instead of accepting unbounded values.
- Worker, background-processor, file-logger, middleware, and remaining frontend
  logging now uses the shared scoped `logger.child` helpers instead of ad-hoc
  `[bracket-tag]` message prefixes, so log scope is a structured field across
  tiers.
- Documented every CI gate in the AGENTS.md CI-gates table (adding the Python
  Quality, Enforcement Gates, and Backend/Frontend Typecheck jobs) and added a
  `verify:ci` npm script that reproduces all gates locally, including the Python
  ruff/mypy and sidecar-pytest gates that `npm run verify` omits.
- Lowered the enforced frontend ESLint warning budget from 244 to 183 and made
  timer-dependent frontend tests deterministic instead of waiting on real-time
  sleeps.
- Made the hardcoded-hex baseline (130), per-file route-error canonicalization
  baselines, OpenAPI route synchronization, and repository-wide Prettier/Ruff
  format checks blocking CI enforcement gates.

- **Frontend audio orchestrator decomposition (first increment).** The
  `AudioPlaybackOrchestrator` no longer reads the deprecated composite
  `useAudioPlayback()` context; its body now subscribes only to
  `usePlaybackStatus()`. The high-frequency playback-clock subscription is
  isolated into a new focused child component,
  `components/player/PlaybackProgressSnapshot`, which owns the
  `usePlaybackProgress()` read and keeps the orchestrator's trusted
  position/track-id snapshot refs in sync. As a result the orchestrator body no
  longer re-renders on every clock tick. Playback behavior is unchanged
  (verified by the existing orchestrator component suite plus a new render-count
  regression test).
- Frontend soundspan colors now have a centralized Tailwind v4 CSS-first
  `@theme` palette, with synchronized TypeScript tokens and contrast guards for
  accessible text and settings focus indicators.
- **Accessibility:** Raised low-contrast gray body text to the WCAG-AA gray-400
  floor, gave settings inputs a visible (>=3:1) brand focus ring, and added a
  ratchet guard against new hardcoded arbitrary-hex Tailwind classes.
- **Backend route-monolith decomposition (library, internal refactor).** The
  oversized `backend/src/routes/library.ts` (~8.3k lines) now delegates its
  service-shaped helper clusters to focused, individually testable modules under
  `backend/src/services/`: `libraryTrackPreferences.ts` (thumbs-up/down
  persistence, preference score maps, and response formatting),
  `libraryRadioBuilder.ts` (seeded multi-track radio building and artist-diversity
  selection), and `nativeCoverHealing.ts` (native album-cover path resolution and
  provider-chain cover healing). These are byte-for-byte pure moves — no route
  paths, methods, middleware, request/response shapes, status codes, or log
  messages change. A new characterization test
  (`backend/src/routes/__tests__/libraryRouteTable.test.ts`) snapshots the
  library router's path+method+middleware surface to guard the refactor, and the
  existing `apiEntrypointRuntime` mount-contract test continues to pass unchanged.
- **Frontend API client split into cohesive domain modules.** The 3,700-line
  single-class `frontend/lib/api.ts` monolith is decomposed into an abstract
  `ApiClientCore` (`frontend/lib/api/core.ts`, holding the token/URL/`request`
  plumbing) plus per-domain mixin modules under `frontend/lib/api/` (library,
  playlists, media, recommendations, plays, settings, connectors, auth,
  downloads, imports, discover, notifications, audiobooks, podcasts, soulseek,
  enrichment, metadata, vibe, ytmusic, youtube, tidal, listen-groups). `api.ts`
  is now a thin facade (~390 lines) that composes the mixins, re-exports the
  shared response types, and exports the `api` singleton, so every consumer
  keeps calling `api.<method>()` unchanged. No behavior, endpoint, or signature
  changes. A characterization test pins the public method surface. The
  `useJobStatus` hook's job-failure value is now typed at the boundary
  (`getScanStatus` returns `result` as `Record<string, unknown>` instead of the
  `any` alias) and narrowed to a string via a tested `resolveJobFailureMessage`
  helper before reaching `onError(string)`.
- **Backend error-response canonicalization (developer-facing standard + first
  exemplars).** The canonical route error contract is now documented in
  `backend/src/routes/README.md`: async handlers wrap in `asyncHandler`,
  deliberate client errors use `sendRouteError(res, status, message)`, and
  unexpected/internal failures are logged once and returned via
  `sendInternalRouteError` (or a thrown `AppError`) so every error body is the
  single-field `{ "error": string }` envelope (`AppError` additionally carries
  `code`/`category`). `routes/vibe.ts` and `routes/notifications.ts` are
  retrofitted as the reference exemplars, and `routes/vibeJourneyRequest.ts` now
  validates with `zod` instead of a bespoke helper pattern. Status codes and
  error messages are unchanged except for the two client-visible field removals
  noted below. A ratcheting CI check
  (`npm run check:error-canon`,
  `scripts/ci/check-route-error-canon.mjs`) freezes the current per-file count of
  ad-hoc `res.status(500).json(...)` literals and fails the build if any route
  file introduces new ones — canonicalize a route and lower its baseline; new
  route files start at a baseline of zero.
- **Minor API change (self-consumed vibe endpoints):** two error responses drop
  their secondary `message` field to conform to the `{ error }` envelope —
  `GET /api/vibe/similar/:trackId` (404 "No similar tracks found") and
  `POST /api/vibe/search` (504 "Text embedding service unavailable"). The
  `error` string and HTTP status are unchanged; the frontend reads only `error`,
  so no client action is required.

- Frontend playback context split for playback re-render hygiene: the single
  `AudioPlaybackContext` is now served as two contexts by the same
  `AudioPlaybackProvider` — a high-frequency progress context (`currentTime`,
  read via the new `usePlaybackProgress()` hook) and a low-frequency status
  context (`isPlaying`, `duration`, `streamProfile`, seek/buffer flags, and all
  setters, read via the new `usePlaybackStatus()` hook). Status-only consumers
  (the album/playlist/discover pages, `LibraryTracksList`, and the playback
  quality badge) were migrated to `usePlaybackStatus()` so they no longer
  re-render on every ~1 Hz clock tick during playback. `useAudioPlayback()` is
  retained unchanged as a deprecated composite (same shape, same referential
  stability, same out-of-provider error) for the remaining consumers; no
  playback behavior changed. Prefer the two granular hooks going forward.
- The artist page's Start Radio action now uses the in-app confirmation dialog
  before adding tracks to a Listen Together group's shared queue, instead of the
  native browser confirmation prompt.
- Discover settings now uses the in-app confirmation dialog when clearing the
  Discovery playlist instead of the native browser confirmation prompt.
- Removed seven unused frontend API client methods (`testNzbget`,
  `testQbittorrent`, `testListenNotes`, `testDeezer`, `trackPlayback`,
  `getPodcastEpisode`, and `getSlskdDownloads`) that targeted non-existent
  backend routes. The onboarding page now checks status through the shared API
  boundary (`api.getOnboardingStatus`) instead of calling `fetch` directly.
- Enrichment `GET /api/enrichment/status` now returns a complete zeroed
  `EnrichmentState` when idle instead of a partial object, and the frontend
  `enrichmentApi.getStatus` return type is now non-null.
- Media-source contract: the hand-copied `local`/`tidal`/`youtube`/`youtube-direct`
  source unions scattered across the frontend and backend now derive from
  `CanonicalMediaSource` in `@soundspan/media-metadata-contract` instead of being
  re-typed by hand. Two documented derived types were added —
  `RemoteMediaSource` (`Exclude<CanonicalMediaSource, "local">`, for stream-source
  hints) and `ResolvedMediaSource` (`Exclude<CanonicalMediaSource, "youtube-direct">`,
  for resolved/origin sources, since `youtube-direct` is a container variant of
  `youtube` and never an independent resolution target) — and every exported symbol
  in the contract package is now documented. No allowed string value changed and
  there is no runtime behavior change; this only removes drift risk between the
  copies. Consumers updated: `trackRef.ts`, `audio-state-context.tsx`,
  `listen-together-socket.ts`, `api.ts` (annotations only), `listenTogetherManager.ts`,
  `listenTogetherResolution.ts`, and `playlistImportService.ts`.
- Helm chart: the individual-mode audio-analyzer and CLAP-analyzer Deployments
  now have liveness/readiness probes (exec `pgrep`, mirroring the compose
  healthcheck), closing the compose/chart probe-parity gap. Both are
  configurable via `audioAnalyzer.livenessProbe`/`readinessProbe` and the CLAP
  equivalents (set to `null` to disable).
- Helm chart: `aio.gpu.enabled`, `audioAnalyzer.gpu.enabled`, and
  `audioAnalyzerClap.gpu.enabled` are now wired — previously no-ops. When
  enabled they add an `nvidia.com/gpu: <gpu.count>` resource limit (default 1)
  and an optional pod `runtimeClassName` (`gpu.runtimeClassName`) for clusters
  requiring a non-default GPU runtime. Requires the NVIDIA device plugin.
- Helm chart: the AIO default memory request/limit was raised from `1Gi`/`4Gi`
  to `2Gi`/`8Gi`. The AIO image bundles the backend, frontend, Postgres, Redis,
  and (by default) the Essentia + CLAP analyzers in one container, whose models
  alone peak well above the old 4Gi ceiling.
- Helm chart: the frontend pod now runs as UID/GID `1001` (the published image's
  `nextjs` user) via a `frontend.podSecurityContext` override merged over the
  chart-wide `1000`, fixing the UID/file-ownership mismatch until the image is
  realigned.
- Frontend (refactor slice P25, frontend-dedup): mechanical duplication
  collapse across the frontend, no user-visible behavior change.
    - YouTube Music account linking (`YouTubeMusicSection`) now uses the shared
      `useDeviceAuthPolling` hook instead of a third hand-rolled device-code
      polling/expiry/countdown state machine, matching the Tidal sections. This
      inherits the hook's bounded, race-safe polling, tracked timers with
      deterministic cleanup, and generation-guarded cancellation.
    - Extracted the duplicated device-code linking UI shared by the TIDAL and
      YouTube Music settings sections into one presentational component
      (`features/settings/components/ui/DeviceAuthLinkPanel`).
    - Extracted the copy-pasted Explore media card (square thumbnail + title +
      subtitle) into a shared `features/explore/components/BrowseCard`, adopted by
      the featured-shelves and mixes sections for both TIDAL and YouTube Music.
    - Consolidated nine local time/duration re-implementations onto
      `utils/formatTime`, adding a documented `formatRelativeTime` helper for the
      activity tabs (History, Notifications, Active Downloads).
    - Replaced index-based React keys with stable content-derived keys in
      `PreviewEpisodes` and `SyncedLyrics`.
- Backend: began consolidating scattered `process.env` reads behind the
  `backend/src/config.ts` boundary mandated by `AGENTS.md`. Added typed config
  sections (`jwtSecret`, `docsPublic`, `adminResetPassword`,
  `settingsDecryptFailClosed`, `ytmusicRegion`, `tidal`, `listenTogether`,
  `readiness`, `segmentedStreaming`, and an `audiobookshelf` getter) and migrated
  the streaming services (Tidal download/streaming sidecar URL and decrypt-fail-
  closed flag), the segmented-streaming session-token secret, the Audiobookshelf
  env fallback, and the API docs-public/admin-reset entrypoint gates to read from
  it. The segmented session token, `middleware/auth`, and these services now share
  the single `config.jwtSecret` derivation (`JWT_SECRET` else `SESSION_SECRET`)
  instead of re-deriving it independently. A new backend guard test enforces the
  boundary as a ratchet: only `config.ts`/`config/**` may read `process.env`
  (build-metadata `npm_package_version` excepted); every other reader must stay on
  an allowlist that can only shrink. No runtime behavior changed. Remaining
  subsystems (segmented-streaming, Listen Together socket, dependency-readiness,
  browse, and the `BACKEND_PROCESS_ROLE`/`worker.ts` split) remain on the
  allowlist and are tracked for follow-up migration.
- Backend: fixed a dead `config.audiobookshelf` block that read the unused
  `AUDIOBOOKSHELF_TOKEN` variable instead of the `AUDIOBOOKSHELF_API_KEY` the live
  Audiobookshelf service actually consumes; `AUDIOBOOKSHELF_TOKEN` (never read by
  any code path) is removed from the environment-variable reference.
- Digest-pinned all base images by `@sha256:` alongside their existing tags:
  the backend, frontend, tidal-downloader, ytmusic-streamer, and
  audio-analyzer-clap Dockerfiles plus the pgvector/redis images in
  `docker-compose.yml` and `docker-bake.json`. Dependabot's Docker ecosystem
  keeps the pins fresh.
- **BREAKING (frontend image runtime UID changed 1001 -> 1000):** the frontend
  production image now runs as the base Node image's built-in `node` user
  (UID/GID 1000), matching the chart's `runAsUser: 1000`. Existing `.next/cache`
  or other frontend volumes owned by UID 1001 must be re-chowned to 1000 (or
  recreated). See `docs/UPGRADING.md`.
- The backend `api-runtime` image now ships compiled JavaScript
  (`node dist/index.js`) with pruned production dependencies instead of the full
  development tree plus `tsx`; the entrypoint still runs
  `npx prisma migrate deploy` via a locally reinstalled Prisma CLI.
- Backend and frontend runtime artifacts now use `COPY --chown` instead of a
  duplicated recursive `chown -R /app` layer.
- Docs/contract sync (refactor slice): `AGENTS.md` now scopes the "no raw SQL"
  rule to the three query classes Prisma cannot express (pgvector similarity/ANN,
  PostgreSQL full-text search, and row/advisory locking) with a parameterized-only
  constraint, records that the Subsonic `/rest` surface is contract-documented in
  `docs/OPENSUBSONIC_COMPATIBILITY.md` instead of per-endpoint OpenAPI, documents
  the `logger.child` scope and file naming/placement conventions, deprecates the
  source-scraping `*Contract` test pattern, and indexes the `components/vibe`
  location as a recognized (owner-decision-pending) exception in
  `frontend/features/README.md`. The two trivially-expressible profile-picture
  presence checks in `routes/settings.ts` (`$queryRaw COUNT(*)` → `prisma.user.count`)
  and `routes/social.ts` (two `$queryRaw SELECT id` → `prisma.user.findMany`) were
  migrated to Prisma with no behavior change (the profile-picture blob is still not
  loaded).
- Backend: introduced a single consolidated, typed Lidarr HTTP client
  (`backend/src/services/lidarr/lidarrHttpClient.ts`) as the standard boundary
  for outbound Lidarr calls. It wraps one reusable axios instance with bounded
  reliability the previous scattered call-sites lacked: a consistent request
  timeout, capped exponential-backoff retries (idempotent methods and classified
  transient failures only — 408/425/429/5xx/network/timeout; `POST` is not
  retried unless explicitly opted in; `Retry-After` is honored and capped), a
  concurrency limiter, a typed `LidarrHttpError` (status/method/path/attempts/
  isTransient) that never leaks the API key or host, connection resolution from
  system settings with `.env` fallback and URL validation, and the shared
  logger. The discovery album-lifecycle deletion path now routes through this
  client; remaining Lidarr consumers (the `lidarr.ts` queue/history helper
  functions, `downloadQueue`, `simpleDownloadManager`, `discoverWeekly`, and the
  discover/system-settings/onboarding routes) will be migrated onto it
  incrementally to keep each change no-regression.
- AIO analyzer tuning from `aio.env` is now passed through to the MusicCNN and
  CLAP runtimes instead of being dropped or overwritten by supervisord defaults.
- AIO image build/startup hygiene: apt update/install steps are consolidated,
  and the redundant frontend `sleep 10` startup delay is removed.
- Removed the non-functional `HF_TOKEN` BuildKit secret path from the AIO and
  CLAP image builds; the public model download remains SHA-256 verified.
- Backend: moved six `@types/*` packages from production dependencies to
  devDependencies and removed `@types/speakeasy`, slimming the pruned worker
  image's production `node_modules`.
- Frontend: removed the deprecated `@types/dompurify` stub; `dompurify` 3.x and
  later ship their own type definitions.
- Backend: the 13 curated daily "vibe" mixes (Sad Girl Sundays, Main Character
  Energy, Villain Era, 3AM Thoughts, Hot Girl Walk, Rage Cleaning, Golden Hour,
  Shower Karaoke, In My Feelings, Midnight Drive, Romanticize Your Life, That
  Girl Era, Unhinged) are now data-driven: their filters, names, descriptions,
  colors, pool sizes, and weekday gates live in a single declarative catalog
  (`backend/src/services/curatedVibeMixDefinitions.ts`) consumed by one shared
  generator, replacing ~13 near-identical hardcoded methods (net −433 lines in
  `programmaticPlaylists.ts`). Behavior, mix ids/types, and the public
  `generate*` method surface are unchanged; artist-diversity selection is
  preserved.
- Audio analyzer batch-timeout retry semantics (analyzer reliability slice):
  when an analysis batch hits `BATCH_ANALYSIS_TIMEOUT_SECONDS`, tracks that
  never started running are now re-queued as `pending` WITHOUT consuming any
  retry budget, and tracks that were genuinely in flight fail non-permanently
  (consuming exactly one retry unit, retried up to `MAX_RETRIES`). Previously
  every unfinished track in a timed-out batch was failed permanently — a single
  slow batch could silently and irreversibly shrink the analyzed library.
  Results that completed just as the timeout fired are now drained and saved
  instead of being dropped.

### Fixed

- The release-notes generator now supports the Accessibility changelog section.
- The all-in-one image builds again by copying the Prisma config's database-URL
  helper into every stage that runs the Prisma CLI, with a static CI guard
  covering both backend Dockerfiles.
- Compose deployments now construct `DATABASE_URL` from `POSTGRES_*`
  components in-app with percent-encoded credentials, so passwords containing
  URL-reserved characters work; explicit `DATABASE_URL` still wins.
- Queue auto-advance no longer pauses itself right after the next track starts:
  the ready-state transition no longer erases the advance's play intent, the
  deferred-play path re-asserts it explicitly, and load/play-intent decisions
  are now visible in server telemetry.
- Queue auto-advance now recovers when the browser blocks the next track's
  playback start in a background or unfocused window, using bounded automatic
  retries plus a retry on window focus, with blocked and recovery-attempt states
  visible in server telemetry.
- Admin “Test connection” failures for Audiobookshelf, Fanart.tv, Last.fm,
  Soulseek, Spotify, and TIDAL no longer log the user out: upstream credential
  failures now return 502 instead of 401, and the web client only treats
  explicitly marked authentication responses as session expiry.
- Queue auto-advance no longer stalls at track boundaries: engine listeners
  remain attached across playback state changes so end events cannot be dropped,
  a one-shot watchdog advances tracks if an end event is ever lost, and
  end-handling telemetry is now visible server-side.
- Cover art (browse thumbnails, native library covers, podcast/audiobook covers)
  and segmented-streaming files no longer return 404 when the configured cache
  path contains a dot-segment directory such as `/music/.soundspan`.
- Fixed the native audio engine treating the browser's spec-mandated
  end-of-stream pause as unexpected, which intermittently froze queue
  auto-advance at track boundaries, especially in hidden tabs; the Howler path
  is unaffected.
- Podcast cover-art fetches are size-bounded to prevent resource exhaustion
  (#369).
- Playlist reorder rejects duplicate-amplified database transactions (#366).
- OAuth logout is fenced against an in-flight lazy credential restore for TIDAL
  and YouTube Music (#371).
- Published OpenAPI marks anonymous operations and documents the login response
  shapes (#370).
- Soulseek UI search has bounded admission, rate limits, and session/result caps
  (#376).

- Podcast feeds and enclosures are size-bounded to prevent authenticated
  resource exhaustion (#352).
- YouTube Music metadata extraction is bounded by an overall deadline and a
  socket timeout so stalled extractions cannot retain worker threads (#355).
- Expired TIDAL stream manifests are evicted from a bounded LRU cache instead of
  accumulating indefinitely (#354).
- Audiobook cover-art fetch failures now cancel the upstream response body,
  preventing connection-pool exhaustion (#357).
- Helm: the AIO deployment consumes chart-managed internal and PostgreSQL
  secrets, analyzer deployments omit unused PostgreSQL keys under an external
  DATABASE_URL, and application images support opt-in digest pinning (#358).
- Build tooling (contract TypeScript, analyzer pip) is pinned instead of
  resolved live at build time (#359).
- Generic import jobs run durably on the worker queue with startup recovery and
  deduplication instead of an API-local timer (#361).
- The queue-cleaner maintenance loop no longer runs inside API replicas; it is
  dispatched as a claimed worker job (#363).
- Published OpenAPI playlist and play schemas document the supported
  remote-media (TIDAL, YouTube, mixed-source itemIds) request contracts (#360).

- Helm: the AIO entrypoint Service now selects only its own component's pods,
  so enabling a streaming sidecar no longer routes app/ingress traffic to the
  internal sidecar port; the chart render check asserts Service selector
  isolation across components. (#348)
- CI now actually runs the Dockerfile digest-pin/hygiene suite and the AIO
  image-hardening pytest suite, which previously existed but were never
  invoked. (#349)
- Audio engines can now re-synthesize a missed end-of-track on tab refocus,
  and Howler's preloaded-track promotion no longer depends on
  background-throttled timers. (#338)
- Listen Together hosts no longer snap back to the start when their own
  ready-gate `play-at` broadcast arrives, cross-resolved queue items preserve
  mid-track position, and event-driven ready reports let backgrounded hosts
  pass the gate promptly. (#340)
- Listen Together ready-gate votes now survive cross-replica snapshot
  rehydration (track changes start when everyone is buffered instead of always
  waiting out the 8s timeout), and the server clamps virtual position to track
  duration with a boundary watchdog so a stalled host can no longer silently
  diverge from guests. (#341)
- Persisted playback snapshots now window the queue around the current position
  instead of truncating to the first 100 items, so restored sessions with large
  queues resume at the real track and keep auto-advancing. (#342)
- Access tokens now refresh proactively before expiry (with a refocus
  catch-up), so long listening sessions no longer bake expired credentials into
  stream URLs and stall at the next track load. (#343)
- The playback error breaker now half-opens after a 60s cooldown, probing one
  advance instead of halting playback permanently until reload. (#344)
- Listen Together followers now estimate client-server clock offset and
  skew-correct their synchronized start positions, so a fast client clock no
  longer clips track intros. (#345)
- Playback no longer permanently stops at track boundaries in background tabs:
  autoplay rejection is no longer treated as a fatal track error, refocusing
  completes a missed advance, and the consecutive-error breaker self-heals on
  return.
- Soulseek: public disconnect() now destroys the client and removes its error listener before dropping the reference, closing a socket/listener leak on reconnect cycles (sibling of #331).
- Promoted the backend LIKE-pattern escaper to the shared
  `backend/src/utils/likePattern.ts` utility and applied it to the multi-seed
  radio builder's genre-expansion fallback, where user-editable `%` and `_`
  characters previously acted as wildcards and could flood the radio queue; all
  genre LIKE sites now use an explicit `ESCAPE '\'` clause.
- Dedicated Redis BLPOP connection is now closed when its initial connect fails,
  instead of leaking a reconnecting client.
- Worker health-check interval is now captured, unref'd, and cleared during
  graceful shutdown.
- Bounded every `/api/library/radio` candidate-pool query (discovery, favorites
  fallback, decade, mood, workout, vibe genre/random fallbacks, and the
  all-library default) with `ORDER BY random() LIMIT` sampling in SQL instead of
  materializing the full matching track-id set into memory, and escaped `%`/`_`
  LIKE wildcards in the genre-radio value so a wildcard query value can no
  longer match the entire library.
- Soulseek forced disconnects now destroy the underlying slsk-client, closing
  its server, listen, and peer sockets, and remove the attached error listener
  before dropping the reference. Previously each search-failure or empty-search
  reconnect cycle orphaned open sockets and EventEmitter listeners in the
  long-running backend.
- Audiobook cover proxy routes now cancel non-success upstream response bodies
  so undici can promptly return their sockets to the connection pool.
- Clamp `GET /api/enrichment/failures` `limit`/`offset` through the shared bounded-int parser so oversized or non-numeric values can no longer trigger whole-table loads or Prisma 500s.
- Podcast background downloads now abort after 2 minutes of stream inactivity,
  preventing leaked file handles/sockets and permanently stuck "already
  downloading" episodes when a host stalls mid-transfer.
- Offloaded the public YouTube Music album, artist, and song browse calls from
  the ytmusic-streamer event loop and bounded them with a
  `YTMUSIC_BROWSE_TIMEOUT` deadline (default: 30 seconds), so a slow or hung
  upstream no longer freezes the sidecar and its health endpoint.
- Bounded the missing-track health-record writes in the scanner and file
  validator so an unavailable music mount no longer fans out one concurrent
  upsert per track and exhausts the worker database pool (hardens the #319
  scan-reconciliation path).

- `GET /api/library/tracks/:id/stream` no longer leaks an
  `AudioStreamingService` eviction timer when streaming fails, and the FFmpeg
  fallback reuses a single service instance.
- `/api/library/recently-listened`, `/api/homepage/genres`, and
  `/api/homepage/top-podcasts` now clamp their `limit` query parameter (invalid
  input falls back to the default), preventing NaN 500s, unbounded database
  reads, and unbounded Redis cache-key cardinality.
- Vibe text search now runs its blocking Redis response wait on a dedicated
  connection, so a slow CLAP sidecar cannot stall the shared Redis client used
  by sessions and caches.
- The CLAP analyzer's PostgreSQL connections now run in autocommit mode, so
  pgvector type registration, liveness checks, and idle-queue polls no longer
  leave sessions `idle in transaction` holding relation locks — previously such
  sessions could block schema migrations needing an `AccessExclusiveLock` on
  `Track`, queueing all later queries behind the migration and exhausting the
  backend connection pools during upgrades. (#224)
- Library scans now reconcile the database with disk: whether or not the
  admin "Allow library deletion" checkbox is enabled, a scanned track that is
  missing from disk is removed from the database, counted in the scan's
  removed total, and orphaned albums and artists are cleaned up. That checkbox
  only prevents deletion of tracks-on-disk via the UI. As a safeguard, a scan
  that finds zero audio files while the database still has tracks (for
  example an unmounted music volume) skips removal and keeps the flag-only
  Library Health behavior
  ([#309](https://github.com/BonzTM/soundspan/issues/309)).
- The ytmusic-streamer playlist endpoint's public-browse and auth-fallback
  paths, and the debug search endpoint, now offload blocking ytmusicapi calls
  to the asyncio thread pool instead of stalling the event loop, and batch
  search now rejects requests with more than 50 queries.
- Clamp `limit` query params on plays, downloads, and listening-state list
  endpoints via the shared bounded-int parser (previously unbounded;
  non-numeric values caused 500s).
- Audiobook cover downloads now cancel non-success response bodies, podcast
  iTunes subscription lookups now use the shared 10-second timeout, and the
  optional Lidarr service image is pinned to a release digest.
- Outbound image fetches (external image proxy and podcast cover cache) now
  cancel undici response bodies on non-success, redirect, and retry paths so
  pooled connections are released promptly instead of waiting for GC.
- TIDAL logout is now authoritative against an in-flight token refresh:
  `/user/auth/clear` serializes with the per-user refresh lock and a refresh
  aborts its re-insert if the session was cleared during its awaited calls, so
  `/user/auth/status` can no longer report authenticated after an explicit logout.
- The discovery generation logger now closes any previously open log stream
  when a new generation starts, fixing a latent file-descriptor leak.
- Subsonic getPlaylists (and the root directory/starred count paths) no longer
  hydrate every playlist item/track/album row (or album-id/track-duration rows)
  just to compute songCount/duration/coverArt — they now use bounded Prisma
  aggregates; response shapes unchanged.
- YT Music sidecar: the stream-URL and search caches (plus the per-user and public YTMusic client maps) are now guarded by locks — concurrent playback/search could previously hit "dictionary changed size during iteration" on the lock-free caches shared across worker threads, surfacing as intermittent 500s on stream extraction and search.
- TIDAL stream proxying now handles upstream stream errors after headers are
  sent instead of crashing the entire backend via an uncaught exception; a
  mid-playback sidecar disconnect now ends only that response.
- TIDAL sidecar: album downloads and browse endpoints no longer block the event
  loop — album metadata/pagination and browse-session creation now run in worker
  threads, keeping streaming, search, and health responsive during large operations.
- Podcast cover downloads now time out after 15 seconds so an unresponsive
  image host can no longer stall the cover-sync loops.
- Fixed the tidal-downloader stream-URL cache race where concurrent mutation
  during invalidation iteration could raise `RuntimeError` and abort
  stream/refresh requests.
- Playlists list endpoint no longer hydrates every track of every visible playlist: it now paginates (limit/offset, clamped) and returns a database-side track count plus a bounded cover-art preview per playlist.
- Remote media proxy streams for Tidal, YouTube, YouTube Music, and artist
  previews now destroy the upstream connection when the client disconnects,
  preventing connection-pool exhaustion during seek and skip operations.
- **Sidecar event-loop offload for OAuth onboarding and search.** The
  `tidal-downloader` (`/auth/device`, `/auth/token`, `/auth/refresh`, `/search`)
  and `ytmusic-streamer` (`/auth/device-code`, `/auth/device-code/poll`) async
  handlers called blocking third-party `tiddl`/`ytmusicapi` methods directly on
  the event loop. During device-code onboarding the poll endpoint runs every few
  seconds, so a blocking call there serialized concurrent onboarding and
  streaming across all users. Each blocking call is now wrapped in
  `asyncio.to_thread`, matching the existing offload pattern already used for the
  per-user refresh path.
- **Sidecar event-loop offload for per-user session restore.** The
  `tidal-downloader` `/user/auth/restore` handler and its `/auth/session`
  verification path called the blocking `tiddl` `get_session()` (and, on the
  expired-token branch, `AuthAPI().refresh_token()`) directly on the event loop,
  stalling all concurrent onboarding and streaming while a single user's
  credentials were restored. These calls are now wrapped in `asyncio.to_thread`,
  completing the Phase-D offload coverage for the sidecar's auth surface.
- Aligned the mypy type-check target (`python_version`) to Python 3.11 to match
  the repo floor (Ruff `py311` and the audio-analyzer `python:3.11-slim` pin), so
  type checks run against the oldest interpreter the sidecars use.
- Frontend Helm pod no longer runs as the stale UID 1001; the chart frontend
  override was removed so the pod inherits the chart-wide UID/GID 1000 pod
  security context, matching the realigned frontend image (`USER node`) and
  fixing `.next/cache` write failures in individual deployment mode.
- Fixed the tidal-downloader cross-thread race where browse-session builds on
  worker threads could mutate `_browse_sessions` during event-loop invalidation
  iteration, aborting session refresh, restore, or logout with `RuntimeError`;
  browse-session caches and per-user auth state are now lock-guarded like the
  stream-URL cache.

- Lidarr queue/history helper HTTP calls are now bounded. The module-level
  `cleanStuckDownloads`, `getRecentCompletedDownloads`, `getQueueCount`,
  `getQueue`, and `isDownloadActive` helpers in `backend/src/services/lidarr.ts`
  previously issued bare `axios` requests with no `timeout`, inheriting axios's
  unbounded default (`0`). Because `QueueCleaner.runCleanup` only reschedules its
  30s reconcile/clean loop after its awaits resolve, a single hung Lidarr call
  could stall the loop indefinitely. Each call now carries an explicit
  `timeout: 30000`, matching the class client on the same module.
- AIO image builds no longer fail while removing the base image's `node` user:
  `userdel` and `groupdel` are now conditional, and existing uid/gid 1000
  holders are renamed and reused instead of failing `groupadd` or `useradd`.
- OpenAPI contract sync: the generated spec (`GET /api/docs.json`, `/api/docs`)
  no longer advertises 24 phantom endpoints. The `@openapi` path keys for the
  API-key, auth (`login`/`me`), library-scan, listen-together, lyrics, mixes,
  and search routes were documented without the mounted `/api` prefix, so the
  spec published paths such as `/auth/login` and `/mixes` that 404 on the server
  while the real `/api/...` URLs went undocumented. The keys now match the
  mounted routes. `openapiSupplement.ts` — previously a shim that re-documented
  those same endpoints under their correct prefixes — is reduced to the only
  endpoints defined directly in `index.ts` with no route module (the
  `/health`, `/api/health` liveness/readiness probes and `/api/docs.json`).
  Documentation only; no runtime route behavior changed.
- OpenAPI `info.version` is no longer frozen at `1.0.0`; it now resolves from
  `backend/package.json` at load time (currently `1.9.0`) so the published
  contract tracks the shipping release.
- MetadataEditor's "Reset to Original" action now uses the in-app
  `ConfirmDialog` instead of the browser's native confirmation prompt.
- Frontend token refresh is now single-flight, so simultaneous 401 responses
  share one `/auth/refresh` request instead of racing refresh-token rotation
  and forcing a logout.
- Audio-state polling now detects expired sessions from HTTP 401 status without
  permanently stopping after a transient failure, and audiobook/podcast
  restore failures are logged instead of surfacing as unhandled rejections.
- Backend reliability hardening (no behavior change for healthy paths):
    - Remote-track backfill (`remoteTrackBackfillService`) no longer spins
      forever when an album title cannot be resolved. The previous re-query
      pagination re-fetched the same `albumId: null` rows on every iteration
      (latching `isRunning` and inflating the processed counter without bound);
      both the Tidal and YouTube Music phases now use id-cursor pagination so
      each row is visited at most once, backed by a fixed `MAX_BACKFILL_ITERATIONS`
      safety bound.
    - An invalid/typo'd `LOG_LEVEL` (e.g. `verbose`) no longer silently disables
      **all** logging. Unrecognized values now fall back to the environment
      default (`warn` in production, `debug` otherwise) and emit a one-time
      startup warning; explicit `LOG_LEVEL=silent` still silences output. Level
      matching is also hardened against prototype keys (`constructor`, `toString`).
    - The music-library scanner's recursive directory walk was replaced with a
      bounded iterative traversal: it caps depth at `MAX_SCAN_DEPTH` (64) and
      skips symbolic links, preventing stack overflows and symlink-cycle hangs on
      pathological trees.
    - Added request timeouts (`AbortSignal.timeout(15000)`) to the previously
      unbounded Audiobookshelf cover fetches in `audiobookCache`, the library
      cover-art proxy, and the audiobooks cover proxy, so a stalled upstream can
      no longer hang a worker or request indefinitely.
    - Untracked module-scope cleanup intervals (Soulseek search-session and
      failed-user pruning) are now `unref()`'d so they never keep the process or a
      Jest worker alive, and the worker scheduler / discover-processor ioredis
      lock clients now connect lazily under Jest to stop background reconnect
      loops from logging after test teardown.
- Removed dead backend code: the test-only `utils/discoverLogger.ts` logger
  monkey-patch and the unreferenced `workers/cleanupDiscovery.ts` and
  `workers/dataIntegrityCli.ts` CLIs (the data-integrity check runs on the
  worker scheduler; discovery cleanup runs via `staleJobCleanup`).
- Python sidecar (tidal-downloader, ytmusic-streamer) HTTP error responses now
  use the backend-wide `{"error": ...}` body shape instead of FastAPI's default
  `{"detail": ...}`; unhandled sidecar exceptions return a generic 500 without
  leaking internals, and nested error payloads (e.g. `age_restricted`) keep
  their existing fields. The Node backend only branches on status codes, so no
  backend change was needed.
- ytmusic-streamer stream proxying no longer leaks an httpx connection when the
  upstream Range request fails before streaming starts, and the `/yt/proxy`
  route no longer forwards upstream `Content-Length` (which crashed the ASGI
  app with an h11 protocol error whenever the CDN dropped a stream mid-read);
  both proxy routes now share one hardened range/full-proxy helper.
- tidal-downloader album-track pagination can no longer loop forever when the
  TIDAL API echoes a zero/missing page `limit`; the loop advances by the real
  page length under a fixed hard cap.
- ytmusic-streamer rate pacing is now genuinely thread-safe (a shared
  monotonic-clock pacer replaces a never-acquired asyncio.Lock and racy global
  timestamp), the in-memory stream/search caches are bounded
  (`YTMUSIC_STREAM_CACHE_MAX` / `YTMUSIC_SEARCH_CACHE_MAX`, default 1024, oldest
  evicted), and the two near-duplicate yt-dlp extraction paths were merged into
  one shared core.
- ytmusic-streamer route handlers no longer run blocking ytmusicapi network
  calls on the asyncio event loop (a slow YouTube call stalled every concurrent
  request); search, album/artist/song, library, charts, moods, home, browse,
  and playlist handlers now offload to worker threads.
- ytmusic-streamer stream-URL extraction now has an overall per-request
  deadline (`YTMUSIC_EXTRACT_TIMEOUT`, default 60s, HTTP 504 on expiry) and a
  configurable yt-dlp socket timeout (`YTMUSIC_YTDLP_SOCKET_TIMEOUT`, default
  20s) covering extraction and downloads, so a stalled extraction can no longer
  hang a request or strand its worker thread forever.
- The `audio-analyzer` sidecar now measures its own elapsed durations and
  scheduling intervals (idle-model-unload timeout, worker-resize debounce, DB
  reconciliation cadence, batch-rate logging) with `time.monotonic()` instead
  of wall-clock `time.time()`, so an NTP step or manual clock change can no
  longer prematurely unload models, mis-fire a resize, or corrupt the reported
  throughput. The cross-process `audio:worker:heartbeat` timestamp remains
  wall-clock epoch milliseconds by design.
- `scripts/k8s-rollout-slo-check.sh` sampled SLO warning logs from only one pod
  per Deployment (`kubectl logs deploy/...`), so reconnect/scheduler SLO
  breaches emitted by other replicas in an HA deployment were missed and the
  gate could pass when it should fail. It now aggregates `--since` logs across
  every backend and backend-worker pod (by `app.kubernetes.io/component` label,
  with a name-prefix fallback).
- The three backend audio-analyzer source-contract suites
  (`audioAnalyzerQueueContract`, `audioAnalyzerPoolRecoveryContract`,
  `audioAnalyzerFailureResolutionContract`) were updated in step with the
  analyzer reliability refactor: the marker strings they scrape from
  `analyzer.py` moved into the new `_claim_tracks_for_processing` /
  `_consume_batch_results` helpers and the module-level
  `_RESOLVE_AUDIO_FAILURES_SQL` constant, so the tests now assert against
  those boundaries (and additionally prove `_save_results` executes the
  failure-resolution SQL).
- Audio analyzer sidecar no longer runs a PostgreSQL worker-count query at
  module import. Because the service uses multiprocessing spawn mode, every
  spawned worker process re-imported the module and re-executed that query;
  worker-count resolution now happens once, explicitly, at service startup in
  the parent process.
- CLAP sidecar idle monitor no longer leaks a new Redis connection pool on
  every idle-check iteration; it now reuses a single injected client that is
  deterministically closed on shutdown (as is the idle DB connection, which
  previously stayed open if the main loop exited via an exception).
- CLAP sidecar worker/text-embed/control daemon threads are now supervised:
  if any thread dies, the service logs a critical error, stops cleanly, and
  exits non-zero so the container orchestrator restarts it instead of leaving
  a zombie pod that consumes no work.
- CLAP model unload/inference race fixed: idle unloading and embedding
  inference now serialize on one re-entrant lock, and embedding calls reload
  the model under that lock if an idle unload wins the race — previously the
  race raised mid-call, spuriously failing the track and burning its vibe
  retry budget.
- Python sidecars no longer use deprecated `datetime.utcnow()`; analyzer
  timestamps are timezone-aware UTC (`datetime.now(timezone.utc)`).
- Backend Jest suites no longer leave Redis's live reconnect loop running in
  test workers: `utils/redis.ts` skips its eager module-load connection under
  Jest, preventing `Cannot log after tests are done` noise and flakiness, while
  tests continue to cover the production eager-connect behavior.
- Backend Jest's default `maxWorkers` is now 2 instead of 8, matching the
  documented low-memory constraint and the existing explicit CI limit.
- Sidecar requirement-lock tests now assert that the Uvicorn manifest floor is
  at least the 0.52.0 security baseline instead of requiring that stale exact
  literal, so Dependabot floor increases such as 0.52.1 remain valid.
- Two orphaned frontend player tests now live under `frontend/tests/unit`, so
  `test:unit` and `test:coverage` discover them; the frontend unit suite now
  runs 845 tests.
- Frontend test-script globs are now quoted so Node's test runner consistently
  expands them instead of relying on partial shell expansion.
- `playwright.config.ts` no longer duplicates its environment fallback
  expressions.
- The predeploy logout E2E test now follows the deterministic User-menu path
  instead of conditionally discovering a logout element.
- `scripts/ci/backend-coverage-summary.mjs` now exits non-zero when
  `ENFORCE_COVERAGE_GATE=true` and the coverage summary is missing, closing the
  previous fail-open path.
- Frontend polling hygiene: album/track preview playback no longer resumes the
  main player over an active preview (a cleanup effect fired on every state
  change, also destroying cached preview audio elements), and both preview
  hooks now share one behavior — when a preview ends, errors, or unmounts, the
  main player resumes only if the preview paused it.
- TIDAL device-code authentication (both settings sections) now runs through a
  shared `useDeviceAuthPolling` hook: re-clicking authenticate no longer leaks
  the previous poll interval, the expiry timer is tracked and cleared on
  success/cancel/unmount, and code expiry surfaces its error message instead
  of being hidden by a stale-state closure.
- Download status polling no longer forks a permanent extra poll chain each
  time a `download-status-changed` event fires; all scheduling now flows
  through a single tracked timer. `addPendingDownload` no longer performs side
  effects inside its React state updater (StrictMode-safe).
- Raw `setInterval` pollers (feature flags, presence heartbeat, active listen
  sessions, job status, listen-together lobby discovery, device-link status)
  now pause while the tab is hidden and refresh once on return to visibility
  via a shared `useVisibilityGatedInterval` hook. The features provider also
  no longer double-fetches on tab return (duplicate `focus` +
  `visibilitychange` listeners). Presence heartbeats stop while a tab is
  hidden, so backgrounded tabs no longer report the user as actively present.
- Dev tooling: repaired the broken local compose files — `docker-compose.local.yml`'s
  `audio-analysis` profile pointed its analyzers' `depends_on` and connection URLs
  at nonexistent `postgres`/`redis` services (the services are
  `postgres-local`/`redis-local`), and the `docker-compose.dev.yml` compatibility
  shim's `extends` targets referenced the same stale names, so
  `docker compose config` failed for both. `scripts/dev-setup.sh` now runs under
  `set -euo pipefail`, resolves the repo root from its own location, checks for
  `nc` and `.env.example` before using them, and references the correct
  `postgres-local`/`redis-local` service names.
- TIDAL admin credentials no longer travel in sidecar URL query strings: the backend now sends the access token as `Authorization: Bearer <token>` and the user ID/country code as `x-tidal-user-id`/`x-tidal-country-code` headers for `POST /search`, `/download/track`, and `/download/album`. The TIDAL sidecar accepts both the new headers and legacy query parameters for this release, logging a deprecation warning when query credentials are used; query-parameter support will be removed in the next release. Requests without an access token now return **401** with `access_token required`.
- The TIDAL and YouTube Music FastAPI sidecars no longer expose internal exception text in HTTP responses. Client-facing errors now use short generic messages while full exception details and tracebacks remain in service logs; this also changes TIDAL album downloads' per-track `errors[].error` value to `Download failed`, with the root cause available in the TIDAL sidecar logs.
- YouTube Music OAuth credential files (`/data/oauth_<user>.json` and `/data/client_creds_<user>.json`) are now written with owner-only mode `0600`; the next write also tightens permissions on pre-existing files with looser modes.
- The YouTube Music streamer image no longer makes `/data` world-writable with `chmod 777`. A new entrypoint repairs `/data` ownership and drops from root to the `ytmusic` user for plain Docker/Compose starts, while explicitly non-root deployments continue directly under their configured user and rely on existing volume permissions such as the Helm chart's unchanged `runAsUser: 1000`/`fsGroup: 1000` security context.
- YouTube Music streamer requests now strictly validate 11-character `video_id` path parameters and reject malformed values with **400** `Invalid video_id`; `/song`, `/stream`, `/proxy`, and `/yt/proxy` also accept only case-insensitive `LOW`, `MEDIUM`, `HIGH`, or `LOSSLESS` quality values and reject others with **400** `Invalid quality`. Lowercase quality values sent by the backend are now honored instead of silently falling back to `HIGH`.

### Security

- Playlist import links now require canonical HTTP(S) URLs, and audiobook
  preflight responses now use the central deny-by-default CORS policy.
- Account-management, 2FA, Subsonic-credential, admin queue-dashboard, and
  playback-state sync routes now have route-level rate limiting; playback-state
  uses a generous dedicated tier for its high-frequency cadence, and invite
  codes use unbiased cryptographic random character selection.
- Hardened external-metadata escaping for Deezer and Spotify; Soulseek and
  Lidarr delimited-content stripping now uses a single-pass linear scanner
  instead of regex rescans, while search normalization uses linear regex forms.
- Cover-image storage operations validate IDs and contain all filesystem paths
  under the type-specific covers directory.
- Account-management, 2FA, and Subsonic-credential routes now have dedicated
  route-level rate limiting, and invite codes use unbiased cryptographic random
  character selection.
- Playlist pending-track operations are scoped to both the playlist and
  pending-track ids, closing a cross-user IDOR (#366).
- API-key management and MFA setup/enable/disable now require an interactive
  session (X-API-Key callers are rejected), and API keys expire after 90 days.
  **BREAKING:** API keys older than 90 days must be re-issued (#370).
- The global enrichment-failure API is admin-only and returns a redacted
  response without raw errors or filesystem paths (#368).
- Library deletion validates every persisted track path for MUSIC_PATH
  containment before removal (#365).
- TIDAL/Soulseek download destinations are validated to stay within MUSIC_PATH
  (#367).
- The split-stack Compose deployment requires an explicit PostgreSQL password.
  **BREAKING:** startup fails on the published default (#372).
- Backend transcoding no longer selects the bundled obsolete FFmpeg build
  (CVE-2021-30123); a patched system binary is used and a minimum version is
  enforced (#374).
- Helm PostgreSQL credentials are URL-encoded in DATABASE_URL and passed to SQL
  as safely quoted parameters (#375).
- .env writes fail closed on non-ENOENT read errors and honor explicit secret
  clears instead of leaving stale credentials on disk (#373).

- Shared-library download routes (create, release lookup, grab, keep-track) now
  require admin, and keep-track is scoped to the owning DiscoveryAlbum, closing
  an authorization gap and a cross-user IDOR (#351).
- The Spotify import session-log endpoint is admin-only and no longer returns
  server filesystem paths (#353).
- Podcast episode cache paths are containment-checked and ownership-verified
  before any filesystem access, closing a path-traversal arbitrary-file delete
  (#352).
- TIDAL download output-template paths are validated to stay within MUSIC_PATH
  (#354).
- Encryption and internal-auth secrets now require a 32-character minimum,
  validated fail-closed at startup. **BREAKING:** deployments configured with
  weak secrets must strengthen them before upgrading (#356).
- Resolved pre-existing code-scanning alerts: log format-string handling,
  MusicBrainz identifier path validation, and session-cookie CSRF hardening
  (#362).

- Subsonic JSONP callback parameters are now validated against a strict
  JavaScript identifier pattern, with a nosniff plain-JSON fallback for missing
  or invalid callbacks.
- Soulseek and single-file-organizer session-log entries no longer include raw
  library error text or absolute server paths (details stay in server logs),
  and the raw-error leak ratchet now also scans backend workers, jobs, and
  middleware with frozen baselines. (#347)
- Retry endpoints for Soulseek-backed downloads (playlist pending-track retry
  and download-job retry) are now admin-only, closing the authorization bypass
  around the #216 direct-download admin boundary.
- YouTube Music browse home, mood-playlists, and mixes 4xx responses no longer
  echo raw sidecar error details to clients; they return static messages while
  retaining status and detail in server logs. The route-error leak ratchet now
  also detects ternary-consequent leaks, plural `.details`, and identifiers
  ending in `Err`.
- Operator-supplied `JWT_SECRET` values must now contain at least 32 characters;
  deployments that omit it continue to use the validated `SESSION_SECRET`.
- `.env` settings sync now rejects any value containing a line break, closing
  an env-line injection where an app admin could append arbitrary environment
  variables to the deployment `.env`; Lidarr and Audiobookshelf URL settings
  are now validated as URLs at the API boundary.
- Enforced media-root containment through the shared `safeResolvePath` helper
  for segmented-streaming session creation, self-heal, and playback repair;
  library audio-info probes; file-validator checks; and artist/discovery
  deletion fallbacks. Traversal or absolute database paths now use each flow's
  existing 404 or skip behavior instead of reaching the filesystem or ffmpeg.
- Share-link single-track streaming now confines resolved media paths to the
  configured music directory, matching the ZIP download branch's traversal
  defense.
- With `SECRETS_DB_ONLY=true`, decrypted integration API keys are no longer written to the on-disk `.env` file by the settings sync, reducing plaintext secret exposure on the host filesystem. The flag is off by default; enabling it requires the database to be initialized and readable before backend/worker services start.
- Audiobook cover sync/download now routes Audiobookshelf cover paths through
  the shared cover-path allowlist, so a traversal-bearing item id can no longer
  pivot the admin-token fetch onto arbitrary ABS API paths.

- POST `/api/podcasts/subscribe` now validates `feedUrl`/`itunesId` with a Zod
  schema before any outbound fetch; a previously accepted malformed `feedUrl`
  or non-string `itunesId` now returns **400** instead of reaching the RSS fetch
  path.
- Added connect-time IP re-validation to the outbound SSRF guard, closing the
  DNS-rebinding time-of-check/time-of-use window for vetted outbound requests;
  the shared outbound policy now also blocks RFC 6598 CGNAT/shared address space
  (`100.64.0.0/10`) and RFC 2544 benchmarking space (`198.18.0.0/15`).
- Confined the Audiobookshelf cover-art proxy to the ABS `items/` resource
  namespace, closing an authenticated SSRF and admin-credential-reuse class.
  The library `cover-art` handler (both the `?url=` and `:id` branches) and the
  audiobooks `:id/cover` fallback concatenated a caller/DB-supplied path segment
  raw into `${audiobookshelfBaseUrl}/api/<path>` and fetched it with the stored
  admin API key; a `..` segment (WHATWG-URL normalized) let any authenticated
  non-admin user reach arbitrary Audiobookshelf admin-API endpoints such as
  `/api/me`. The proxy now rejects traversal (`..`), backslashes, leading
  slashes, and any path outside the `items/` namespace before issuing the
  outbound request, while still allowing operator-configured internal/LAN ABS
  hosts.
- Required authentication on the audiobook cover endpoint like the rest of the
  audiobooks API, and validated and contained the cover-cache fallback path,
  closing an unauthenticated arbitrary-image read and path traversal; existing
  frontend cover URLs already include `?token=`, so no client change was needed.
  The endpoint also now uses the shared image rate limiter and defers CORS
  headers to the app-level origin allowlist instead of reflecting the request
  origin with credentials.
- Stopped forwarding raw download-failure text to clients from the playlist
  pending-track retry session log and the notifications download-retry
  response (static messages; raw detail stays in the server log), and widened
  the route error-canon leak ratchet to also catch `.error`/`.detail`
  property values (e.g. `result.error`, `err.response?.data?.detail`) outside
  logger calls, freezing and documenting the pre-existing instances in the
  baseline.
- Closed an SSRF class on outbound image fetches: the Subsonic `getCoverArt`
  remote fetch and the enrichment image downloader now use the shared
  DNS-resolving outbound URL policy with per-hop redirect revalidation
  (blocking loopback/private/link-local/metadata targets and unsafe redirects),
  replacing a string-only host check that missed 169.254.0.0/16, most of
  127.0.0.0/8, IPv6 link-local/ULA, and numeric IP encodings.
- Pinned the remaining mutable GitHub Actions tags in
  `image-security-scanning.yml` (`actions/checkout`, `docker/login-action`,
  `github/codeql-action/upload-sarif`) and `compose-config-check.yml`
  (`actions/checkout`) to the repo-standard full commit SHAs.
- Sanitized playback-state 500 responses and persisted download-job errors so
  raw failure details remain server-log only, and restricted
  `POST /api/downloads/clear-lidarr-queue` to administrators.
- Capped batch TIDAL search requests at 50 queries and limited concurrent
  searches against each shared per-user TIDAL session to 5.
- Sanitized the TIDAL device-code poll 500 response to a static message (raw
  failure detail is now server-log only), widened the route error-canon leak
  ratchet to catch bare `err`/`e`/`ex` catch-variable leaks across routes and
  top-level services (freezing pre-existing instances in the baseline), and
  chunked TIDAL batch match-search calls to at most 25 queries per sidecar
  request.
- Sanitized the scan-queue failure message written to the client-readable Spotify
  import session log, keeping raw detail in the server log only, and widened the
  route error-canon leak ratchet to catch suffixed error identifiers
  (`scanError.message`, etc.) and `as`-cast property access, with new frozen,
  documented baselines for `auth.ts` (Zod validation detail) and `streaming.ts`
  (typed `SegmentedSessionError` messages).
- Stopped returning raw caught-error text to clients from the playlist
  pending-track retry path and podcast refresh-all: the retry handler wrote
  `error.message` into the session log (returned verbatim to any authenticated
  caller via `GET /api/spotify/import/session-log`) and into the stored
  `downloadJob.error` field (returned via `GET /api/downloads`), and
  `refreshAllPodcastFeeds` echoed per-feed `error.message` in the
  `POST /api/podcasts/refresh-all` response. All three now use static client
  messages with raw detail kept in server-side logs only, and the
  `check-route-error-canon` leak-ratchet baselines were lowered
  (`playlists.ts` 4→1, `podcasts.ts` 3→2); the remaining counts are
  server-side-only or code-owned validation text, documented in the checker.
- Closed a `discover.ts` follow-up gap left by the route error-disclosure
  hardening: the legacy `POST /api/discover/cleanup-lidarr` handler built a
  per-artist failure string via a template literal
  (`Failed to process ${name}: ${error.message}`) and returned it verbatim in
  the response `errors[]`, leaking raw axios/Lidarr/Prisma text (connection
  strings, hosts/ports, API-key-bearing URLs, 401 bodies) to any authenticated
  caller since the router is `requireAuthOrToken`, not admin-only. The handler
  now pushes a static `Failed to process <artist>` message, logs the raw detail
  server-side only, and guards non-`Error` throws. The `check-route-error-canon`
  leak ratchet was extended to also detect template-literal interpolations and
  intermediate-const assignments of `error.message`/`error.stack` (previously it
  only matched the `: error.message` object-property form), while exempting
  raw errors written to the server-side `logger`; `discover.ts` is ratcheted to
  zero and the newly surfaced pre-existing counts in `playlists`/`podcasts` are
  frozen as follow-up.
- Route error-message disclosure hardening (OWASP): the `discover`,
  `enrichment`, and `library` routers no longer echo raw caught-error text
  (`error.message` / `error.stack` / a `details` field carrying it) to clients.
  Every affected handler now returns a static, curated `{ error: "…" }` message
  and logs the raw error server-side only. This also fixes a latent bug in
  `enrichment.ts` where a non-object throw (e.g. `null`) made the catch block
  dereference `error.message` and throw again, leaving the request with no
  response. The `check-route-error-canon` CI script gains a second,
  independent ratchet that flags raw `error.message` / `error.stack` echoed
  into response bodies (baseline can only decrease); the three fixed routers
  are ratcheted to zero. Remaining routers with the pattern
  (`downloads`, `listenTogether`, `notifications`, `playbackState`,
  `playlists`, `podcasts`) are frozen at their current counts and tracked as
  follow-up.
- Digest-pinned the two remaining unpinned base images and closed the gap in the
  Dockerfile digest-pin ratchet. The root AIO `Dockerfile` (`node:24-bookworm-slim`)
  and `services/audio-analyzer/Dockerfile` (`python:3.11-slim`) were both unpinned
  and excluded from `scripts/ci/dockerfile-hygiene.test.mjs`, while every sibling
  service Dockerfile was pinned and gated. Both bases are now pinned by `@sha256:`
  (tag kept inline for dependabot), and both paths were added to the gate's
  `dockerfilePaths` so the ratchet enforces digest pinning across all repo
  Dockerfiles.
- Path containment on native audio streaming: the `GET /api/library/tracks/:id/stream`
  handler now resolves the DB-sourced `track.filePath` through `safeResolvePath`
  and returns `404 Track not available` when the resolved path escapes the
  configured music root (via `../` traversal or an absolute path), instead of
  joining it under the root with a bare `path.join`. The containment check runs
  once, before the streaming service is constructed, and covers both the primary
  and FFmpeg-fallback branches. This brings the route in line with the sibling
  Subsonic and share-link streaming paths, which already enforce containment.
- **Cover-art hardening (Subsonic dimensions change):** the OpenSubsonic
  `getCoverArt` endpoint no longer resizes with an inline `sharp` pipeline that
  dropped the shared service's guards. It now delegates to the hardened
  `coverArtResize` service, gaining the ~50MP decode ceiling (decompression-bomb
  protection) and `Accept: image/webp` format negotiation, and it snaps the
  requested `size` to the cover-art allowlist (`64/128/192/320/512/768`) instead
  of honouring arbitrary `16..2048` values. Requested sizes that fall between
  allowlist entries now return the next larger bounding box (e.g. `size=300`
  returns a 320px-bounded image); clients that display cover art scaled to their
  own layout are unaffected.
- At-rest secret hygiene for the `.env` sync: `writeEnvFile` now writes the
  secrets-bearing `.env` (which holds `SETTINGS_ENCRYPTION_KEY` and decrypted
  integration API keys) with owner-only `0600` permissions and **atomically**
  (write to a same-directory temp file, `chmod 0600`, then `rename` over the
  target, with the temp file cleaned up and the original error re-thrown on
  failure). Previously the file was created world-readable under the process
  umask and written in place, so a crash mid-write could leave a truncated
  secrets file. Nothing about which keys are synced changed.
- **BREAKING (Subsonic token-auth clients re-authenticate once):** the OpenSubsonic
  auth middleware no longer silently persists a user's **primary account
  password** as reversible ciphertext. Previously, a successful password-auth
  request stored `encrypt(accountPassword)` in `user.subsonicPassword` so that
  MD5 token auth would work — converting a bcrypt-only account password into a
  key-reversible value at rest. Password auth now authenticates via bcrypt and
  persists nothing. Subsonic **token** auth (`t`+`s`) validates against the
  dedicated per-user Subsonic secret set explicitly via
  `POST /api/auth/subsonic-password`. Changing the account password (self-service
  `POST /api/auth/change-password` and admin user updates) now also clears
  `subsonicPassword`. Clients using token auth with the account password must set
  a dedicated Subsonic password once, or switch to password auth. See
  `docs/UPGRADING.md`.
- Legacy (pre-GCM) at-rest decryption can now fail **closed** behind the opt-in
  `SETTINGS_DECRYPT_FAIL_CLOSED` flag. The legacy AES-256-CBC path previously
  returned unrecognized/plaintext values verbatim (fail-open passthrough),
  keeping unauthenticated ciphertext and plaintext-passthrough alive
  indefinitely. With the flag enabled, any stored value that is not an
  authenticated `v2:` envelope throws instead of being returned. The Tidal
  credential reader honours the same flag (it no longer falls back to using raw
  stored ciphertext as a bearer token when fail-closed). Enable the flag only
  after `GET /api/admin/secrets-status` reports zero legacy rows; authenticated
  `v2` ciphertext always fails closed regardless. See `docs/UPGRADING.md`.
- The standalone `audio-analyzer` (Essentia/MusiCNN) sidecar now builds on
  `python:3.11-slim` instead of EOL Ubuntu 20.04 / Python 3.8, restoring OS and
  interpreter security updates and satisfying the repo's Python 3.11+ contract
  (roadmap F51). Its hash-pinned `requirements.lock` was recompiled for Python
  3.11 and now shares the AIO image's TensorFlow 2.15.1 / essentia-tensorflow
  2.1b6.dev1389 / numpy 1.26.4 stack, so both analyzers produce identical model
  output; `essentia-tensorflow` is pinned exactly because it publishes only
  pre-release builds. The blocking pip-audit lane now audits this lock on Python
  3.11 with the TensorFlow 2.15 exception set (`docs/SECURITY.md`). No runtime
  behavior change; the analysis pipeline and MusiCNN classification heads are
  unchanged.
- Helm chart pod hardening: all chart-managed workloads now set
  `seccompProfile: RuntimeDefault`, drop all Linux capabilities on the
  application containers, and set `automountServiceAccountToken: false` (no
  chart workload calls the Kubernetes API). Postgres and Redis keep their
  existing user-switching entrypoints (seccomp added, capabilities untouched).
- Helm chart no longer renders third-party API keys/tokens (`LIDARR_API_KEY`,
  `AUDIOBOOKSHELF_TOKEN`, `LASTFM_API_KEY`, `FANART_API_KEY`, `OPENAI_API_KEY`)
  as plaintext `value:` env in pod specs. When the chart manages its own Secret
  (default), they are injected via `secretKeyRef` from that Secret. Deployments
  using `secrets.existingSecret` keep the legacy plaintext behavior for
  backward compatibility unless `secrets.apiKeysInExistingSecret=true`, which
  reads the keys from the existing Secret via `secretKeyRef`. See
  `docs/UPGRADING.md`.
- All-in-One (AIO) backend, frontend, and analyzer processes now run under
  supervisord as the fixed `soundspan` user (uid/gid 1000). Existing writable
  volume paths are chowned automatically on every boot; see
  `docs/UPGRADING.md` for bind-mount requirements.
- AIO backend `.env` and persisted master-secret files are now owner-only
  (`0600`, uid 1000), and `/data/secrets` is mode `0700`.
- AIO now honors operator-supplied `SESSION_SECRET`,
  `SETTINGS_ENCRYPTION_KEY`, and `INTERNAL_API_SECRET`, with precedence env →
  persisted file → generated value and write-through persistence. Published
  defaults and short `SESSION_SECRET` values fail startup; `docker-compose.aio.yml`
  now forwards all three secrets. See `docs/UPGRADING.md`.
- Embedded AIO Postgres now uses a generated or operator-supplied password
  persisted under `/data/secrets`, synchronizes existing databases
  automatically, listens only on loopback, and permits only loopback clients
  authenticated with `scram-sha-256`.
- AIO health checks now require both frontend health and backend readiness.
  Helm AIO pods use shared exec liveness/readiness probes plus a generous
  `startupProbe`, so backend or database failure is no longer reported healthy.
- Replaced the unmaintained `speakeasy` TOTP library (last released in 2016) on
  the 2FA path with actively maintained `otplib` v13 and its audited
  `@noble/hashes` and `@scure/base` cryptography. Existing enrolled 2FA secrets
  remain compatible: verification is still RFC 6238 TOTP over the same base32
  secrets with the same effective validity window (`epochTolerance: 60` seconds,
  equivalent to the former Speakeasy `window: 2`), verified by a behavioral test
  using real Speakeasy-generated tokens. Malformed tokens and secrets now fail
  closed with 401 responses, never 500 errors.
- Long-lived (30-day) refresh tokens carrying `type: "refresh"` were accepted
  anywhere an access token was, including Bearer headers, streaming `?token=`
  query parameters, and the Listen Together socket. JWT verification is now
  consolidated in a single `verifyAccessToken` accessor that pins HS256,
  requires a well-formed payload, and rejects any token carrying a `type` claim,
  while `/api/auth/refresh` continues to accept refresh tokens for exchange
  only.
- SSRF: podcast episode audio (stream + background download) is now validated by the DNS-resolving outbound-safety guard at fetch time, with every redirect hop re-validated (public CDN redirects and HTTP Range streaming preserved); attacker-controlled enclosure URLs can no longer reach private/loopback/link-local/metadata addresses.
- CORS: the authenticated podcast stream and cover routes no longer reflect an arbitrary request Origin together with credentials; credentialed CORS is owned solely by the allowlist-enforcing global middleware.
- **BREAKING (opt-out available):** CORS is now deny-by-default in production. Previously, when `ALLOWED_ORIGINS` was unset, the backend reflected ANY request origin with `credentials: true`, letting arbitrary websites make cookie-authenticated cross-origin requests. Now an unset allowlist denies cross-origin browser requests in production (same-origin deployments — the standard frontend-proxy setup — are unaffected; requests without an `Origin` header and development mode remain allowed). Restore the legacy behavior with `CORS_ALLOW_ALL=true`, or better, set `ALLOWED_ORIGINS` to your frontend origin(s). See `docs/UPGRADING.md`.
- **BREAKING (opt-out available):** the Lidarr webhook (`POST /api/webhooks/lidarr`) now fails closed. Previously, when no webhook secret was configured in System Settings, the endpoint accepted unauthenticated requests (which could drive download-state mutations and queue library scans). Now it rejects them with 401 until a secret is configured; `LIDARR_WEBHOOK_ALLOW_UNAUTHENTICATED=true` restores the legacy behavior for deployments that cannot set a secret yet. See `docs/UPGRADING.md`.
- Ending a Listen Together group now enforces host authorization even when the group is not hydrated in local memory (post-restart / multi-pod): `POST /api/listen-together/:groupId/end` verifies `hostUserId` against the database instead of skipping the check.
- Library-wide enrichment triggers `POST /api/enrichment/sync` and `POST /api/enrichment/start` now require admin, matching their admin-gated siblings (`/full`, `/pause`, `/resume`, `/stop`, resets). Per-user enrichment settings and the user-facing metadata editor routes are unchanged.
- Artist discovery/preview endpoints (`GET /api/artists/discover/:nameOrMbid`, `GET /api/artists/album/:mbid`, `GET /api/artists/preview/:artistName/:trackTitle`) now require authentication (`requireAuthOrToken`, same guard as the existing preview stream) instead of proxying MusicBrainz/Last.fm/Deezer/fanart/YouTube Music lookups unauthenticated.
- Fixed the `ADMIN_RESET_PASSWORD` emergency recovery: it queried `role: "ADMIN"` while roles are stored lowercase, so the reset silently never matched an admin user. It now works as documented.
- Added a route-mount contract test asserting every `/api/*` (and `/rest`) prefix is mounted behind its expected rate-limiter tier and router, so silently dropping a limiter or mounting an unreviewed prefix fails CI.
- **BREAKING:** The split-stack deploy no longer ships default secrets, and secret
  bootstrap now fails fast (migration steps in `docs/UPGRADING.md`).
  `docker-compose.yml` requires `SESSION_SECRET`, `SETTINGS_ENCRYPTION_KEY`, and
  `INTERNAL_API_SECRET` (each generated with `openssl rand -base64 32`) instead of
  falling back to published values, and the backend image's entrypoint exits with an
  actionable error instead of generating an ephemeral per-boot `SESSION_SECRET`
  (which invalidated JWTs and stranded API-key hashes on every restart) or exporting
  the insecure `default-encryption-key-change-me` encryption key (which the backend
  rejected at module load — a guaranteed crash-loop with a misleading message).
  The unreachable onboarding first-registration encryption-key generation path was
  removed; the key must exist before boot.
- **BREAKING:** The `tidal-downloader` and `ytmusic-streamer` sidecars now reject the
  old repo-published `INTERNAL_API_SECRET` default value
  (`soundspan-internal-secret-change-me`) as unconfigured (403 fail-closed), and
  `docker-compose.local.yml` no longer injects it as the local CLAP default.
- **BREAKING:** `docker-compose.yml` now binds the Postgres and Redis host ports to
  `127.0.0.1` only — they were previously published on **all host interfaces** with
  weak/no credentials. Same-host tooling keeps working; `docs/UPGRADING.md` documents
  a compose-override escape hatch for re-publishing.
- The backend image's `REDIS_FLUSH_ON_STARTUP` entrypoint fallback is now the safe
  `false` (matching every shipped compose file and the Helm chart) instead of a
  destructive default `FLUSHALL` on startup.
- `GET /api/onboarding/status` no longer accepts refresh tokens as bearer tokens:
  a token carrying `type: "refresh"` is treated like an invalid token and receives
  only the basic user-count status (verified via the shared
  `verifyAccessToken` accessor).
- The `/api/onboarding` routes are now rate-limited: `/register` (which mints the
  first admin account) sits on the strict auth limiter like `/api/auth/register`,
  and the rest of the onboarding wizard uses the general API limiter.
- Internal-secret auth now fails closed on the published default sentinel: the
  `requireInternalSecret` middleware (`x-internal-secret` guard on backend→sidecar
  callbacks) previously rejected only when `INTERNAL_API_SECRET` was unset, so a
  deployment left on the repo-published default `soundspan-internal-secret-change-me`
  would accept forged internal calls. It now rejects (403) when the secret is unset
  **or** equal to that known default, restoring parity with the FastAPI sidecar guard
  (`sidecar_runtime_utils.py`) and the fail-fast-on-default posture of
  `encryption.ts`.

- Every third-party GitHub Action across the six CI workflows is pinned to a full
  commit SHA with a `# vX.Y.Z` comment; Dependabot still bumps those pins.
- The gitleaks scanner image is pinned to v8.30.1 by version and digest instead
  of `:latest`.
- The `HF_TOKEN` build secret now passes directly from the secrets context to
  the Docker build-secret mount instead of transiting a step output.
- The gitleaks secret-scan gate is now blocking on pull requests.
- Dependency Review and Trivy remain non-blocking; the recommended ratchet —
  Dependency Review with `fail-on-severity: high` first, then Trivy — is
  documented in-workflow as a deliberate owner decision.
- Require admin on `POST /api/enrichment/artist/:id` and
  `POST /api/enrichment/album/:id` — single-item enrichment applies results
  library-wide and makes outbound metadata API calls; removed the unused
  `enrichArtist`/`enrichAlbum` frontend client methods.

- Segmented-streaming DASH build failures no longer include raw ffmpeg stderr
  (absolute library/cache paths and errno detail) in 502 responses; clients now
  receive a static message and error code while full detail is logged
  server-side only. The route-error leak ratchet now recurses into
  `backend/src/services/` subdirectories. Retry semantics are preserved by
  carrying the server-computed transient-vs-permanent build-failure
  classification as a flag instead of deriving it from the previously
  detail-bearing client message.

### Accessibility

- The player seek slider now exposes screen-reader slider semantics and supports
  Arrow, Page Up/Down, Home, and End keyboard seeking without changing pointer
  or touch seeking behavior.
- The shared Modal now exposes labelled dialog semantics, traps and initializes
  focus, and restores focus on close; ConfirmDialog now composes that hardened
  Modal instead of maintaining a separate overlay implementation.
- Track lists now support keyboard reordering from labelled grip buttons,
  clickable track rows expose button semantics with Enter/Space activation,
  queue icon controls have accessible labels, and scoped jsx-a11y lint guards
  protect the hardened accessibility components.
- The vibe map canvas now exposes an application role, an accessible name and a
  live text summary of its node count and focused track, and supports keyboard
  navigation (Arrow/Home/End to move focus between visible tracks, Enter/Space
  to explore the focused track) alongside the existing pointer interactions.

## [1.9.0] - 2026-08-08

### Added

- The Vibe Map is now an interactive navigator instead of a static scatter plot (slice 6 of the interactive vibe map rebuild, #203 — integrates the reviewed slices into the UI). The Map tab renders full-bleed (no more 60vh box) with a floating Explore/Map switcher; fullscreen layers above the player bar; on mobile every bottom-floating surface lifts clear of the mini player. On the map itself: a pulsing beacon + locate button for the currently playing track, a session trail with On/Fade/Off display modes and a clear action, per-mood show/hide chips (shift-click to solo, including the previously-invisible "Neutral" bucket), dual-thumb Energy/Mood range sliders, an animated "Spread" layout toggle, zoom-scaled dots, and a spotlight pill that finds tracks/artists in-memory (picking one flies the camera to the dot) with semantic vibe search as the fallback row. Four interaction modes: **Travel** (click a dot to walk the similarity graph with a mood compass and per-neighbour "why this match" breakdowns), **Journey** (route to a destination track or mood as a numbered on-map path, playable as a queue), **Drift** (one-click 12-step mood slide), and **Alchemy** (ctrl-click 2–10 tracks into a weighted blending tray). Plus **Sweep** — shift-drag (or an armed touch brush) paints a stroke that collects up to 100 visible dots into a Play/Queue/Save chip — a dashed **flight plan** through the next 10 on-map queue tracks, a Queue panel with drag-to-reorder (sharing the `/queue` page's primitives and Listen Together guards), one-click save-as-playlist for journeys/sweeps/history (partial saves surface as warnings naming the miss count, never false success), library-calibrated match percentages ("closer than N% of random pairs in your library") on every match surface with edge width/opacity encoding true similarity, an "About this map" explainer popover, a dismissable hint chip teaching each mode's modifier verbs, and one eased camera owner coalescing wheel/drag/pinch input per frame (native non-passive wheel — the page no longer scrolls or browser-zooms underneath). Shift-click queues a dot in every mode; Esc unwinds sweep chip → open panel → active mode → fullscreen in that order.
- Vibe journey + moods API (slice 3 of the interactive vibe map rebuild, #203): `POST /api/vibe/journey` interpolates through CLAP embedding space from a starting track toward either a destination track (`toTrackId`) or the centroid of a mood bucket (`mood`), returning 2–20 ordered waypoint tracks with nullable `audioFeatures` (energy/valence/danceability/arousal); track-mode journeys always end at the literal destination track, and `excludeTrackIds` (≤200 non-empty IDs) keeps chosen tracks out of the walk. `GET /api/vibe/moods` lists each canonical mood with its count of qualifying embedded tracks so clients can enable/disable mood targets. Both endpoints follow the Prisma data boundary — the mood pool is a relational `moodBucket` query and the only vector reads go through the new service-layer `fetchEmbeddingsByTrackIds` (`services/trackEmbeddings.ts`); request validation lives in focused helpers in `routes/vibeJourneyRequest.ts`, and route orchestration stays within the repository function-size gate. The `/api/vibe/similar` and `/api/vibe/path` nearest-track payloads now also carry the same nullable `audioFeatures` block.
- CI safety net: `quality-visibility.yml` gained a "Run frontend component tests" step (`npm run test:component`) in the frontend job, plus two standalone typecheck jobs — `backend-typecheck` and `frontend-typecheck`, each a `tsc --noEmit` run against their respective package. Like the existing quality-visibility jobs, both are non-blocking until an admin flips the `CI_NON_BLOCKING_TEST_VISIBILITY` repo variable to `'false'`.
- CI now runs security scanning and weekly dependency automation (#59 WS2.4, roadmap F45): Trivy filesystem + image scans (`CRITICAL,HIGH`, `ignore-unfixed`, findings triaged in `.trivyignore`), a gitleaks secret scan via the OSS binary directly (not the licensed `gitleaks-action`), CodeQL (`javascript-typescript` + `python`), `dependency-review-action` on PRs, and a `pip-audit` sweep of the four sidecar services' requirements files. `.github/dependabot.yml` opens weekly, grouped minor/patch PRs across the 4 npm manifests, 4 pip services, 7 Dockerfile directories, and GitHub Actions (`open-pull-requests-limit: 5` per ecosystem; yt-dlp/ytmusicapi are deliberately never excluded). `pip-audit` now blocks unexpected advisories; the two legacy TensorFlow lanes carry explicit, documented compatibility exceptions. Trivy and gitleaks remain visibility-only until the broader 1.10.0 ratchet.
- 15-second skip back/forward buttons in the player transport controls (#20), for scrubbing past commercials/recaps during podcast and audiobook playback. Added to `FullPlayer` (desktop bottom bar) and `OverlayPlayer`'s mobile full-screen transport row, flanking the existing Previous/Next-track buttons (which are unchanged in behavior and in their adjacency to Play/Pause); `MiniPlayer`'s compact bar was deliberately left alone to avoid crowding an already-minimal control set. Wired to the existing `skipBackward`/`skipForward` actions on the audio-controls context (`lib/audio-controls-context.tsx`), called with a fixed 15s regardless of the functions' own 30s default; new `RotateCcw`/`RotateCw` icons with `aria-label`s "Skip back 15 seconds" / "Skip forward 15 seconds". Because these are seeks, both buttons respect the existing `canSeek` gate and disable — like the seek slider — while an uncached podcast episode is still caching.
- Vibe calibration API (slice 4 of the interactive vibe map rebuild, #203): `GET /api/vibe/calibration` returns the p0–p100 percentiles (101 values) of pairwise CLAP cosine distance over a bounded random sample of embedded tracks, so clients can express match strength as "closer than N% of random pairs in your library" instead of the fixed `1 - distance/2` mapping. The sample is drawn without any full-table `ORDER BY random()` work — an id-only indexed Prisma scan (capped at 50k ids) plus a Fisher–Yates pick and one primary-key fetch in the service layer (`services/vibeCalibration.ts`); results are cached in Redis for 24h keyed on the embedded-track count (self-invalidating as the library grows), cached payloads are validated before use, concurrent cold-cache requests collapse into a single compute via an in-process single-flight, and libraries with fewer than 10 embedded tracks get `{ sampleSize: 0, quantiles: [] }` so clients fall back to the linear mapping. If embeddings disappear during the count/sample race, the request fails explicitly and remains immediately retryable instead of returning a null-filled quantile ladder.

### Changed

- Vibe-map journey, alchemy, and spotlight requests now invalidate in-flight
  work when their inputs change or their mode closes, so a late response cannot
  overwrite newer choices. Sweep saves only dismiss the result they started
  from, preserving any newer stroke completed while a save was pending.
  The slice-5 map controls and hooks were also split into focused functions to
  satisfy the repository's 60-line review gate without changing their public
  behavior.
- YouTube Music streamer Uvicorn raised from 0.51.0 to 0.52.1, with the
  hash-pinned runtime lock regenerated alongside its `>=0.52.0` manifest floor.
- TIDAL downloader Uvicorn raised from 0.51.0 to 0.52.1, with the hash-pinned
  runtime lock regenerated alongside its `>=0.52.0` manifest floor.
- The CLAP sidecar and all-in-one hash locks now satisfy the CLAP manifest's
  redis-py 8.1.0 floor. Regenerating the shared lock also corrects its stale
  transformers 5.13.1 pin to the manifest's existing 5.14.1 floor, and a
  focused regression test keeps both deployed locks synchronized with future
  Redis floor changes.
- The CLAP analyzer image now runs Python 3.12 instead of 3.10. Its hash-pinned
  dependency lock is resolved for the same interpreter, removing the
  Python-3.10-only `async-timeout` and `exceptiongroup` backports.
- `dotenv.config()` in `backend/src/config.ts` now passes `{ quiet: true }`: a no-op on the current dotenv 16, and it pre-silences the per-boot `◇ injected env (N) from .env // tip: …` line dotenv 17 (Dependabot #182) prints on every process start and every jest suite boot. Env loading behavior is unchanged.
- The Prisma 7 pg adapter now receives the decoded `schema` query parameter
  from `DATABASE_URL`, preserving custom-schema deployments after the
  driver-adapter migration.
- Sidecar dependency floors bumped and hash-locks regenerated together (supersedes Dependabot's floor-only PRs #166/#168/#169/#170/#171/#172/#173/#174/#176/#191/#192, which never reach a built image because all four sidecar images install exclusively from uv `--generate-hashes` locks). Movements: fastapi 0.139.0 → 0.141.1 (ytmusic-streamer + tidal-downloader locks, py3.14 targets), transformers 5.13.1 → 5.14.1 and GitPython 3.1.50 → 3.1.58 (audio-analyzer-clap lock, py3.12 target). The GitPython patch clears the advisories reported against 3.1.50, and the TIDAL lock now carries patched aiohttp 3.14.3. The requests / numpy / psycopg2-binary floors now match versions their locks already pin, and the anyio test floor rises to 4.14.2. audio-analyzer is deliberately untouched: its Ubuntu 20.04 / Python 3.8 / essentia-tensorflow (TF 2.13–2.15 ABI) stack makes Dependabot's redis>=8.0.1 (requires Python ≥3.10) and tensorflow>=2.21 (no cp38 wheels) proposals unresolvable.
- The frontend standalone TypeScript check now passes across application and test sources, burning down the 92-error test-fixture backlog and returning the `Frontend Typecheck` job to the shared `CI_NON_BLOCKING_TEST_VISIBILITY` ratchet. The fix aligns fixtures with their current component/domain contracts, explicitly permits TypeScript-extension imports in this no-emit/tsx project, and augments the lagging `@types/node` declaration with Node 24's supported `mock.module({ exports })` option. `npm run verify:frontend` now includes component tests and a clean-cache `typecheck` step so the documented local gate matches CI.
- Backend `archiver` bumped 7.x → 8.x with `@types/archiver` ^8 (supersedes Dependabot #179, whose dependency-only bump fails typecheck). v8 ships ESM-only with named class exports — the `archiver("zip", …)` default-export factory is gone — so the share-link zip route now constructs `new ZipArchive({ zlib: { level: 0 } })` from the same dynamic `import("archiver")`, loaded under the Node 24 images' `require(esm)` interop. The archive surface used (`.file`/`.pipe`/`.finalize()`/`on("error" | "warning")`) and the store-only (level 0) zip behavior are unchanged; the typed v8 event overloads also remove two implicitly-`any` error-handler params.
- Backend TypeScript bumped `^5.3.3` → `^6.0.3`, matching the frontend's existing TS 6 line and staying inside ts-jest's `>=4.3 <7` peer range (TS 7 itself is un-installable until ts-jest supports it — Dependabot #180). One migration was needed: TS 6 no longer auto-includes ambient globals from every `node_modules/@types` package, which silently dropped jest's `describe`/`it`/`expect` globals across all ~300 test suites (`tsc --noEmit` reported ~30k cascade errors, every one in test files); `backend/tsconfig.json` now declares `"types": ["node", "jest"]` explicitly. Import-based `@types` resolution (express, multer, …) is unaffected by the `types` allowlist, and `src/` proper compiled unchanged — `tsc --noEmit` is back to exit 0 with zero source edits.
- Prisma upgraded 6 → 7 (`@prisma/client` + `prisma` CLI together, both `^7.8.0`), adopting the Rust-free client architecture. The query engine binary is gone — the client now runs a bundled WASM query compiler over a real `pg` connection pool via the new `@prisma/adapter-pg` driver adapter (required in v7: the `datasources`/`datasourceUrl` constructor options were removed). A new `backend/src/utils/prismaClientFactory.ts` is the single construction point for the adapter-backed client (API/worker singleton, scripts, seeds), and the datasource URL moved from `schema.prisma` to the new `backend/prisma.config.ts` (Prisma 7 rejects `url =` in the schema; the config only wires `datasource` when `DATABASE_URL` is set so build-time `prisma generate` works without a database). Operational notes: pool sizing moved from `DATABASE_URL` query params (`connection_limit`/`pool_timeout`, a Rust-engine concept) to pg pool options (`max`/`connectionTimeoutMillis`) fed by the same `DATABASE_POOL_SIZE`/`DATABASE_POOL_TIMEOUT` envs and role-aware defaults; `binaryTargets` was removed from the generator (no engine binaries exist to pin against the container's OpenSSL anymore); Prisma 7 no longer auto-generates the client on `npm install`, so CI typecheck/test jobs gained explicit `npx prisma generate` steps; both Dockerfiles now copy `prisma.config.ts`, and the AIO image keeps a local (not global) `prisma` CLI after prune because `prisma.config.ts`'s `import "prisma/config"` must resolve from the app's `node_modules`. A `backend/package.json` `overrides` entry forces `@hono/node-server` to `^1.19.13` (the Prisma 7 CLI's `@prisma/dev` pins the vulnerable `1.19.11`; GHSA-92pp-h63x-v22m, a moderate serveStatic middleware-bypass) — dev-CLI-only tooling, never in the `@prisma/client` runtime, but pinned patched to keep Dependency Review green.
- Backend `zod` upgraded 3.25 → 4.4 (#154), migrating all usage: `ZodError.errors` (removed in v4) → `.issues` at every route/config site that serializes validation failures, and `z.record(z.unknown())` → `z.record(z.string(), z.unknown())` (v4 requires an explicit key schema). Validation-error response envelopes are unchanged — still `{ error, details: [...issues] }` with the same status codes, and `details` carries the same issue array (`path`/`code`/`message`) it always did, since v3's `.errors` was already an alias of `.issues`. Only the issue _internals_ follow zod 4's format (e.g. default message text like `"Required"` is now `"Invalid input: expected string, received undefined"`, and `invalid_type` issues no longer carry a `received` field) — no consumer in this repo asserts on those internals.
- Backend session store `connect-redis` bumped 7.x → 9.x (#153), migrating the express-session wiring to the v8+ API: the store is now imported as the named export `RedisStore` instead of the v7 default export (v8 dropped the default export; the constructor and its options — `client`, `ttl` — are unchanged, so the `new RedisStore({...})` call site in `index.ts` is untouched). connect-redis 9's hard peer dependency `redis@>=5` is satisfied by the node-redis 6.x client the backend already ships (#149/#158), so no client change rides along; the store's session get/set/destroy/touch path over that client is unchanged from v7's.
- Backend `redis` (node-redis) client bumped 4.x → 6.x (#149), migrating the app off APIs the new major changed or deprecated: graceful shutdown now calls `client.close()` instead of the deprecated `quit()`; the social-presence key scan iterates `scanIterator()`'s new per-page key _arrays_ (under v6 the old per-key loop would have silently collected zero presence keys, emptying the online roster); `set(..., { EX })` TTL options moved to the v6 `expiration: { type: "EX", value }` form; and the Redis lifecycle logging listens for the `end` event the client actually emits (the previous `"disconnect"` listener matched no node-redis event and never fired). Bull (ioredis) and `connect-redis` session wiring are untouched — connect-redis v7's session get/set/destroy/touch path is compatible with the v6 client, and the app never calls the store's scan-based `all`/`clear`/`length` methods.
- Backend `@bull-board/api` and `@bull-board/express` upgraded 6.16.4 → 8.1.2 (#151). No code changes required: the v7 basePath/prefix rework and v8 `dateFormats` `Intl.DateTimeFormatOptions` breaking changes don't touch this codebase's usage (`createBullBoard` + `BullAdapter` + `ExpressAdapter.setBasePath` at `/api/admin/queues`), and the adapter import paths are unchanged. The admin queues dashboard renders as before behind `requireAuth`/`requireAdmin`.
- Frontend toolchain bumps (#148, #99, #98): TypeScript `^5` → `^6.0.3`, ESLint `^9` → `^10.7.0`, and `lucide-react` `^0.577.0` → `^1.24.0`. ESLint 10 removed the deprecated `context.getFilename()` API that `eslint-config-next` 16.2.10's bundled `eslint-plugin-react` 7.37.5 still calls, so `eslint.config.mjs` now wraps the Next configs in `fixupConfigRules` from the official `@eslint/compat` shim (new devDependency, `^2.1.0`) — to be dropped once `eslint-config-next` supports ESLint 10 natively. The install also floated `eslint-plugin-react-hooks` 7.0 → 7.1, whose new `react-hooks/purity` compiler rule joins the existing warn-level debt-control block (one pre-existing `Date.now()`-in-`useMemo` finding in `app/discover/page.tsx`). lucide-react 1.0 removed brand icons, so the YouTube Music settings card's `Youtube` icon is replaced with `SquarePlay`, the closest generic stand-in.
- The frontend's custom streaming proxy (`frontend/server.js` + `frontend/server-proxy.js`, the path every `/api`, `/rest`, and Listen Together socket request takes in production) now runs `http-proxy-middleware` 4.x (from ^3.0.5, #152). v4 ships as ESM (loaded via Node's `require(esm)` — fine on the Node 24 images/CI) and swaps the underlying proxy from the unmaintained `http-proxy` to `httpxy`; the options surface used here (`target`/`changeOrigin`/`ws`/`xfwd`/`timeout`/`proxyTimeout`, `on.error`, `on.proxyReq`, `.upgrade`) is unchanged, so no code migration was needed — verified by the `serverBackendProxy` unit suite plus a live smoke of plain, chunked-streaming, 503 `API_PROXY_UNAVAILABLE`, and 504 `UPSTREAM_TIMEOUT` responses through the real server. Note: hpm v4's `engines` floor is Node `^22.15 || ^24 || >=26`, so the custom server no longer supports Node 20/21 hosts; the package declarations now require Node `>=24.0.0` to match.
- 31 of the 33 `/api/library` error tails now delegate unexpected failures to the shared `errorHandler` middleware via a new `asyncHandler` wrapper (roadmap F1, first tranche). Client-visible change: on an unexpected server failure, these routes' 500 response body is now the error handler's shape — `{"error": "Internal server error"}` in production (previously a route-specific string such as `{"error": "Failed to fetch tracks"}`), message + stack outside production. The status code is unchanged (500), as are all intentional 4xx/2xx responses and the two streaming-related tails (`/tracks/:id/stream`, `/tracks/:id/audio-info`), which keep their previous bodies. `AppError` also gained an optional explicit HTTP status honored by `errorHandler` (explicit status wins over the category map), a generic `ErrorCode.INTERNAL` exists for route 500s, and the handler's unhandled-error log line now includes `req.method` + `req.path` — replacing the per-route catch log context the migration removes, so failing routes remain identifiable in logs. The unused `safeError` helper (a third, parallel error path with zero callers) is removed.
- The backend now runs Express 5 (4.22 → 5.2.1, with `@types/express` ^5; roadmap F49, previously-declined Dependabot #103) as a compatibility-only migration — no error-path or middleware behavior changes. Three route patterns moved to path-to-regexp v8 syntax: the Subsonic catch-all `router.all("*")` → `"/{*splat}"`, the optional cover-art param `"/cover-art/:id?"` → `"/cover-art{/:id}"`, and the streaming shorthand segment route's inline regex constraint `":segmentName([A-Za-z0-9_.-]+\.(?:m4s|webm))"` (syntax removed in v8) → plain `:segmentName` plus a pre-auth guard that `next("route")`s on a pattern mismatch, keeping Express 4's 404-without-auth-check behavior for non-segment paths. Two Express 4 defaults are explicitly restored in `index.ts`: the `extended` query parser (Express 5 flipped the default to `simple`) and `req.body` defaulting to `{}` when no body parser matched (Express 5 leaves it `undefined`, which would have turned ~100 handlers' validation 400s into destructuring 500s). Express 5's `@types` widen `req.params` values to `string | string[]` (splat params), so ~45 route registrations across 19 route files gained explicit param typings (`Request<{ id: string }>` / `router.get<{ id: string }>(…)`) — type-only, named params are always strings at runtime. All Express-adjacent middleware was verified Express-5-compatible without source changes (`@bull-board/express` 6.16.4 itself depends on express ^5.2, `express-session` 1.19, `express-rate-limit` 8.5 peer `>= 4.11`, `swagger-ui-express` 5.0.1); helmet deliberately stays on 7 — the v8 + CSP/HSTS hardening is separate work per the roadmap.
- `GET /api/library/tracks/shuffle`'s large-library path no longer runs a full-table `ORDER BY RANDOM()` scan+sort per request (roadmap F15). It now samples via a new indexed `Track.random` column: pick a uniform pivot in `[0, 1)`, take the next `limit` rows by `random` ascending from that pivot, and top up with a wrap-around query (`random < pivot`) on shortfall — removing the endpoint's raw-SQL site entirely. On the local 15,230-track corpus: `LIMIT 100` p50 ~2.0ms → ~0.7ms, p95 ~4.1ms → ~1.5ms; `LIMIT 1000` p50 ~2.7ms → ~2.0ms, p95 ~3.3ms → ~2.4ms. The old query's cost is dominated by sorting the whole table and stays roughly flat regardless of `limit`; the new query's cost scales with `limit` via the index, so the win is largest at typical shuffle sizes and grows further as the library grows (the old query gets linearly slower with table size; the new one doesn't).
- Spotify/Deezer playlist-import preview matches tracks against the library
  roughly 2.5x faster on a 50-track playlist (≈130ms → ≈52ms median wall-clock
  on a 15,230-track dev corpus), by running the per-track library lookups
  through a bounded-concurrency queue (`p-queue`, concurrency 4) instead of
  one at a time. Discover Weekly's tier-based artist recommendations also
  check library membership via one batched query per generation run instead
  of up to 2 Prisma round trips per candidate artist across the similar-artist
  pool (F13).
- All Node-based Docker images, CI jobs, and package engine declarations now use Node 24 (`node:24-bookworm-slim` for backend/frontend/root-AIO images), replacing the previous 20/24 split. `@types/node` is bumped to `^24` in backend and frontend to match, and the backend `tsconfig` `lib` is raised `ES2020` → `ES2022` alongside, keeping `tsc` clean under `@types/node` 24 (which dropped the legacy compat declarations for post-ES2020 built-ins like `.at()` that the v20 types carried) — the declared lib now matches what the Node 24 runtime actually implements; type declarations only, emitted code and `target` unchanged.
- Similar-tracks and vibe search now surface genuinely related neighbours instead of near-random ones: every pgvector ANN query now applies a configurable `ivfflat.probes` on the same pooled connection (a transaction-scoped `set_config`), fixing recall that was silently stuck at Postgres' default of scanning 1 of the index's 224 lists. New `IVFFLAT_PROBES` env var, default `32` — benchmark-chosen on the local 15,230-track corpus, where it lifts recall@10 from ≈0.26 (probes=1) to ≈0.96 at ~6 ms p95.
- Every Python sidecar image (`ytmusic-streamer`, `tidal-downloader`,
  `audio-analyzer-clap`, `audio-analyzer`) and the all-in-one image now installs
  its dependencies from a committed, hash-pinned lock (`requirements.lock` per
  service; `requirements-aio.lock` for the AIO) via
  `pip install --require-hashes`, so rebuilding a given commit resolves the
  identical transitive dependency tree instead of whatever floated on PyPI that
  day (roadmap F50). Locks are generated per-interpreter with
  `uv pip compile --generate-hashes` (py3.14 for ytmusic/tidal, py3.12 for CLAP,
  py3.8 for the Essentia analyzer; one merged py3.11 lock resolving the analyzer
  and CLAP manifests jointly for the AIO's shared site-packages). The Essentia
  analyzer's `requirements.txt` became its real manifest (it now carries the
  TensorFlow/essentia/numpy pins the Dockerfile previously installed inline), and
  the AIO gained a build-time import smoke. `yt-dlp` and `ytmusicapi` are
  deliberately kept as loose floors (installed after the lock from
  `requirements-exempt.txt`) so a YouTube-side breakage stays a same-day floor
  bump. The `pip-audit` CI lanes now audit the locks (plus a new AIO-lock lane)
  alongside the unchanged loose test-manifest lanes.
- `image-builds.yml` cache exports (`cache-to: type=gha`) no longer fail a leg whose image already pushed. Self-hosted legs (AIO, CLAP) run cache exports for an hour-plus, which can outlive the GHA cache backend's ~1-hour SAS token and die with an Azure Blob 403 (`Signature not valid in the specified time frame`) after the image build itself already succeeded and pushed — turning a green push into a red job. Both `cache-to` sites now set `ignore-error=true`, so a cache-write failure is a warning instead of a job failure (#66).

### Fixed

- The vibe map's `/api/vibe/map` projection worker now loads under tsx dev mode: tsx's loader hooks don't propagate into `worker_threads`, so the `.ts` UMAP worker registers tsx in its own `execArgv` (compiled `dist/` deployments are unaffected).
- Direct Soulseek downloads now require an administrator, matching the existing
  server-side authorization on YouTube acquisition and preventing ordinary
  authenticated users from writing downloaded files into the shared library.
- Backend and frontend transitive dependencies with published same-major
  security fixes are now constrained to patched releases. The overrides cover
  the active YAML/glob/URI/IP/WebSocket/Socket.IO/parser utility advisories
  without forcing breaking direct-dependency downgrades.
- `POST /api/vibe/alchemy` now rejects weight arrays that sum to zero (e.g. all-zero or all-negative weights, which are floored to 0) with a 400 instead of letting a NaN-filled blended vector reach pgvector and surface as an opaque 500.
- The MusicCNN audio analyzer now lets its normal 30-second Redis queue poll finish instead of failing after redis-py's shorter socket deadline. Its socket timeout defaults to 35 seconds, stays at least five seconds above `BRPOP_TIMEOUT`, and can be tuned with `AUDIO_REDIS_SOCKET_TIMEOUT` (#183).
- The frontend proxy no longer adds a new timeout listener to a reused browser connection for every API request. This removes the repeated `MaxListenersExceededWarning` messages while preserving the existing backend response deadlines and streaming behavior (#183).
- The AIO frontend now starts after its build-only dependencies are pruned. `next.config.ts` no longer imports the development-only `@next/bundle-analyzer` package during normal production startup; it loads the plugin only for explicit `ANALYZE=true` builds. The AIO image build now reloads the production Next.js config after pruning so missing runtime config dependencies fail the image build instead of causing a restart loop after deployment (#183).
- CLAP workers no longer spam `Timeout reading from socket` while an empty Redis queue completes its normal blocking poll (#183). redis-py 8 introduced a five-second default socket timeout, which raced soundspan's five-second `BLPOP`; the queue connection now uses a bounded 10-second read timeout with a five-second safety margin above `SLEEP_INTERVAL`. Operators can tune it with `CLAP_REDIS_SOCKET_TIMEOUT`; unsafe lower values are clamped to `SLEEP_INTERVAL + 5`.
- The animated player UI (the mini/overlay/full-player shell) no longer
  re-renders 4×/second during playback — smoother UI with less battery drain and
  jank on mobile. The player render root now subscribes to the granular playback
  _state_ context instead of the merged clock hook, and the engine clock is
  published to React state at display-second granularity while a full-precision
  clock is preserved for seek-lock and resume/progress persistence (roadmap F12
  items A+B).
- Documentation and agent-context truth pass from the 2026-07-10 drift audit (#58).
  The modernization roadmap header no longer claims long-merged PRs are awaiting
  merge (the nine Wave-1 continuation PRs merged 2026-07-08; F53 flipped to 🟡
  partial with the Node 20-vs-24 split documented), and its links to a
  never-committed standalone audit-findings file are gone. `ARCHITECTURE.md` now
  states the real auth model (Bearer JWT + `X-API-Key`, not a JWT cookie), the
  real local-stream route (`GET /api/library/tracks/:id/stream`), Bull v4 (not
  BullMQ), and the sidecars' actual no-inbound-auth posture. `TEST_MATRIX.md`'s
  pattern command runs as pasted on Jest 30 (`--testPathPatterns`); `TESTING.md`
  documents the 141 real sidecar pytest functions; `DATA_MODEL.md` says 57
  models / 1248 lines; `CONFIGURATION_AND_SECURITY.md` says `sameSite=lax` and
  `/api/admin/queues`. `ENVIRONMENT_VARIABLES.md` gains `STREAMING_ENGINE_MODE`,
  `FANART_API_KEY` (with its env-only enrichment-path caveat), `YT_DOWNLOAD_DIR`,
  `YT_DOWNLOAD_CONCURRENCY`, `YTMUSIC_LANGUAGE`, and
  `YTMUSIC_HOME_FILTERED_SHELVES`, and corrects `REDIS_FLUSH_ON_STARTUP`'s
  raw-image default (`true` — FLUSHALL on boot — vs the `false` the compose
  files and Helm chart pass explicitly). `UPGRADING.md` gains the 1.8.0
  native-engine-default entry (set `STREAMING_ENGINE_MODE=howler` to stay on
  the legacy engine). `FEATURE_INDEX.json` catches up to 1.8.0 (YouTube
  downloads, native audio engine, queue and playlist reordering);
  `docs/README.md` indexes five previously unlisted docs; the kima-hub adoption
  report is bannered ADOPTED with code evidence; and the remaining phantom file
  references (the `.awm/awm-work-loop.md` feature-plans link, CLAUDE.md's
  assets note, two never-committed ADR links) point at real files or say so.
- A duplicate or concurrent Lidarr `Grab` webhook (the same download delivered
  or retried twice) no longer 500s at `POST /api/webhooks/lidarr`.
  `onDownloadGrabbed` now catches the partial-unique-index violation
  (`DownloadJob_targetMbid_active_unique`) that a racing grab triggers on
  either the matched-job update or the tracking-job create, and resolves with
  the winning job's id instead of throwing — Lidarr sees an idempotent
  success instead of an error and stops retrying the webhook (roadmap F23).

### Security

- `/api/releases` (`GET /radar`, `/upcoming`, `/recent`, `POST /download/:albumMbid`) now requires authentication end-to-end (`router.use(requireAuth)`), matching what its own `@openapi` docs already claimed (`sessionAuth`/`apiKeyAuth` + a `401` response) but the code never enforced — any anonymous caller could previously read Lidarr/library release-radar data. One frontend consumer exists — `app/releases/page.tsx` calls this router via raw `api.request()` (`/releases/radar`, `/releases/download/:albumMbid`) — and is unaffected: the page only mounts inside `AuthenticatedLayout` (`/releases` is not a public path, so its fetch never fires unauthenticated), and `ApiClient.request()` always attaches the stored Bearer token, with the shared 401 refresh-and-retry fallback behind it.
- Offline downloads/cache and listening-state ("Continue Listening") endpoints no longer run with an undefined user id — which, on three of them, meant no per-user scoping at all. All 8 handlers across `offline.ts` (`:53,196,252,337,387`) and `listeningState.ts` (`:59,127,181`) read `req.session.userId!` as their only source of the user id — always `undefined` in practice, since both routers authenticate via `requireAuth`, which populates `req.user`, never `req.session`. Five of the eight fed the undefined id into unique-keyed Prisma lookups, which reject an undefined selector, so those endpoints simply 500'd. The other three passed it into non-unique `where` filters, and Prisma silently drops `undefined` filter keys: `GET /api/offline/albums` listed **every** user's cached tracks, `DELETE /api/offline/albums/:id` deleted **every** user's cached tracks for the album, and `GET /api/listening-state/recent` returned **every** user's listening states. All 8 now read `req.user!.id`, restoring per-user scoping (roadmap F11 step 1; the dead session-auth branch itself and the rest of the auth-resolver consolidation remain open). Calibration: on the typical single-operator deployment the visible symptom was the five 500s; on multi-user instances the three filter endpoints were cross-user data exposure and cross-user deletion.

### Admin/Operations

- `.github/dependabot.yml` now suppresses only the two proven Node toolchain ceilings from the 2026-07 dependency review: `@types/node` majors in both backend and frontend stay aligned with the Node 24 runtime images (#181/#198), and backend TypeScript 7 stays deferred while ts-jest 29.4.12 peers `typescript >=4.3 <7` (#180). Python analyzer and CLAP updates remain visible so runtime-and-lock modernization paths are not silently closed; the header's yt-dlp/ytmusicapi never-ignore rule is untouched.

- Database migration `20260711012100_add_track_random_sample_column` (roadmap F15) now adds `Track.random` nullable, installs the `random()` default, backfills existing rows, validates nullability, and creates the btree index `CONCURRENTLY`. This avoids the original volatile-default table rewrite and write-blocking index build while preserving the final `NOT NULL` column, generated default, and index.

### Security

- The two HTTP sidecars (`ytmusic-streamer`, `tidal-downloader`) now require inbound authentication (roadmap F31, ⚠️ breaking). Both mount an app-wide FastAPI dependency that rejects any request without the matching `x-internal-secret` header and **fails closed** when `INTERNAL_API_SECRET` is unset (403), mirroring the backend's F30 internal-auth guard; `/health` stays exempt so k8s probes and the backend's own health checks keep working, while the FastAPI schema/docs routes (`/docs`, `/redoc`, `/openapi.json`) — registered outside the auth dependency's reach — are disabled outright (404) so they can't disclose the API schema unauthenticated. `ytmusic-streamer` additionally validates the `user_id` query param (`[A-Za-z0-9_-]{1,64}`, else 400) before building any credential-file path, closing a path-traversal hole in `/auth/restore` and `/auth/clear`. The backend now sends the shared secret (sourced via `config.ts`) on all four sidecar clients plus the previously-bare TIDAL `/user/auth/status` probe. `docker-compose.yml` and the Helm chart wire `INTERNAL_API_SECRET` into both sidecars automatically; custom deployments must set it to the same value on the backend and both sidecars or sidecar calls fail closed — see `docs/UPGRADING.md`.
- Every build-time ML model download now verifies a pinned sha256 digest and fails the build on mismatch, across all three Dockerfiles that fetch models (`services/audio-analyzer/Dockerfile`, `services/audio-analyzer-clap/Dockerfile`, and the root AIO `Dockerfile`, which duplicates both) — a compromised, MITM'd, or silently re-published upstream artifact can no longer be baked in as model weights undetected (roadmap F38). The CLAP checkpoint download (per-service + AIO) also switched from the mutable `resolve/main` Hugging Face ref to an immutable pinned repo commit. Corrected two stale size comments discovered while measuring the digests: the CLAP checkpoint is actually 2,352,471,003 bytes (~2.35 GB), not the repo's previous "~600MB" comment; the 10 Essentia `.pb` models total ~4MB, not "~200MB".

## [1.8.0] - 2026-07-10

### Added

- Queue ("Now Playing") drag-and-drop reordering (#51): the grip handle on each upcoming queue row — previously decorative — now actually drags, with the same hover-reveal handle, drop-indicator line, and pure drop math as playlist reordering. Podcast episode rows in the queue gained the same handle. Reorders route through a new `moveQueueItem` primitive shared with the Move up/down actions, which also fixes a latent bug: the old move handlers didn't remap the shuffle order, so moving tracks while shuffle was on silently corrupted which tracks would play next. Upcoming items only (the playing row and history stay fixed) and disabled in Listen Together sessions, matching the existing move semantics.

### Fixed

- Queue auto-advance can no longer land on a silently paused next track (#53). Track-end advancement now _declares_ play intent — the end handler stamps a bounded (30s) intent that the next load consumes for its autoplay decision — instead of inferring it from transient UI playing state, which raced the element's `pause`→`ended` event pair under the native engine (the element's pause fires before ended, so both the isPlaying mirror and `engine.isPlaying()` could read false by load time). And when autoplay is rejected with `NotAllowedError` in a hidden tab (auto-advance while tabbed away), the native engine now retries `play()` once on the hidden→visible transition instead of sitting silent until a user gesture; the one-shot gesture retry stays armed as the fallback, and a user pause in between is respected.
- Clearing the queue actually sticks now (#52). `DELETE /api/playback-state` removed only the caller's device row, while `GET /api/playback-state` still fell back to the shared pre-device `legacy` row and opportunistically re-migrated it onto the device — so the next playback-state poll resurrected the entire cleared queue within a minute. An explicit clear now deletes the legacy row along with the device row; the GET fallback's legacy migration for genuinely new devices is unchanged.
- Repaired the five backend radio test failures that shipped silently with 1.7.0's generation-diversity work (#46): the library route tests' config mock lacked the new `generationDiversity` block, their mock chains didn't account for the diversify stage's artist lookup query, and the vibe random-filler matcher still required the `take` parameter that #46 replaced with uniform sampling. The backend "Tests + Coverage" job is a non-blocking visibility job, so the failures never turned a run red — worth revisiting alongside the CI gating gap tracked in #54.

### Changed

- The native `<audio>`-element engine is now the **default** playback engine for everyone (`DEFAULT_STREAMING_ENGINE_MODE = "native"`), after soaking as the 1.7.0 opt-in. Deployments with no `STREAMING_ENGINE_MODE` set switch to the native engine on upgrade; set `STREAMING_ENGINE_MODE=howler` to stay on the legacy engine (it remains fully supported as the gated fallback, and Android WebView deployments are still pinned to it automatically). The container entrypoints and docs now report `native` as the primary default.

## [1.7.0] - 2026-07-10

### Added

- Contributor toolchain baseline (#8): a root `package.json` provides one-command orchestration — `npm run setup` (contract build + both app installs, in the right order), `npm run verify` (reproduces every CI gate: backend coverage, frontend lint/build/coverage, helm render) — and the required Node version is now declared everywhere (`engines: >=20.9.0` in all three packages, `.nvmrc` pinned to 24). The root package is deliberately not an npm workspace so per-package lockfiles, Docker image layer caching, and CI stay untouched; full workspace conversion remains open under #8.
- Playlist reordering (#27): playlist owners can drag tracks by the grip handle that appears on row hover (desktop), or use the Move up / Move down / Move to top actions in each row's overflow menu (all devices, and the accessible path). Reorders apply optimistically and persist through the existing `PUT /api/playlists/:id/items/reorder` endpoint.
- Native `<audio>`-element playback engine as a fourth pluggable backend (#42), opt-in via `STREAMING_ENGINE_MODE=native` (Howler remains the default and the gated fallback). The engine owns a single audio element for its whole life — assigning `src` synchronously stops the old stream before the new one exists, which makes double-play structurally impossible within the engine — and keeps all playback decisions in a pure, unit-tested state machine (`nativeAudioElementPolicy`). It uses native `ended` for end detection (works under background timer throttling), queues seeks issued before readiness (podcast/audiobook resume-at-position), suppresses stale positions with a 300 ms seek mark instead of lock timers, bounds all automatic retries so they exhaust into an explicit error, arms exactly one gesture retry on autoplay `NotAllowedError`, classifies stale-token errors after a long pause separately from genuine network failures (recovering by reloading the source at position), and preserves media on background network errors so the existing foreground recovery can retry. Engine selection precedence is explicit and tested: Android WebView stays pinned to Howler (crackling fix), and the Tauri auto-upgrade never fires while native mode is active. The one sanctioned `AudioContext` path is a lazily-established bridge gated to iOS standalone PWAs only (WebKit bug 261858); desktop/Android/iOS-Safari keep the bare-element hi-res pipeline. Listen Together followers no longer autoplay track loads from local playing state — follower playback starts exclusively via the synchronized play-at/delta resume, eliminating an audible blip of track-start audio before the ready gate paused it on every follower track change. All playback client metrics are now tagged with `engineMode` (the deployment flag / rollout cohort) and `activeEngine` (the engine actually driving playback at the moment of the event — the two legitimately diverge under platform pins, the Tauri upgrade, and per-source videojs routing), so the two engines are comparable during soak and selection-policy anomalies are visible. See `docs/NATIVE_AUDIO_ENGINE.md`.
- Worker event-loop stall watchdog (#43), with two attribution paths. Stalls the loop recovers from: the worker samples `monitorEventLoopDelay` and, when a stall exceeds the warn threshold (default 1s, `WORKER_EVENT_LOOP_WARN_MS`), logs the Bull jobs active at that moment. Stalls that end in a liveness kill: the watchdog's interval can never fire while the loop is pegged, so the heavy queues (`worker-scheduler`, `library-scan`) log an unconditional `job-start` breadcrumb — the last log line before the kill names the culprit. Sample cadence is configurable via `WORKER_EVENT_LOOP_SAMPLE_MS` (default 5s).

### Fixed

- Genre radio, auto-mixes, and every other generated queue are no longer dominated by the same 1-3 artists (#46). All generation surfaces now select through one shared damped-proportional artist allocator (each artist weighs `n^alpha`, default alpha `0.5`, under a hard per-artist ceiling, default 30% of queue size — both env-tunable via `GENERATION_ARTIST_WEIGHT_ALPHA` / `GENERATION_ARTIST_SHARE_CEILING`), so large discographies still carry more weight than one-hit wonders without ever being a majority. Pool construction biases fixed everywhere: genre radio prefers track-level genre evidence (Last.fm track tags, Essentia) over whole-discography artist tags and samples pools uniformly instead of taking a deterministic unordered slice (decade/mood/workout/discovery/favorites radio and the vibe fallbacks likewise); the mix artist-cap's refill-after-relaxation no longer un-caps itself (a shorter diverse playlist beats a full-length dominated one); mood buckets sample a 500-track quality band instead of a deterministic top-100; the Subsonic `getSongsByGenre` alphabetical slice became a day-stable seeded shuffle (pagination stays coherent within a day); and the frontend's no-op client-side "diversifier" was removed (diversity is enforced server-side). Daily/weekly mixes remain deterministic per seed. The playlist-diversity baseline script now also asserts the weighting bound on its artist-skewed stratum.

### Changed

- The Helm chart's backend-worker liveness probe gets busy-loop headroom: `timeoutSeconds` 10 → 25 and `failureThreshold` 3 → 4 (~2 minutes of sustained event-loop saturation before a kill, up from ~90 seconds). `/health/live` answers unconditionally, so probe timeouts indicate a busy single-threaded worker, not a dead one; true deadlocks still get killed.

## [1.6.1] - 2026-07-08

### Fixed

- The empty-string overwrite hazard is closed for **all** stored secrets, not just TIDAL. `POST /api/system-settings` now treats every encrypted secret field (`lidarrApiKey`, `lidarrWebhookSecret`, `openaiApiKey`, `fanartApiKey`, `lastfmApiKey`, `audiobookshelfApiKey`, `soulseekPassword`, `spotifyClientSecret`, `ytMusicClientSecret`) as write-only with explicit semantics: a non-empty value replaces the secret, an empty string is a no-op (so a settings-form round-trip can never wipe a stored credential), and `null` explicitly clears it. The guard iterates the canonical `ENCRYPTED_SETTINGS_COLUMNS` list, so future secret columns are covered automatically, and the post-save consumers (`.env` file sync, Lidarr webhook auto-configuration) resolve the same effective values — previously the `.env` sync wrote `null` over `LIDARR_API_KEY`/`FANART_API_KEY`/`OPENAI_API_KEY`/`AUDIOBOOKSHELF_API_KEY` on the identical empty-string round-trip. Note: clearing a secret from the settings UI (by emptying the field) is no longer possible — disable the service instead, or send an explicit `null` via the API. The Soulseek connection is also no longer bounced when the settings form round-trips an empty password.
- Library scans no longer starve the worker's event loop and get the worker killed. The 1.6.0 opus-duration fix made every file pay for a full-file `duration: true` parse; with the scanner's 10-way concurrency a large scan pegged the single Node thread for minutes, so Bull couldn't renew job locks ("Missing lock"/"job stalled" errors, scans endlessly re-queued) and the liveness probe timed out until the kubelet killed the worker — on repeat, on both replicas. The scanner now does a cheap header-only parse first and pays for the full-file parse only when the header lacks a duration (ogg/opus, e.g. YouTube downloads), preserving the 1.6.0 fix at a fraction of the cost.
- "Remove from playlist" works again (#34). The playlist page reads through the React Query cache, but the remove handler never updated or invalidated it after the DELETE succeeded, so the track stayed visible with no feedback (its sibling pending-track handler invalidated correctly, which is why only regular removals appeared broken). The removed row now disappears from the cache immediately (matching the backend's item-id-first/track-id-fallback semantics), the playlist is refetched for authoritative state, and a failed removal now shows an error toast instead of being logged silently.
- The "When Primary Source Fails: Skip" setting is now honored when the primary download source is unavailable _before_ dispatch. Previously the album download processor silently rerouted to any other available source (which is how downloads configured TIDAL-primary-with-Skip ended up in Lidarr); now an unavailable primary with Skip fails the job with a clear error, an explicitly configured fallback is dispatched only if that fallback service is itself available (failing the job otherwise, even when a third source is up), and only legacy settings rows with no stored fallback preference keep the old auto-detect rerouting. Pre-existing limitation, unchanged by this fix: manual album downloads have two dispatch pipelines (TIDAL, and the Lidarr-backed download manager), so a non-TIDAL selection — including a `soulseek` fallback — is still executed by the Lidarr-backed manager.
- Saving system settings can no longer silently wipe the admin TIDAL download connection. `POST /api/system-settings` previously accepted `tidalAccessToken`/`tidalRefreshToken`/`tidalUserId` and wrote whatever the settings form round-tripped — so any Save from a page loaded before (or without) the device auth overwrote the stored tokens with empty values, after which downloads silently rerouted away from TIDAL. These credential fields are now ignored by the general settings save and are managed exclusively by the `/api/system-settings/tidal-auth` device flow.

### Security

- `GET /api/system-settings` no longer returns decrypted TIDAL access/refresh tokens to the browser. The response now carries a `tidalConnected` boolean instead, and the settings UI derives TIDAL connection status from it (previously it inferred "connected" from `tidalUserId`, which survives a token wipe and could show a connected state with no working credentials).

## [1.6.0] - 2026-07-08

### Added

- YouTube URL paste support on the search page: paste any YouTube link to stream it instantly or — as an admin — download the audio into your music library for offline listening (great for long DJ sets). Downloads run as background jobs with live progress on the preview card; the server watches each job and imports the file with a library scan when it finishes, even if you navigate away mid-download. Pasted-video playback survives queue restore and cross-device resume. Requires the ytmusic-streamer sidecar with the shared music volume mounted (`/music`, configurable via `YT_DOWNLOAD_DIR`); Helm deployments need an RWX music volume in multi-node clusters.
- Coarse feature flags for the ML/recommendation subsystems, all defaulting ON: `AUDIO_ANALYSIS_ENABLED` (audio analysis queueing, mood buckets, `/api/analysis`, `/api/vibe`), `DISCOVERY_ENABLED` (Discover Weekly cron/processors, `/api/discover`, `/api/recommendations`), and `AUTO_PLAYLISTS_ENABLED` (Made For You mixes, `/api/mixes`). Disabled prefixes stay rate limited and return `404` with `code: FEATURE_DISABLED`, the matching background workers are not registered, and enrichment completion ignores audio/CLAP work while audio analysis is off. The CLAP analyzer machine callbacks (`/api/analysis/vibe/failure`, `/api/analysis/vibe/success`) remain mounted so in-flight analysis work can still report results.
- `GET /api/system/features` now reports the configured `audioAnalysis`, `discovery`, and `autoPlaylists` flags alongside the detection-based fields; the frontend hides the corresponding home and Explore sections (Recommended, Discover Weekly, mixes, mood pills, mix Refresh actions), pages (`/discover`, `/mix/[id]`, `/vibe`), and TV Discovery nav link when a flag is off.
- Helm chart values `config.features.audioAnalysis` / `config.features.discovery` / `config.features.autoPlaylists` (default `true`) that render the new env vars on the backend, backend-worker, and AIO workloads.
- Mixed-media play queue: podcast episodes and music tracks now coexist in one queue. Queue music behind a playing episode (or queue episodes behind music) without interrupting what is playing; next/previous and auto-advance walk the queue across media types.
- "Play next" and "Add to queue" actions for podcast episodes via a new episode overflow menu on the podcast page (blocked inside Listen Together sessions, which remain music-only).
- Player queue panels (overlay player and `/queue` page) render episode entries with podcast cover art and show titles, and can play or remove them like tracks.
- Persisted playback state (server and local) round-trips mixed queues; queues saved by older clients are migrated as music tracks automatically.

### Fixed

- Invite-code registration is now race-safe. The use-count check and increment were separated (check read before the transaction, increment unconditional), so two concurrent registrations on a single-use code could both succeed and push `useCount` past `maxUses`. Consumption is now an atomic conditional update (`useCount < maxUses`) inside the registration transaction; if no use remains the transaction aborts and no account is created.
- The `library-scan` queue no longer grows Redis unbounded. Most enqueue sites added scan jobs without retention options, so completed/failed records accumulated forever. The queue now defaults to keeping the last 100 completed (still enough for the recent-job status lookup) and 200 failed jobs.
- Discover Weekly generation failures are no longer recorded as success. The job processor swallowed exceptions (Last.fm/MusicBrainz outage, no seeds, DB error) into a resolved `{ success: false }` payload, so Bull marked the job `COMPLETED`, never retried it, and it was invisible in bull-board. The processor now re-throws, and the `discover-weekly` queue retries up to 3× with exponential backoff. The default recommendation path is idempotent per (user, week), so a retry replaces rather than duplicates the batch.
- Auto-generated mixes (High Energy, Late Night, Happy, Melancholy, Dance Floor, Acoustic, Instrumental, mood, Road Trip, Key Journey) now shuffle with a seeded Fisher-Yates instead of a biased `Array.sort()` comparator that returned a stateful value — a non-transitive comparator V8 evaluates into a skewed, non-uniform ordering. Mixes stay deterministic per day; Key Journey now seeds each musical key independently so per-key picks aren't correlated.
- Audio file streaming uses `stream.pipeline()` instead of a raw `pipe()` with hand-rolled teardown, so read errors and client disconnects propagate and destroy both streams cleanly (a client aborting mid-stream is no longer logged as a server error). Soulseek download timeout cleanup and post-download verification no longer block the event loop with synchronous `fs` calls (`existsSync`/`unlinkSync`/`statSync` → async `rm`/`stat`).
- Bulk YouTube downloads (paste a channel/playlist → "Download all") now land coherently instead of scattering. A **channel** download is collapsed under one artist (the channel) — its videos no longer fragment across per-DJ artists or "Unknown Artist" — by stamping the channel as artist/album-artist/album. A **playlist** download keeps each track's native artist, since playlists are commonly multi-artist collections, so the real artists are preserved. Either way the tags are written with ffmpeg (stream copy, no re-encode) rather than mutagen, because mutagen-written Vorbis tags were silently unreadable by the library scanner's metadata parser and kept those files from importing at all.
- The library scanner now reads opus/ogg track durations (`parseFile` is called with `{ duration: true }`), fixing YouTube-downloaded (and other opus) tracks that imported with a 0:00 run-time.
- Service-worker image cache keys no longer include the rotating auth token, so cached cover art survives the daily token rotation instead of being re-downloaded every 24 hours.
- Pausing playback while the lazy-loaded Video.js engine chunk is still downloading now completes the pending track load with autoplay suppressed (instead of silently dropping it), and pressing play during the download starts the queued track once ready rather than restarting the previous source from position 0; stopping still cancels the pending load, and the previously playing track is halted immediately when a segmented stream is selected.
- The custom server's backend proxies (`/api`, `/rest`, Listen Together socket) now register their error handlers through the http-proxy-middleware v3 `on.error` API, restoring the structured 503 JSON response (`{ error, code }`) when the backend is unreachable — the previous v2-style `onError` option was silently ignored, so clients received hpm's plain-text default error instead.
- Playing an episode from the podcast page while a queue is active now merges the episode (plus its not-yet-queued newer episodes) into the queue after the current item instead of replacing the whole queue, so queued music survives.
- Skipping away from an episode before its saved-progress lookup finishes no longer seeks (and seek-locks) the newly playing item to that episode's resume position.
- Skipping away from a playing episode (next/previous, play-now, queue jump, or picking another episode) now saves its listening position first, so manual skips no longer silently lose up to ~30s of podcast progress.
- Advancing the queue into a partially-listened episode now waits for the saved-progress lookup (bounded by a 2s budget) and starts the stream at the resume position, instead of starting at 0:00 and racing a post-load seek that could be dropped.
- Completed YouTube downloads no longer enqueue one full-library scan **each**: scans are coalesced so a bulk playlist/channel download triggers at most one queued scan at a time, plus exactly one follow-up scan for files that finish while a scan is already running (previously a 200-item "Download all" queued ~200 serial full-library rescans).
- Albums are now resolved by **release-group MBID first** during scans, so two different albums that share a title (e.g. two self-titled albums by different artists in a compilation-heavy library) no longer merge into one. Albums wrongly merged by the 1.5.0-and-earlier logic do not separate on a routine rescan (unchanged files are skipped) — force a full re-scan (or touch the files) to apply the corrected grouping retroactively.
- The library scanner no longer crashes (and no longer flags files `UNREADABLE_METADATA` on every rescan) when a tagged file's release group already exists under a different artist row — common for compilations without `albumartist` or inconsistent "A & B"/"B & A" artist tags. The artist-scoped album lookup now falls back to the global release-group MBID lookup, and album creation recovers from unique-constraint races the same way artist creation already did.
- Untagged files in a folder whose tagged siblings created a real album no longer split into a duplicate same-titled album; they now title-match the artist's existing albums. The same forced-full-re-scan note as above applies for retroactive fixes.
- Disabled ML subsystems answer with their documented contract again: with `AUDIO_ANALYSIS_ENABLED=false`, `/api/analysis/*` returns `404` with `code: FEATURE_DISABLED` instead of `403` (the internal-secret guard is now scoped to the two CLAP callback routes rather than the whole router).
- Removing the currently-playing last queue item no longer silently discards the playing episode's listening position; the next item starts through the shared resume path (partially-listened episodes resume instead of restarting at 0:00).
- Queueing an album while a podcast episode is playing with shuffle on now actually shuffles the seeded queue (it previously seeded sequential play order).
- Rapidly pressing next past a podcast episode now works: the queue index advances immediately instead of blocking on the episode's saved-progress lookup (which could hold the skip for up to 2s and re-land on the same episode), and two rapid "Add to queue" actions no longer produce a shuffle order that skips one of the added items.

### Changed

- Cover art is now resized server-side to the requested size (snapped to a 64–768px allowlist, never upscaled) and served as WebP when the browser supports it, instead of shipping multi-megapixel originals to thumbnail-sized renders. Resized variants are cached in Redis per size+format for both external and native (on-disk) covers — native variants are keyed by file identity (path, mtime, size) so conditional revalidations are answered without re-decoding.
- All `/api` traffic is now streamed through the custom server's proxy (like `/rest` and the Listen Together socket) instead of being buffered by a Next.js route handler, preserving backend gzip compression and response streaming. The route handler remains as a fallback.
- The Video.js segmented-playback engine is lazy-loaded only when a DASH/segmented stream is selected, removing ~730 kB of JavaScript from every page's first load (home route JS: 2065 kB → 1336 kB).
- Social presence and notification/download polling now pause while the app tab is hidden and refetch immediately when it becomes visible again, cutting background network chatter on mobile.
- Docker Compose (split-stack `backend`/`backend-worker` and AIO) now forwards the `AUDIO_ANALYSIS_ENABLED`, `DISCOVERY_ENABLED`, and `AUTO_PLAYLISTS_ENABLED` feature flags from `.env` (default `true`), so setting them actually reaches the containers — previously only Helm deployments could use the flags advertised in `.env.example`.
- The custom server's streaming `/api` proxy honors the configurable time-to-first-byte timeouts again: `PROXY_REQUEST_TIMEOUT_MS` (default 20s) and `PROXY_IMPORT_PREVIEW_TIMEOUT_MS` (default 90s), answering `504` with `code: UPSTREAM_TIMEOUT` like the previous route handler — the proxy migration had silently replaced them with a fixed 120s inactivity timeout and a `503`.

### Security

- The `ALLOWED_ORIGINS` allowlist is now **enforced**. When it is configured, a cross-origin request from an unlisted origin is denied instead of being logged and reflected back anyway (which, combined with `credentials: true`, silently made the knob a no-op). Behavior is unchanged for the self-hosted default: with no `ALLOWED_ORIGINS` set, all origins are still allowed. The origin decision is now a unit-tested `isOriginAllowed` helper.
    - **Upgrade note:** `docker-compose.yml` ships `ALLOWED_ORIGINS` with a localhost-only default (`http://localhost:3000,http://localhost:3030`). Deployments using the default same-origin `/api` proxy are unaffected, but if your browser talks to the backend on a **different origin** (`NEXT_PUBLIC_API_URL` set, or `NEXT_PUBLIC_API_PATH_MODE=direct`) and you access the app from a LAN IP or reverse-proxy domain, you must set `ALLOWED_ORIGINS` to include that origin or API requests will fail CORS preflight after upgrading.
- `ALLOWED_ORIGINS` enforcement now also covers the credentialed CORS paths that reflected any request origin: audio stream responses (`audioStreaming`), cover art responses (`/api/library/cover-art`), and the Listen Together socket.io HTTP long-polling transport. Unset-`ALLOWED_ORIGINS` (self-hosted default) behavior is unchanged: all origins allowed. In all three paths, "denied" means the CORS response headers are omitted — the request itself is still served, so same-origin traffic and requests proxied through the frontend server are unaffected by the allowlist; only genuinely cross-origin browser access from an unlisted origin is blocked (by the browser). Note that WebSocket connections are not subject to CORS at all; the Listen Together socket does not rely on origin checks there — its handshake requires a JWT supplied by application JavaScript (`handshake.auth.token`, never a cookie), which cross-site pages cannot obtain.
- YouTube downloads are now **admin-only, enforced server-side**: `POST /api/youtube/download`, the download status/list endpoints, and cancel all require the admin role (streaming and URL preview remain available to every authenticated user), matching the app's existing downloads model. The download buttons, "Download all", and the YouTube downloads view are hidden for non-admin users, and non-admins no longer poll the downloads endpoints.
- The ytmusic-streamer sidecar no longer accepts a caller-supplied `output_dir` on `/yt/download`; files are always written under the configured `YT_DOWNLOAD_DIR`. The backend additionally validates the YouTube `videoId` format (`[A-Za-z0-9_-]{11}`) before contacting the sidecar.
- External cover art fetching now caps the response size (15 MB) while streaming and decodes with an explicit sharp `limitInputPixels` (50 MP), so an oversized or decompression-bomb image fails fast instead of exhausting pod memory.
- Internal CLAP analyzer callbacks (`/api/analysis/vibe/failure`, `/api/analysis/vibe/success`) now **fail closed**. The shared-secret check is enforced by a dedicated `requireInternalSecret` middleware that rejects every request when `INTERNAL_API_SECRET` is unset — previously an unset secret combined with a missing header satisfied `undefined !== undefined` and bypassed authentication entirely — and compares the provided secret in constant time.
- Device linking (`POST /api/device-link/verify`) is now race-safe and rate-limited on the stricter tier. The unauthenticated endpoint checked `usedAt`, created a full-privilege API key, then separately marked the code used — with no transaction, so two concurrent verifies of one code could both pass the check and both mint a key (TOCTOU). The code is now claimed with an atomic conditional update (`usedAt: null`) inside a transaction before any key is minted; only the request that wins the claim issues a key, and a lost claim rolls back and returns `400` without creating one. The route also moved from the lenient general `apiLimiter` to `authLimiter`, matching its sensitivity as an unauthenticated credential mint.
- The Helm chart no longer regenerates secrets on every upgrade. `SESSION_SECRET`, `SETTINGS_ENCRYPTION_KEY`, `INTERNAL_API_SECRET`, and `POSTGRES_PASSWORD` used a bare `default (randAlphaNum …)`, which re-rolls on every `helm upgrade` — a routine upgrade invalidated all sessions/JWTs, made every AES-encrypted setting (Lidarr/OAuth/Subsonic/2FA) undecryptable, and desynced the Postgres password from an initialized data dir. The chart now looks up the existing in-cluster Secret and reuses its values, generating only on first install (precedence: explicit `secrets.*` → live Secret value → generated). Installs using `secrets.existingSecret` or pinned `secrets.*` are unchanged. See `docs/UPGRADING.md` for recovery steps if a prior upgrade already rotated your keys.
- Stored settings (integration API keys, OAuth tokens, 2FA/Subsonic secrets) are now encrypted with **authenticated AES-256-GCM** behind a versioned envelope (`v2:…`) and a per-value scrypt key derivation that uses the full key entropy. Decryption of a `v2` value now **fails closed**: a tampered or forged ciphertext throws instead of being returned as cleartext, and the previous CBC format silently truncated the documented 44-char key to 32 chars. Existing legacy (`v1`/AES-CBC) data still decrypts unchanged, and every save re-writes a value as `v2`, so the migration is transparent. A new admin endpoint `GET /api/admin/secrets-status` reports how many values are still on the legacy cipher, and `scripts/migrate-settings-to-gcm.ts` re-encrypts them in bulk (forward-only, dry-run by default). See `docs/UPGRADING.md`.
- The Lidarr webhook (`POST /api/webhooks/lidarr`) is now **rate-limited** (it was completely unthrottled) and **no longer triggers an unconditional full-library scan per event** when a download doesn't match a known job — previously a stream of unmatched webhooks could spam expensive full scans on an unauthenticated, reachable endpoint. Unmatched (external) imports still get scanned, but through a **coalesced** scan: a stable queue job id collapses any burst of webhooks into a single queued scan (there is no periodic scan to fall back on, so dropping the scan entirely would strand external imports). The webhook secret check stays fail-closed when a secret is configured; when none is set the request is still accepted (to avoid silently breaking existing Lidarr integrations) but is now rate-limited and logs a loud warning urging you to configure one. See `docs/UPGRADING.md`. (Making secret auth the hard default — which requires auto-generating the secret and reconfiguring Lidarr — is tracked as a follow-up.)
- The outbound-URL (SSRF) guard now **resolves DNS and range-checks every resolved IP** at the points the backend fetches an untrusted URL: podcast/RSS feed fetches (each redirect hop is followed manually and re-validated), the image proxy and its redirect hops, and podcast cover downloads (redirects disabled). The previous check was string-only, so a public-looking hostname whose DNS records point at a private/loopback/link-local address sailed through. The blocked ranges now cover all of `127.0.0.0/8` and `0.0.0.0/8` (previously only the exact literals `127.0.0.1`/`0.0.0.0` were rejected, so e.g. a DNS answer of `127.0.0.53` passed). Admin connection tests (Lidarr, Audiobookshelf, etc.) intentionally keep the string-only check so Docker-network and LAN hostnames keep working — those endpoints are admin-only. Residual: resolution happens at check time (DNS-rebinding window); pinning the resolved IP into the request agent is a tracked follow-up.
- Session cookies are now **`secure` by default in production**, and the reverse-proxy trust level is configurable. The cookie `secure` flag was opt-in via a raw `process.env.SECURE_COOKIES === "true"` (defaulting off), so a production deploy that forgot the flag silently shipped non-secure cookies; it now defaults to `true` when `NODE_ENV=production` and is resolved through `config.ts` (set `SECURE_COOKIES=false` for an HTTP-only local-network deploy). `trust proxy` was hardcoded to `true` (trust every hop), which let a client spoof `X-Forwarded-For` to evade per-IP rate limits; set `TRUST_PROXY_HOPS` to your real reverse-proxy depth (usually `1`) for spoof-resistant client-IP resolution. The default remains trust-all to preserve existing multi-hop setups. (Helmet already ships CSP and HSTS by default — unchanged.)
- JWT verification now **pins the algorithm** to `HS256`. All auth-class `jwt.verify` call sites (auth middleware, the `/api/auth/refresh` route, onboarding, and the Listen Together socket) pass `algorithms: ["HS256"]` so a token can never be accepted under a different or `none` algorithm. (The segmented-streaming session-token verifies use a separate `SESSION_TOKEN_SECRET` and are tracked under F37.) The `/refresh` route previously re-read the secret inline as `process.env.JWT_SECRET || process.env.SESSION_SECRET!` and cast the result to `any`; it now goes through a shared `verifyAuthToken` helper that resolves the secret from one validated source and returns a typed payload. Existing tokens (already HS256) are unaffected.
- API keys are now stored as a **keyed hash (HMAC-SHA256) at rest** instead of verbatim, so a read-only database exposure (a dump, a replica, a raw-query slip) yields only hashes, not working credentials. Validation hashes the presented key and looks it up by hash; **existing device keys keep working with no re-pairing** thanks to a transitional plaintext-lookup fallback. New keys are hashed before insert and the raw value is shown only once at creation. `GET /api/admin/secrets-status` also reports hashed-vs-plaintext key counts, and `scripts/hash-existing-api-keys.ts` migrates legacy rows in bulk (forward-only, dry-run by default). The hash pepper resolves from `API_KEY_PEPPER` → `SETTINGS_ENCRYPTION_KEY` → `ENCRYPTION_KEY` (compat alias) → `SESSION_SECRET`, and `secrets-status` exposes an `apiKeys.pepperFingerprint` (an 8-hex identifier of the pepper _value_) that must match the migration script's logged fingerprint before running it with `--apply`. See `docs/UPGRADING.md`.

## [1.5.0] - 2026-03-27

### Added

- Share links for tracks, albums, and playlists: generate tokenized links from the 3-dot track menu or album header. Links support optional expiry dates and max-play limits. Anyone with the link can listen without an account.
- Public share pages with a two-panel overlay-player layout — large album art on the left, live queue on the right — matching the authenticated player experience.
- Share pages auto-load and play the first track immediately on open; the bottom mini-player is always visible.
- Cover art and track title/artist in the share page left panel update as the queue advances, reflecting the currently playing track.
- Play-count limits work per page load (one count per visit) rather than per individual stream, so albums and playlists with max-play limits behave as expected.
- Per-track download buttons and a "Download All" action that streams the entire share as a single ZIP archive.
- Playlist shares additionally offer JSON and M3U export.
- Share-link modal lists all active links for the current resource and lets users revoke them inline.
- Admin enrichment repair endpoint (`POST /api/enrichment/repair-covers`) clears stale Cover Art Archive `NOT_FOUND` cache entries for albums with missing covers.
- Full-text search stop-word fallback: queries made up entirely of common words (e.g. "the", "a") now fall back to partial matching instead of returning empty results.
- Health endpoint now includes `version`, `uptimeSeconds`, and per-dependency `latencyMs` for operator diagnostics.
- Backend branch coverage improved from ~80% to ~83% across a broad set of routes and services.

## [1.4.0] - 2026-03-15

### Added

- Exploratory alternate playback-backend work for environments where browser audio output is limited, including a Rust playback path for true hi-res output where Chromium caps audio at 48 kHz.
- Audio engine factory that selects the best playback backend at runtime while keeping standard web audio as the default browser experience.
- Vibe map page (`/vibe` Map tab) with an interactive 2D scatter plot of the library's CLAP embedding projections, color-coded by dominant mood, backed by a cached `/api/vibe/map` UMAP worker with a circular fallback for very small libraries.
- Vibe discovery endpoints: song-path (`GET /api/vibe/path`) for interpolated musical journeys between two tracks, and alchemy (`POST /api/vibe/alchemy`) for blending multiple track embeddings into new vibe discoveries.
- M3U and M3U8 file import with deterministic local-library matching (file path, filename, exact metadata, fuzzy metadata tiers) and a preview endpoint (`POST /api/import/m3u/preview`, 2 MB limit).
- Generic background import jobs with dedicated persistence, lifecycle APIs (`/api/import/jobs` for submit, dedup/reconnect, status, list, cancel), and detached execution — independent of the existing Spotify-specific import flow.
- Activity panel Imports tab showing background import job progress, cancellation, and playlist links for completed jobs.
- Admin Library Health section showing tracks flagged as missing from disk or having unreadable metadata during library scans.
- Podcast bulk refresh (`POST /api/podcasts/refresh-all`) processing all subscribed feeds with conditional-GET and per-feed error isolation.
- OpenSubsonic bookmark persistence: `getBookmarks`, `createBookmark`, and `deleteBookmark` now store per-user track positions and return real bookmark payloads instead of no-op responses.
- Sleep timer hook with preset durations (15/30/45/60/90/120 min) and formatted countdown for upcoming player control integration.
- Architecture overview, data model reference, and feature index added to project documentation.

### Changed

- Import page now supports both streaming-service URL imports and local M3U/M3U8 file uploads with a tabbed input interface, and offers a "Run in Background" option for URL imports.
- Add-to-playlist picker now supports multi-select mode for adding a track to multiple playlists in one action.
- Podcast subscriptions now persist feed `ETag` and `Last-Modified` validators, and refresh reuses them for conditional GETs so 304 responses skip unnecessary episode rewrites.
- Last.fm no longer ships with a bundled fallback application key; operators must provide `LASTFM_API_KEY` via environment or System Settings.
- Outbound URL safety checks centralized through a shared validator, newly blocking IPv6 loopback, link-local, and unique-local redirect targets.
- README architecture diagram updated to reflect current system layout.

### Fixed

- Admin Library Health now loads and dismisses health records through dedicated `/api/admin/library-health` endpoints instead of failing on a missing backend route.
- Library validation no longer deletes unrelated health records (e.g. `UNREADABLE_METADATA`) when clearing `MISSING_FROM_DISK` entries for tracks that reappear on disk.
- Generic import job cancellation now uses an intermediate `cancelling` state so late cancellations after playlist creation record the completed playlist instead of discarding it.
- Vibe map mood colors now match the actual mood keys emitted by the backend projection payload.
- Listen Together connection indicators no longer flicker grey during brief network reconnects; a 2-second grace period absorbs transient disconnects before updating the UI.
- Volume slider popup in the full player is narrower with better spacing between the slider track and percentage label.
- UMAP projection worker entrypoint now resolves correctly in both tsx source runtime and compiled dist builds.
- AWM cross-review now takes its Codex sandbox mode from workflow/script arguments instead of hardcoding `read-only` in the script.
- AWM cross-LLM review now sends an untrimmed scoped review packet into the nested Codex reviewer so the read-only sandbox no longer depends on inner shell access.

## [1.3.4] - 2026-03-09

### Added

### Changed

- Maintainer verification now runs through repo-local AWM review and feature-plan validation scripts, adds a semantic targeted frontend coverage check, and standardizes pytest scaffolds across Python sidecars.

### Fixed

- Frontend queued-track ID memoization now stays stable when queue membership is unchanged, reducing queue-derived state churn across local playback and Listen Together sessions.
- Remote liked-track metadata now repairs itself when placeholder-only TIDAL or YouTube entries are liked or replayed, and the background TIDAL repair job no longer depends on whichever unrelated authenticated user happens to sort first in the database.
- Listen Together queue creation and shared-queue additions once again truncate overflow beyond the 500-track cap instead of rejecting oversized requests outright.

## [1.3.3] - 2026-03-07

### Added

### Changed

- Audio session management (auto-unlock, auto-suspend prevention, and navigator audio session type) is now always active on all platforms. The `HOWLER_IOS_LOCKSCREEN_WORKAROUNDS_ENABLED` environment variable has been removed — no configuration is needed for lock-screen playback on iOS or Android.
- Foreground recovery now detects tracks that finished while the screen was locked and advances to the next track instead of replaying the same one.

### Fixed

- Fixed playback not advancing to the next queued track when the phone screen is locked (Android PWA and background tabs). Browsers throttle JavaScript timers when the page is hidden, preventing the audio engine from detecting track completion. The player now listens for the native HTML5 audio `ended` event as a fallback, and foreground recovery on unlock advances to the next track when the current one finished while backgrounded.

## [1.3.2] - 2026-03-06

### Added

- Overlay icons on My Liked and Discover Weekly cards on the Home and Explore pages for clearer visual identity.

### Changed

- Discover Weekly icon changed from compass to lightning bolt across Home, Explore, and Discover hero.
- Discover Weekly and My Liked hero sections now show actual cover art from their first track instead of a placeholder icon.
- My Liked page header simplified to a single cover image instead of a mosaic grid.
- CI image builds consolidated from 8 separate workflows into a single unified pipeline with shared release-tag validation.
- Project tooling migrated from custom agent-config scripts to the AWM control plane, removing ~30k lines of legacy governance scaffolding.
- PR checks updated to use AWM-driven verification for backend coverage, frontend lint/build/coverage, and Helm chart rendering.
- Developer documentation reorganized under `docs/maintainers/` and streamlined across README, CONTRIBUTING, and TESTING guides.
- Backend runtime tests aligned with current API response shapes and behavior.

### Fixed

- Listen Together: fixed a guest recovery race where follower-side stall/handoff recovery could run in parallel with session resync after mid-track buffering, causing doubled playback or unintended stops.
- Library scan now promotes preexisting remote album rows into owned library albums when local files arrive, preventing downloaded albums from staying hidden behind `REMOTE` state.
- Track-mapping reconciliation now sweeps forward through the backlog instead of retrying the same oldest skipped rows forever, so imported provider tracks can switch over to local copies after scan.

## [1.3.1] - 2026-03-05

### Added

### Changed

- Listen Together queue hard-capped at 500 tracks: group creation silently truncates oversized queues to the first 500, and add/insert-next operations are rejected when the cap would be exceeded. The cap is also enforced when restoring groups from the database and when syncing state across backend pods, preventing pre-existing oversized groups from causing issues.
- Listen Together queue inputs are now validated only after truncation, avoiding unnecessary database work for tracks that would be discarded.
- Concurrent audio transcodes for the same track and quality now share a single ffmpeg job instead of spawning duplicates, and the transcoded file cache uses upsert to prevent duplicate-record races.

### Fixed

- Listen Together: fixed a race condition where hard-refreshing the page with a large queue could disconnect the user from the session due to the Socket.IO payload exceeding the buffer limit.
- Listen Together: fixed duplicate resume and recovery races in the playback orchestrator, including follower pause recovery and reconnect delta suppression that could cause playback state to flicker.

## [1.3.0] - 2026-03-04

### Added

- Cross-provider track mapping layer: new `TrackTidal`, `TrackYtMusic`, and `TrackMapping` tables link local library tracks to TIDAL and YouTube Music equivalents with confidence scores and staleness tracking. Active-linkage uniqueness is enforced at the database level.
- Remote track likes: users can now like/unlike TIDAL and YouTube Music tracks. Liked remote tracks appear alongside local likes on the My Liked page with provider badges.
- Remote track playback logging: plays of TIDAL and YouTube Music tracks are now recorded with full metadata, provider source, and the appropriate listen-source type.
- Unified playlist import: the `/import` page now accepts Spotify, Deezer, YouTube Music, and TIDAL playlist URLs in a single flow. A preview step shows per-track resolution status (local match, TIDAL, YouTube, or unresolved) with confidence scores before creating the playlist.
- Remote tracks in playlists: playlist items can now reference TIDAL or YouTube Music tracks directly. Playlist detail pages show provider badges and playability indicators for each track.
- Explore page: merged Home, Browse, Radio, and Discovery into a single `/explore` landing page with For You content (liked summary, Discover Weekly, Made For You mixes), library radio stations, and a provider content section with YouTube Music and TIDAL tabs.
- TIDAL browse surface: full TIDAL discovery with home shelves, explore picks, genres, moods, mixes, playlist detail, and mix detail pages — all accessible from the Explore provider tabs.
- YouTube Music browse surface: home shelves, charts, and mood/genre category browsing with playlist and album detail drill-down pages.
- Per-user provider visibility toggles: new `showYtMusicExplore` and `showTidalExplore` settings control which provider tabs appear on the Explore page.
- Public YouTube Music streaming: new unauthenticated stream and stream-info endpoints allow playback of YouTube Music tracks without per-user OAuth, using the sidecar's public search client.
- Track preview migrated to YouTube Music: artist track previews now return a YouTube Music video ID instead of a Deezer preview URL, with Redis caching.
- Auto-creation of TrackMapping on like/play: `ensureRemoteTrack` now automatically creates a remote-only TrackMapping for every provider row, enabling union-find deduplication without waiting for the background reconciler.
- Orphan reconciliation: a new `reconcileOrphans()` pass finds TrackTidal/TrackYtMusic rows with no active TrackMapping and creates gap-fill mappings for them, running before the existing reconcile pass.
- Background metadata refresh worker: periodically re-fetches metadata from TIDAL/YouTube Music APIs for provider rows that still have placeholder ("Unknown") titles or artists, updating only fields with real values.
- Background reconciliation service: periodically attempts to match remote-only track mappings back to local library tracks using ISRC and artist/title/duration similarity.
- Provider-upgrade reconciliation pass: the track-mapping reconciler now retries YT-only mappings against TIDAL and upgrades successful matches so TIDAL can be preferred in later playback resolution.
- Remote track backfill service: resolves artist and album entities for existing remote tracks that were persisted before the universal artist/album linking was added.
- Listen Together remote track support: queue inputs now accept TIDAL and YouTube Music tracks with full metadata. Playback source resolution picks the best available provider per user based on their OAuth connectivity.
- Multi-seed radio engine: radio generation from multiple seed tracks now computes a centroid feature vector and scores candidates against it, improving variety for artist/album radio.
- Reusable track list components: new shared `TrackList`, `TrackRow`, and `TrackListHeader` components replace per-page inline track tables across playlists, liked tracks, and album pages.
- Cover mosaic component: new `CoverMosaic` renders 2x2 or 3x2 cover art grids, used for playlist headers, radio station cards, and the My Liked hero.
- Radio station cards: extracted radio stations into reusable `RadioStationCard` components with daily-seeded mosaic artwork.
- Browse image caching: TIDAL and YouTube Music browse thumbnails are now cached to disk, reducing repeated external image fetches.
- iOS foreground recovery: automatic playback retry when returning to the app after iOS reclaims the audio session.
- Next-track eager preload: loads the next track before the UI state update cycle, eliminating inter-track silence gaps on iOS.
- Consecutive error circuit breaker: stops auto-advancing after 3 consecutive track failures with a user-facing toast.
- Collection-level like button: playlists and albums now have a heart button that likes/unlikes all tracks in one action.
- Inline playlist rename: playlist owners can click the title on the detail page to rename it directly. Keyboard-accessible with Enter to save, Escape to cancel.

### Security

- Timing-safe secret comparisons: Subsonic token, Lidarr webhook secret, and 2FA recovery codes now use constant-time comparison to prevent timing side-channel attacks.
- Anti-enumeration auth timing: failed login and token auth paths run a dummy bcrypt round to equalize response timing, preventing username enumeration.
- Cryptographic device link codes: link code generation now uses `crypto.randomInt()` instead of `Math.random()`.
- Safe error responses: internal exception details stripped from all API error responses across 13 route files.
- SSRF protection for podcast cover downloads: URL validation blocks private IPs, localhost, and non-HTTP(S) schemes; redirect-based bypass rejected.

### Changed

- Sidebar navigation simplified from 8 items to 5 (Home, Explore, Library, Listen Together, Audiobooks/Podcasts). Browse, Radio, Discovery, and My Liked moved into the Explore page or promoted as sidebar pins.
- My Liked pinned as a top-level sidebar link with a heart icon when the user has liked tracks.
- Home page refocused as a library-centric landing with liked summary, Discover Weekly, and community playlists. External browse content moved to Explore.
- Spotify import is now resolution-only and no longer triggers the downloader/indexer acquisition path.
- Playlist import runs inside a database transaction with duplicate-safe item writes.
- Plays table now supports remote-only entries — `trackId` is nullable with new foreign keys for TIDAL and YouTube Music tracks.
- Playlist items now support remote-only entries — `trackId` is nullable with new foreign keys for TIDAL and YouTube Music tracks.
- Playlist detail responses now resolve each item to the viewer's best available source (`local` > `TIDAL` > `YouTube`) using shared per-user mapping logic, and explicitly mark items unplayable when no connected provider can play them.
- Artist filtering expanded: library artist lists now support `remote` (artists with remote-only tracks) and `all` (library + discovery + remote) filter modes.
- TIDAL user quality cache is now invalidated immediately when the streaming quality setting is changed.
- AIO Docker image optimized: added `.dockerignore` (~1.9 GB build context reduction), production dependency pruning, and `.next/cache` cleanup for smaller images and faster rebuilds.
- Silent exception paths replaced with scoped debug logging across auth middleware, track-mapping reconciliation, and metadata refresh workers.
- Listen Together enforces a 500-track queue limit with a clear error message when starting or updating a session that exceeds it.
- Queue and track lists now use virtualized rendering for smoother scrolling with large collections.
- Polling intervals staggered with random jitter to prevent simultaneous network requests across open pages.
- YouTube Music album, artist, song, and playlist browse no longer require per-user OAuth — content endpoints fall back to public browse automatically when the user has no linked account.
- TIDAL playlist import now tries public browse when the user has no TIDAL account, so imports from shared TIDAL playlist URLs work without authentication.
- YouTube Music playlist import uses authenticated browse when available, falling back to public browse on failure.
- Listen Together now falls back across providers via TrackMapping: if a listener lacks the track's native provider, resolution checks for an equivalent on their connected provider (e.g. a TIDAL-only track can play via YouTube Music, and vice versa).
- Playlist track resolution skips mappings with no usable provider for the current user, allowing cross-provider fallback paths to activate correctly.
- YouTube Music OAuth status checks now cache negative results with a shorter TTL, reducing repeated sidecar calls for users without linked accounts.
- YouTube Music admin settings collapse the OAuth credentials section by default when no credentials are configured.

### Fixed

- Fixed remote stream duration display where TIDAL HI_RES_LOSSLESS fragmented MP4 streams reported only the first fragment's duration (~4 seconds) instead of the full track length.
- Fixed playlist and Subsonic serializers to handle nullable track references safely after the remote-track schema changes.
- Fixed track-mapping batch validation to reject payloads missing all linkage keys.
- Fixed nondeterministic mapping selection by enforcing active-linkage uniqueness and source-priority ranking at the database level.
- Fixed Listen Together to only pause/resume when the remote track actually changes, preventing unnecessary playback interruptions during sync.
- Fixed Listen Together to sync the active group reference and clamp playback indices to valid bounds.
- Fixed TIDAL sidecar DASH MPD parsing and stream segmentation, including prepending the initialization segment and detecting codec from the manifest.
- Fixed remote playback format hints: removed forced format overrides that could interfere with provider stream negotiation, and skip empty TIDAL browse shelves.
- Fixed zero-duration remote track metadata to be accepted as valid instead of failing validation.
- Fixed `/api/docs` trailing-slash handling to prevent redirect loops in the Swagger UI proxy.
- Fixed playlist cursor pagination for liked tracks and hardened playlist URL parsing edge cases.
- Fixed Spotify playlist import resilience when anonymous token endpoints fail by adding embed-row fallback parsing and enforcing local → TIDAL → YouTube resolution priority during import matching.
- Fixed remote track metadata loss on like/play where `ensureRemoteTrack` could overwrite real metadata with placeholders. Incoming placeholder values are now preserved against existing real metadata.
- Fixed reconcile unique-constraint violation where linking an orphan mapping to a local track could conflict with an existing linked mapping for the same provider row. Conflicting orphans are now marked stale instead.
- Fixed playlist import preview client timeout behavior by extending `/api/import/preview` request timeout to 60 seconds for large/slow provider resolution passes.
- Fixed YT metadata refresh to use unauthenticated `__public__` lookups instead of requiring a user OAuth session, so placeholder YT rows can still be backfilled.
- Fixed playlist import TIDAL matching to proactively restore the user’s sidecar session from saved OAuth credentials, so imports no longer depend on visiting another TIDAL surface first.
- Fixed cover mosaic single-image layout where the image could overflow its container bounds.

## [1.2.1] - 2026-02-28

### Security

- Closed an open registration vulnerability where unauthenticated users could create accounts via `/onboarding/register` after the initial admin was set up. Registration is now locked to first-user-only; all subsequent accounts require an admin-issued invite code.
- Removed the dead open-registration page and replaced it with an invite-code-gated registration flow.
- Library deletion and Lidarr integration now default to disabled in new installations, preventing accidental data loss before an admin explicitly opts in.

### Added

- Invite code system: admins can generate time-limited, usage-capped invite codes (1h to 30d, or no expiry). New users register with an invite code, display name, and email. Full CRUD for codes in the admin panel with copy-to-clipboard and revoke.
- Dedicated admin settings page at `/admin` — system configuration is now separate from user settings at `/settings`. Each page has its own sidebar, state, and save button. Non-admins are redirected away from `/admin`.
- Admin navigation links in both the desktop avatar dropdown and mobile sidebar (admin-only visibility).
- User management enhancements: admins can edit usernames, emails, passwords, and roles for existing users directly from the Users section.
- Profile pictures: upload, preview, and remove in Settings > Social. Images are automatically resized to 512x512 JPEG via Sharp. Pictures display in the avatar menu, social activity tab, and settings.
- Playback stats overlay ("stats for nerds") showing real-time codec, bitrate, sample rate, and streaming source during playback.
- API Keys section exposed in user settings so all users can generate and manage personal API keys for programmatic access.
- Show version toggle: admin setting to display the app version in the player bar.
- Library scan shortcut in the avatar dropdown menu, available without navigating to admin settings.
- Login with email: users can now sign in with either username or email address.
- OpenAPI documentation for all 338 non-subsonic backend endpoints via `swagger-jsdoc` annotations. Interactive Swagger UI at `/api/docs`.
- Deployment guide (`docs/DEPLOYMENT.md`) covering Docker Compose configuration, scaling, and production setup.
- Docker Bake file (`docker-bake.json`) for parallel multi-service image builds.
- Playlist `updatedAt` timestamp with backfill migration for existing playlists.

### Changed

- Register page fully redesigned with galaxy background, branded logo/wordmark, and invite code field. Redirects to onboarding if no users exist yet.
- Standardized action button styling across all settings sections — 12 buttons in 7 files changed from gray `bg-[#333]` to the standard white pill style used elsewhere.
- API Keys section restyled to use `SettingsSection` wrapper and standard button conventions instead of the `Button` component with brand-colored variants.
- Subsonic section layout changed from vertical right-aligned to horizontal inline, matching the email/display name row pattern.
- Save status indicator below the floating save button now has a dark backdrop pill for readability over scrolled content.
- Made For You playlist mosaics changed from circular to square with rounded corners, matching album art style everywhere else.
- Sidebar navigation link spacing adjusted to balanced `py-2` / `space-y-1` after earlier over-compression.
- Desktop logo/wordmark bumped 15% larger while maintaining 4:3 ratio. Mobile sidebar wordmark fills available space proportionally.
- Swagger UI is now accessible without authentication; auth is only required for the raw JSON spec endpoint.

### Fixed

- Profile picture serving returned JSON-serialized byte arrays (`{"0":255,"1":216,...}`) instead of binary image data because Express `res.send()` doesn't handle `Uint8Array` from Prisma. Fixed by wrapping with `Buffer.from()`.
- Profile picture avatar never recovered from initial 404 — once `imgError` was set (no picture uploaded yet), it stayed true permanently even after uploading. Added cross-component event dispatch and cache-busting query parameter.
- Library could appear empty in the UI due to the Next.js API proxy double-decompressing gzip responses. Node.js `fetch` auto-decompresses but preserves `Content-Encoding` headers, causing the browser to attempt a second decompression. Fixed by stripping compression-related headers in the proxy.
- Swagger UI returned 401 because `requireAuth` middleware blocked HTML/CSS/JS asset loading on the `/api/docs` route.
- Albums could auto-add to queue on mobile due to pointer event handling on touch devices.
- Settings save could overwrite backend-managed database fields; added guards to prevent this.

### Database Migrations

- `20260227000000` — Add `profilePicture` (BYTEA) column to User table.
- `20260227100000` — Add `updatedAt` timestamp to Playlist table with backfill from `createdAt`.
- `20260228000000` — Add `email` to User (unique), create InviteCode and InviteCodeUsage tables with indexes and foreign keys.
- `20260228100000` — Add `showVersion` boolean to SystemSettings.

## [1.2.0] - 2026-02-27

### Added

- Added experimental segmented streaming across backend/frontend, including `/api/streaming/v1/sessions` routes for create/manifest/segment/heartbeat/handoff.
- Added segmented startup diagnostics capture (`POST /api/streaming/v1/client-metrics`) plus startup baseline tooling (`backend/scripts/measure-segmented-startup-baseline.ts`) and rollout guidance.
- Added a dedicated `My Liked` playlist at `/playlist/my-liked`, backed by `GET /api/library/liked`.
- Added a shared `@soundspan/media-metadata-contract` package so backend/frontend playback, search, and socket payloads use one canonical media-source schema.
- Added push-driven social presence refresh (`social:presence-updated`) so Social activity updates immediately after playback/presence changes.
- Added `YTMUSIC_SEARCH_MODE` (`auto`, `native`, `tv`) with per-user fallback from native search to TV-parser search.
- Added segmented representation quarantine with per-representation cooldown timers and automatic re-enable for recovery.
- Added provider gap-fill loading UX: unresolved tracks show `LOADING` and stay non-interactive while provider matching is still in flight.
- Added optional iOS Howler lock-screen compatibility workarounds behind `HOWLER_IOS_LOCKSCREEN_WORKAROUNDS_ENABLED` (default `false`).

### Changed

- Streaming engine selection is runtime-controlled via `STREAMING_ENGINE_MODE`; `howler` is the default direct/primary mode and `videojs` is segmented experimental mode.
- Segmented playback in active Listen Together groups is runtime-gated by `LISTEN_TOGETHER_SEGMENTED_PLAYBACK_ENABLED` (default `false`), and segmented operator guidance moved to `docs/EXPERIMENTAL_SEGMENTED_STREAMING.md`.
- Segmented startup/handoff now uses direct-first startup, bounded staged retries, prewarm reuse, and asynchronous asset readiness in place of prior promotion-heavy startup paths.
- Segmented startup timeout is runtime-configurable via `/runtime-config` with `SEGMENTED_STARTUP_FALLBACK_TIMEOUT_MS` (1500-22000ms, default `20000`).
- Segmented readiness now emphasizes selected-representation startup readiness and requires startup segment availability before manifest promotion.
- Segmented cache storage now supports `SEGMENTED_STREAMING_CACHE_PATH` (defaulting to `TRANSCODE_CACHE_PATH`), and DASH cache keys now include schema/version suffixing.
- Playback quality now defaults to saved user quality when not explicitly requested by the client.
- Playback quality badges now come from one shared resolver used by Mini Player, Full Player, and Overlay Player, with segmented profiles surfacing canonical bitrate/codec metadata.
- The player coordinator was renamed to `AudioPlaybackOrchestrator`.
- Video.js segmented requests now use per-player VHS hooks (instead of a global hook) and disable native media tracks for consistent DASH behavior.
- Segmented startup API failures now include machine-readable `startupHint` metadata, and startup retries in `AudioPlaybackOrchestrator` now prefer backend retry hints over message-only heuristics.
- Segmented manifest/segment readiness waits now coalesce concurrent in-flight requests by session key to reduce duplicate startup work.
- `My Liked` is playlist-only (removed from Home/Radio generation), with direct sidebar/mobile navigation links.
- Track preference controls were simplified to a single heart-like action across player and list surfaces.
- Playback-state persistence writes now treat queue/index/time/shuffle as patch fields so omitted values are preserved instead of reset.
- YouTube Music `/search` and `/match` no longer require per-user OAuth restore and now run through public sidecar search clients (browse/library/stream endpoints remain OAuth-protected).
- Dynamic playlist/queue generation now spreads artist distribution more evenly to reduce clustering.
- Deezer album-cover lookup now uses multi-variant title matching (stripping bracketed descriptors/common edition suffixes) with fuzzy-scored candidate selection.

### Fixed

- Fixed transient Listen Together socket conflicts for `seek()`/`reportReady()` with bounded retry, backoff, and jitter.
- Fixed segmented-playback recovery so local player state remains authoritative for resume position and play/pause intent after disruptions.
- Fixed long buffering/spinner stalls by keeping heartbeat checks active during buffering and retrying segmented startup within bounded stage/window budgets before surfacing timeout errors.
- Fixed Listen Together cold-start stalls where play could time out before initial DASH assets were ready; startup retry windows now account for build-in-progress sessions.
- Fixed repeated handoff/reseek churn with per-track cooldowns, bounded retries, and explicit handoff skip diagnostics.
- Fixed token/session race cases during in-flight handoff so manifest/segment validation tolerates session ID swaps without intermittent 403 stalls.
- Fixed segmented cache lock races across backend pods and improved cross-pod segmented readiness behavior.
- Fixed segmented `sendFile` and manifest-relative chunk path handling so `.m4s`/`.webm` requests remain stable across route variations.
- Fixed ffmpeg compatibility across builds by probing DASH flag support at startup and retrying generation without unsupported flags when needed.
- Fixed low-latency DASH muxing gaps by using capability-aware `-ldash`/fragment-duration tuning and UTC timing fallbacks.
- Fixed Video.js DASH startup behavior to use a low-latency startup buffer target (~0.4s for 0.2s fragments) while restoring steady-state buffering for VOD after startup.
- Fixed local original-quality segmented output to generate lossless FLAC-in-fMP4 segments when supported, with controlled fallback when unsupported by client/runtime.
- Fixed remote-provider segmented generation flakiness (including short TIDAL starts) by adding ffmpeg reconnect/read-timeout input flags for remote sources.
- Fixed segmented storage growth with periodic `segmented-dash` pruning, active-session protection, minimum-age guardrails, and configurable size/interval thresholds.
- Fixed silent mid-track pauses by adding unexpected-pause telemetry and running segmented/transient recovery attempts before hard stop.
- Fixed stale resume-time regressions and same-source reset loops that could cause wrong start offsets, mid-track starts, unexpected skips/stops, or restart loops.
- Fixed overlay player control geometry (`+` alignment) and Up Next opening so current-track centering settles correctly after panel/layout animation.
- Fixed social presence rows to correctly distinguish `Playing`, `Paused`, and idle states (including long-paused idle behavior), with direct artist/song links where available.
- Fixed Discover state transitions so recently generated playlists stay in resolving/loading states (with short retries) instead of flashing "Generate Now."
- Fixed Related-tab recommendations by correcting Last.fm similar-artist cache keying/name lookup and adding local-library fallback paths when Last.fm is sparse.
- Fixed noisy frontend `EACCES` image-cache write errors in read-only filesystems by disabling on-disk ISR/image cache flushing.
- Fixed missing-cover regressions by expanding native cover healing to Cover Art Archive, provider-chain lookup, and Deezer fallback with in-flight dedupe/cache refresh.
- Fixed CLAP rerun stalls where progress could remain "running" with idle workers by resetting queued/retry tracks to pending and hardening Redis enqueue retry behavior.
- Fixed `My Liked` row actions to reflect canonical liked state reliably.
- Fixed duplicate Listen Together host next/previous socket emits by debouncing host transport controls.
- Fixed split-stack and AIO Docker builds that could miss the shared media metadata contract in build contexts.
- Fixed library scan pollution from hidden dotfiles (including transcode artifacts) by omitting dotfile paths.
- Fixed segmented chunk 404 handling to trigger fresh transcode creation instead of waiting for full failure paths.

## [1.1.2] - 2026-02-20

### Added

- Album pages now include one-click thumbs-up/thumbs-down actions that apply to every track on the album in a single batch update.

### Changed

- Home data loading now uses bounded featured-playlist and audiobook queries, reducing homepage overfetch.
- Frontend API routing now supports explicit `NEXT_PUBLIC_API_PATH_MODE` (`auto`, `proxy`, `direct`) for clearer proxy/direct deployment behavior.
- Settings now code-splits heavy/admin sections, reducing initial settings page JavaScript payload.
- Streaming sidecar checks now use keep-alive and short-lived dedupe caching to reduce repeated provider/auth status calls.
- Deployment docs now clarify frontend build-time vs runtime environment behavior and include centralized container-by-container environment variable references.
- Backend scale defaults were raised for DB and auth throughput, and related deployment command examples were refreshed.
- Additional governance/process updates tightened agent documentation, policy checks, and release-note workflow enforcement.
- Volume startup normalization now uses one shared parsing/clamping policy so reloads restore the same effective player volume more consistently.
- Playback-state persistence now stores explicit play/pause intent so reload behavior can restore whether playback should resume or remain paused.

### Fixed

- Reduced unnecessary client API traffic by removing render-phase state writes and consolidating overlapping polling ownership in activity/download/playback flows.
- Added backend response compression for compressible API responses while excluding stream/media and `no-transform` responses.
- Added missing `next/image` `sizes` attributes across fixed-size image callsites to improve responsive image selection.
- Fixed frontend API auto-mode to default to same-origin proxy routing (instead of inferring direct `:3006` calls on non-canonical ports), preventing empty library views when inferred backend origin is wrong.
- Thumbs up/down interactions now apply optimistic state immediately without waiting on in-flight preference-query cancellation, reducing visible click latency.
- CLAP enrichment progress now stays below 100% while work remains and derives failed counts from track status, preventing “1 remaining at 100%” and phantom-running enrichment states.
- Vibe embedding queue writes now mark tracks as `processing` only after successful Redis enqueue, preventing false processing status when enqueue fails.
- Fixed analyzer/reconciliation edge cases (including empty-result loop handling) that could leave enrichment status appearing active longer than expected.
- Lyrics requests no longer cache timeout/service failures as immediate “no lyrics” results; failed lookups now surface retriable errors and empty `source=none` lyric responses refresh quickly.
- Settings page hydration now blocks default-value rendering until saved settings load, and failed settings loads retry on focus/online recovery.
- TIDAL status checks now lazily restore user OAuth from saved credentials, reducing false “not authenticated” states after sidecar restarts.
- Album gap-fill provider status caching now expires negative availability quickly, so transient status failures stop suppressing matching for long windows.
- Missing native album covers now self-heal by downloading and storing a fresh local image immediately, then routing follow-up requests back to the local cover path.

## [1.1.1] - 2026-02-20

### Added

- Added a shared track overflow menu across player, queue, and list surfaces with quick actions like Play Now, Play Next, Add to Queue/Playlist, and context-specific remove actions.
- Added broader playback controls in key surfaces, including Save Queue as Playlist, queue-end controls in the mini player, and thumbs actions in more track lists.
- Added clearer action affordances across discovery/playlist/artist views with consolidated action rows and Play All/Radio pill-style controls.

### Changed

- Rolled out additional UI polish in player/list surfaces, including consistent electric-blue accent usage and control/layout refinements.
- Removed Copy Link actions from overflow menus and overlay player to simplify action menus and reduce clutter.

### Fixed

- Fixed queue insertion behavior so Add to Queue appends to the queue tail instead of being inserted after the current track.
- Fixed overlay player layering so playlist picker/menus render inside the correct z-index context.
- Fixed mobile track-row spacing and control sizing on small screens.
- Fixed track-overflow menu typing mismatches that could break queue actions in some views.

## [1.1.0] - 2026-02-19

### Added

- Added a canonical release notes template and generator workflow for repeatable release publishing.
- Added queue-end auto Match Vibe continuation so playback can extend automatically when repeat is off and Listen Together is not active.
- Added shared thumbs preference controls and supporting tests across player/list surfaces (`trackPreferenceSignals`, shared button component, and regression coverage).

### Changed

- Clarified product direction and branding language across docs/UI.
- Extended thumbs preference actions to the playback and list surfaces where users triage tracks (overlay, full player, album tracks, and playlist rows).
- Updated thumbs visuals to icon-only controls with solid white active state and removed the overlay thumbs pill/container chrome.
- Strengthened local agent governance for shared `.agents/**` concurrency handling and documented/enforced release-notes process policy.

### Fixed

- Reduced repeated-artist clustering across radio/vibe/discovery recommendation paths and applied light thumbs weighting.
- Fixed repeated thumbs taps so active thumbs-up/down cleanly toggle back to neutral; opposite action now cleanly overrides prior state.
- Fixed intermittent UI navigation stalls by re-enabling sidebar route prefetch and bypassing Next.js route-transition requests in the service worker.

## [1.0.1]

### Added

- Added a one-command maintainer release-prep flow (`npm run release:prepare -- --version X.Y.Z`) that synchronizes frontend/backend package versions, Helm chart version/appVersion, and release image tags, with hard-coded package-name validation.
- Helm chart release workflow now waits for release-tagged GHCR images before publishing chart artifacts to `gh-pages`.

### Changed

- Refreshed the home experience with a larger layout footprint, updated title-bar presentation, and updated home imagery.
- Hardened release automation by ensuring Node prerequisites are available for workflow steps that execute Node commands.
- Updated preflight/index validation flow to rebuild indexes before strict verification, reducing stale-index blocking during release checks.

### Fixed

- Activity Social tab no longer flickers to "Social status unavailable" during transient refresh failures when cached online users are already available.
- Fixed off-theme discover play controls so they match the active UI color system.
- Fixed weekly playlist state handling so generated playlists no longer disappear during follow-up refreshes.
- Fixed recommendation diversity regression where radio/mix outputs could over-concentrate on a small set of artists.

## [1.0.0]

### Added

- Rebrand baseline initialized for soundspan.
