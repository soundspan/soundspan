# Usage Guide

This guide covers day-to-day usage of soundspan: setup, navigation, playback behavior, and administration.

For deployment and installation, see [`DEPLOYMENT.md`](DEPLOYMENT.md).
For configuration and security, see [`CONFIGURATION_AND_SECURITY.md`](CONFIGURATION_AND_SECURITY.md).

## First-Time Setup

1. Create the first account (this user becomes admin)
2. Optionally configure integrations (see [`INTEGRATIONS.md`](INTEGRATIONS.md))
3. Wait for initial library scan and enrichment

Moving from another server? Instead of creating an account, select `Restore from a backup` on the first-run screen and upload a backup from the old server's Admin page. Everything in its database comes back: accounts, settings, playlists, history, and the analyzed library. See [`BACKUP_AND_RESTORE.md`](BACKUP_AND_RESTORE.md).

## Home and Search

- Home surfaces continue listening, recently added artists, Made For You mixes, recommendations, popular artists, community playlists, podcasts, and audiobooks
- Search includes tabs for library, peers, discovery, Soulseek, and podcasts; peer and Soulseek tabs appear when their integrations are enabled. On the `All` tab, Soulseek files have their own section below the songs
- Search shows one **Songs** section: your library songs first, then the songs you liked on TIDAL or YouTube Music that are not in your library yet (under **From your streaming services**), then matches from outside your library (under **More songs** when one of the first two groups is shown). External songs never repeat a song shown above them. Live versions and remixes count as songs of their own.
- Songs from outside your library come from Last.fm, Deezer, TIDAL and YouTube Music, so far as your server has them set up. See [Search catalogs](INTEGRATIONS.md#search-catalogs). Results appear as each service answers. A song that several services have is one row, with a badge for each streaming service that can play it
- Search shows the first ten of these songs. Select **Show all songs** for the full list, which loads more as you scroll
- External songs with a TIDAL or YouTube badge play right from the results. A song without a badge opens its artist page. Every row has a menu with Go to artist, and playable rows add Play next, Add to queue and Add to playlist
- **More albums** lists albums from outside your library. Select one to open its page
- Bring this music into your library from the search results. Use the button on an album, or the menu of a song that names its album. Admins see **Add album to library**, and **Add song to library** when TIDAL or YouTube Music can deliver the single song. Other users see **Request album** when requests are on. soundspan looks the album up in MusicBrainz first, and tells you when it finds no certain match
- The **From your streaming services** group shows up to five songs, each with a provider badge, on the `All` and `My Library` tabs. It matches the words of your search (up to six) against the song title, artist, and album, but does not correct typos. Each row's menu has the same add-to-library options as in your Library (see [Your Library](#your-library)), and `Library` → `Remote` lists all of them
- Search also lists the albums of those streaming songs under **Albums from your streaming services**, below **Your Albums**: up to six, each with a provider badge, on the `All` and `My Library` tabs. It matches the words of your search (up to six) against the album title and artist. An album already in your library is not listed again
- Search understands artist and album names, tolerates typos, and ranks near-misses by similarity instead of alphabetically
- Discovery search supports preview/download/subscription actions
- Explore and `/radio` station tiles (Quick Start, genres, decades) open a generated station playlist you can inspect before playing; Shuffle All starts playing up to 100 random songs immediately
- The Vibe Map in the main navigation plots your analyzed library as an explorable similarity map. Laying out the map is slow, so it is built once and kept for about a day; the chip in the bottom-right corner says when it was built and how many songs it covers. Songs analyzed after that build appear on the next one, and the server starts that next build on its own, in the background, once enough new songs have been analyzed (at least 50 and at least a tenth of the map); the current map stays on screen until the fresh one is ready. Very large libraries show a sample of songs (the chip says `Sample` and how many songs it was drawn from, for example `sample of 7,500 from 21,000 songs`); the same songs stay on the map from one build to the next, and raising `VIBE_MAP_WORKER_MEMORY_MB` lets the map hold more of them. A song that is not in the sample still gets a spot when it plays: the map places it next to its closest sampled songs, marks the beacon with a dashed ring, and `Find on map` flies there. If a newer audio analysis is still running, the chip shows a `Re-analyzing` badge with how far along it is; the map keeps using the previous results and switches to the new ones automatically once enough songs are done. If a rebuild fails, the chip says so and the server tries again on its own. When you leave the Vibe Map and come back within a few minutes, it shows the map it already loaded instead of fetching it again.
- Artists and albums you browse are remembered locally. Repeat visits load instantly, and the pages keep working during MusicBrainz outages. Entries untouched for 180 days are cleaned up automatically.

### Listening preferences

Tell soundspan what you like before you have a listening history. This step is optional.

1. Select `Choose` on the `Pick a few artists or genres` card on Home. If the card is not there, open `Settings -> Account` and select `Edit` next to `Listening preferences`.
2. Pick up to 20 artists and 20 genres. Artists alone or genres alone are enough. Use the search field to find more. Your picks stay visible while you search.
3. Select `Preview choices` to see up to 20 matching tracks. Select `Play preview` to hear them.
4. Select `Save`.

Select `Skip` on the card, or `Skip for now` on the page, to hide the card on all your devices. You can still open the page from Settings.

- Your choices shape the `Favorites` radio station until you play your first track, from your library or a streaming service. They also start [`Recommended For You`](#recommended-for-you), from the artists you picked and from artists in your picked genres.
- The influence of your choices fades as you listen. It ends after 50 different tracks.
- Songs you [do not want recommended](#songs-you-do-not-want-recommended) stay out of previews and radio.
- `Preview choices` and `Save` do not change your history, likes or playlists, and they never download music. Tracks that you play from a preview count as normal listening.
- A saved radio playlist keeps its tracks when you change your choices. It changes only when you select `Regenerate` or `Add more tracks` on it.
- Only you can see your choices. They are not shared with other users or with other servers.
- Music that only another server has is marked `Peer`. While that server is offline, its tracks stay out of previews and out of radio that uses your choices.
- An artist that leaves the library is marked `Not in library`. It stays in your choices until you remove it, and works again if the artist returns.
- If the library is empty or still being scanned, come back when the scan finishes. The card stays on Home until you save or skip.

`Reset` clears your saved choices. It does not bring the card back.

### Recommended For You

Home and Explore suggest artists that the library does not have. Each card says why, for example `Because you play Air`. Open a card to see the artist and to download or request music.

- Suggestions follow what you play and like, from your library, linked servers, TIDAL and YouTube Music alike. Artists whose songs you mostly dislike do not count and are not suggested.
- Before you have a listening history, they follow your [listening preferences](#listening-preferences). Without those, they follow the artists with the most songs in the library.
- The section changes every day. An artist that was just shown is unlikely to return for about three weeks.
- Select the `X` on a card (`Not interested`) to never see that artist there again. Select `Undo` in the message to take it back.
- Nothing downloads by itself.

Suggestions grow while soundspan collects details about the artists in the library.

### Trending Now

Explore shows up to 20 songs that many people play right now, from the chart of Deezer or Last.fm.

- Songs of artists you play or like, or of similar artists, come first. Their order changes every day. The other songs follow in chart order.
- Before you have a listening history, the row follows your [listening preferences](#listening-preferences). Without those, it follows the artists with the most songs in the library.
- Select a song to play it. The songs after it follow.
- A song in the library plays from there. Next come linked servers, and then TIDAL or YouTube Music in the order that the admin set. If no source has the song, selecting it opens the artist.
- Songs you [do not want recommended](#songs-you-do-not-want-recommended) are left out. So are artists you mostly dislike, and artists you hid with `Not interested` in Recommended For You.
- One artist can have two songs in the row.
- Select `Show more` to see the whole selection.

The server reads the chart every six hours. The chart follows the season: in December it is full of Christmas songs.

### New Releases For You

Explore lists albums, EPs and singles of the last 90 days by the artists you play, like or picked. It leaves out what the library already has.

- If your artists released nothing new, the artists with the most songs in the library join in. Artists you mostly dislike are never listed.
- `Download` gets a release if you are an admin. Everyone else sees `Request` instead.
- Up to 20 releases show at a time, newest first. The selection changes every day. Favorite artists and newer releases show more often.
- Select the `X` on a card (`Not interested`) to never see that release again. Select `Undo` in the message to take it back.
- Select `Show all`, or `Release Radar` in the menu, to open Release Radar. It lists every release of the last 90 days and the announced releases of the next 90 days.
- On your first visit, the server has to look up your artists. The section appears when that is done.
- Releases with a year or month but no exact day are not listed, and neither are live albums, compilations and remixes.

Release dates come from MusicBrainz and need no account or key. If the server uses Lidarr, Release Radar also shows the calendar of the artists that Lidarr monitors.

### Your personal station

`My station` plays a mix of songs you know and songs you have not played. It adds more songs before the queue ends, so the music keeps going.

WARNING: Starting the station replaces your current queue.

1. Open Home or `Radio`.
2. Select `Play my station`.

Tune the station on the `Radio` page. Changes save by themselves and apply to the next songs. The current song and songs you added stay.

| Control | What it does |
| --- | --- |
| `Variety` | Favors `Familiar` songs that you liked or played, or `Discovery` songs that you have not played or played least. At either end, songs of the other kind still fill in when there are not enough |
| `Energy` | Moves between `Calm` and `Energetic`. `Any energy` turns this control off |
| `My library` | Plays only files stored on your server |
| `All sources` | Adds online servers that you are connected to, songs you liked on TIDAL while your TIDAL account or a shared one is connected, and songs you liked on YouTube Music. YouTube Music needs no personal account when an admin has enabled it, because public playback works without one. Remote songs keep their source badge |

- The station leaves out songs you [do not want recommended](#songs-you-do-not-want-recommended), including other copies of the same recording.
- It avoids songs from the last 24 hours and too many songs by one artist. In a small library it loosens these limits step by step and then repeats songs.
- Songs without audio analysis still play when you set an energy.
- You can add songs, use `Play next`, skip, shuffle and pause. The station keeps running.
- Your station ends when you play something else instead, clear the queue, use Match Vibe, continue a queue from another device, join a Listen Together group, or sign out. It also ends when a podcast or an audiobook starts to play, even from your queue. Select `Turn off my station` to keep the queue and stop adding songs.
- A page reload keeps the station on.
- The station does not start in Listen Together.
- It never downloads music. Your tuning and history are private to your account.

If the station finds nothing more to play, it says so and tries again when the next song starts. Add music, or choose `All sources`.

### Songs you do not want recommended

Open the menu of a song and select `Don't recommend this song`. Select `Undo` in the message to take it back. To allow the song again later, open its menu and select `Recommend this song again`.

- It works for songs in your library, on linked servers, and for TIDAL and YouTube Music songs that can play.
- The song stays out of your station, radio, `Shuffle All`, Match Vibe, Made For You mixes and Trending Now. The next Discover Weekly also leaves it out, unless your server uses the download-based mode.
- It counts against its artist. While your dislikes outweigh your plays, likes and saved choices of an artist, that artist is not suggested in [Recommended For You](#recommended-for-you), [Trending Now](#trending-now) and [New Releases For You](#new-releases-for-you).
- A library song also stays out when you dislike the TIDAL or YouTube Music copy that soundspan has matched to it.
- It removes your like. A like removes it in turn.
- The song still plays when you choose it, or when it is in an album or playlist that you play. Songs that are already in your queue stay there. Playlists that were made earlier keep their songs.
- It affects only this song. It does not find or avoid songs that sound like it.
- Only you are affected. Other listeners still get the song.

### Blending songs with Alchemy

Alchemy on the Vibe Map finds songs that match a mix of songs you pick. You can also add songs with a sound you want to avoid.

1. Click or tap a song on the map. The song plays and the Travel panel opens.
2. Press `Add to blend`. With a keyboard, you can `Ctrl`-click or `⌘`-click a song instead.
3. Click or tap more songs. A blend takes 2 to 10 songs.
4. Choose `More like` or `Less like` for each song. At least one song must be set to `More like`.
5. Move a song's slider to change how much it counts.
6. Press `Blend`.
7. Press `Play blend` to play the results.

The songs you picked never appear in the results. When you change a song, a slider or a direction, the results clear and you blend again. `Less like` affects only this blend. It does not dislike the song or change your recommendations. If the songs on one side cancel each other out, or a song has no vibe data yet, the panel says so and what to change.

### Sharing a song with another user

The menu of a library song has `Copy link to song`. Songs from TIDAL and YouTube Music do not have this item. The link opens the album page with that song highlighted and starts playing it. The other person must sign in to your server. On a brand-new device the browser may ask for one tap before audio starts.

### Sharing music with anyone

> **Warning:** Anyone who has a share link can play and download the shared music without an account.

You can make a public link to a library song, an album or your own playlist. Only songs that are stored on your server play and download through a link. Songs from TIDAL, YouTube Music and other servers do not.

1. Select `Share` in the menu of a song, or the share button of an album or a playlist.
2. Optional: set `Expires at`. Leave it empty to keep the link active until you revoke it.
3. Optional: set `Max plays`. Leave it empty for no limit.
4. Select `Create link`, then `Copy`.

`Existing share links` in the same window lists the links of that item that are not revoked or expired. A link that reached its `Max plays` stays in the list. Revoke a link there to stop it.

## Your Library

The Library page lists your music as `Artists`, `Albums`, and `Songs`.

### Where the music comes from

When peer servers or a streaming service are available, buttons above the list choose what to show:

- `All` — everything: the music files on this server, music shared by peer servers, and the songs you liked on TIDAL or YouTube Music that are not in your library yet.
- `Local` — only the music files on this server. Nothing from peers or streaming services ever appears here.
- `Peers` — only music shared by other servers. This button appears when federation is turned on.
- `Remote` — only the songs you liked on TIDAL or YouTube Music that are not in your library yet. This button appears when you are signed in to TIDAL, when an admin shares a TIDAL account with all users, or when YouTube Music is turned on for this server.

### Adding and removing files yourself

soundspan checks the music folder every hour and adds new files, reads changed ones again and hides songs whose files are gone. To see a change at once, select `Sync Library` in the side menu.

- To turn the hourly check off, an admin switches off `Auto sync library` under `Admin → Cache & Automation`. soundspan still scans after its own downloads and after imports in Lidarr.
- The check skips its turn when another full scan is waiting or running.
- When a file comes back, its song returns with its likes, playlists and play counts. soundspan keeps hidden songs for 90 days. The server setting [`TRACK_REMOVAL_RETENTION_DAYS`](ENVIRONMENT_VARIABLES.md) changes that.
- When the music folder is empty or cannot be read, for example because a network share is offline, no song is hidden.

> **Warning:** When only a part of your music is on a share that goes offline, its songs disappear until the share is back and the next scan has run. After 90 days, soundspan deletes them for good, together with their likes and playlist entries. With `TRACK_REMOVAL_RETENTION_DAYS=0`, that happens within a day.

### Songs you liked on TIDAL or YouTube Music

When you like a song that plays from TIDAL or YouTube Music, it appears in your Library right away. A small TIDAL or YouTube badge marks it, so you can always tell it apart from your own files, and it plays from that service.

- Only your own likes appear. Other people's likes stay in their own Library.
- Search finds them too: the songs in their own **From your streaming services** group below your library songs, and their albums under **Albums from your streaming services**. Other people's streaming albums never appear in your search.
- Artists you only know from streaming appear in `Artists` with the number of streaming albums or songs you liked. Their artist page lists those albums under `Discography` together with your own, each with its badge. If MusicBrainz lists an album with the same title, that album still appears under `Albums Available` or `Singles and EPs`, so admins can download it, and other users can request it when requests are on. The exception is the MusicBrainz album that soundspan matched your streaming album to: it appears only once, as your streaming album, whose page offers `Download` or `Request`.
- If you sign out of TIDAL, or an admin turns a service off, its songs leave your Library until it is back. Your likes are kept, and `My Liked` still lists them.
- To take a streaming song out of your Library, unlike it. Streaming songs have no `Delete` option, because there is no file to delete.
- Sorting artists by `Most Tracks` counts only your own files.
- The Library shows up to the 5,000 most recently liked songs from each service.

### Adding a streaming song to your library

Open the song's menu (the `⋮` button at the end of the row). What it offers depends on the song's album and on who you are:

- When the album has a MusicBrainz match, admins see `Add album to library`. It downloads the whole album, the same as the `Download` button on an album page.
- When the album has a MusicBrainz match and music requests are turned on, other users see `Request album`. It asks an admin to add the album (see [Requesting Music](#requesting-music)).
- When the album has no MusicBrainz match, admins see `Add song to library`. It downloads that one song. A TIDAL song needs TIDAL set up as a download source (see [TIDAL Downloads](INTEGRATIONS.md#tidal-downloads)).
- Otherwise the menu has no add option. This is the case for users who are not admins when the album has no MusicBrainz match, and for admins on a TIDAL song when TIDAL is not set up as a download source.

soundspan looks up MusicBrainz matches for the albums of your liked streaming songs in the background, about once an hour. A song whose album gets a sure match offers `Add album to library` or `Request album`, the same as a song on an album with a MusicBrainz match. The streaming album's page offers `Download` or `Request` for it too. An album without a sure match is checked again a week later, and a match is checked again after a month. Various Artists albums are never matched, so their songs do not offer `Add album to library` or `Request album`.

When your library already has the matched album, for example after you add it, soundspan does not offer that album again:

- A liked song that the album did not bring in, such as a streaming-only bonus track, offers neither `Add album to library` nor `Request album`. Admins see `Add song to library` instead, under the same rules as a song whose album has no MusicBrainz match: a TIDAL song needs TIDAL set up as a download source.
- The streaming album's page shows no `Download` or `Request`.
- The streaming album does not appear in the `Albums` list or on the artist page, so with `All` the album shows once, as your own copy. Its leftover liked songs stay in `Songs` and still open the streaming album's page.

After the files arrive and the next library scan matches the song to them, only your own copy shows, without the badge.

## Playback on a shared browser

Soundspan saves the queue, selected media, playback position, play intent, shuffle and repeat settings for each account. It can also restore the signed-in account’s server state for this device. Volume, mute and player layout apply to the whole browser profile.

With shuffle on, `Next Up` on the queue page lists songs in the shuffled order. Moving a song there changes when it plays, and the list order stays as it was.

A reload keeps shuffle on and keeps the shuffled order. A queue that the server restores from an earlier save plays in list order until you turn shuffle off and on again, and `Next Up` shows that order.

Soundspan leaves browser playback entries without an account untouched. It cannot restore an unsynced queue from those entries. Account separation in the player does not encrypt browser storage. Use separate browser profiles to keep locally saved data private from other people who use the device.

## Desktop App Window

Install soundspan from Chrome or Edge on a computer to open it in its own window. The browser shows its title bar at first. Click the arrow beside the window buttons to hide the title bar and give soundspan that space. Click it again to bring the title bar back.

To move the window with the title bar hidden, drag the empty space at the top, beside the window buttons.

## Continue From Another Device

WARNING: Continuing replaces the queue on the second device. Nothing changes until you confirm.

1. Sign in with the same account on both devices.
2. Play music on the first device. Then pause it.
3. Open the queue page or the player’s `Up Next` panel on the second device. Home also shows this option while the player is empty.
4. Choose `Continue from another device`. The `Up Next` panel shows it as a devices icon.
5. Check the track, the position and the list of skipped entries.
6. Choose `Continue here`.

Playback starts at the saved position, with the same order and shuffle setting. A track that was within five seconds of its end starts from the beginning. Volume, mute and repeat stay as they are on the second device. The first device keeps its own queue, and it does not pause or play.

- Soundspan offers the latest music queue played in the last 24 hours. It keeps up to 100 entries around the current track.
- When Soundspan is open in several tabs, the last tab that saved decides what is offered.
- Soundspan skips tracks that left the library, tracks from an offline peer and tracks from a streaming service that is not connected.
- When the current track cannot play, you can start with the next track that can.
- Queues that mix music with podcast episodes are not offered. Audiobooks and podcasts keep [their own progress](#podcast-behavior).
- Queues from Listen Together and from Subsonic apps are not offered. Leave a Listen Together group before you continue a queue.
- Soundspan cancels the request when you press Play or Pause, seek, or change the queue before you confirm.

## Playing music without a connection

You can save albums and tracks from your library on your phone, tablet or computer and play them without a connection.

> **Warning:** The browser stores saved music without encryption. A person who can open your browser profile could copy the files. On a shared device, choose `Remove from this device` when you sign out.

You need:

- soundspan over HTTPS. A plain `http://` address does not work, except `localhost`. The page explains it when something is missing.
- A track that is stored on your server. Songs from TIDAL, YouTube Music and other servers cannot be saved.

### Save music

1. Open an album from your library.
2. Choose `Save to this device`. For one song, open its menu and choose `Save to this device`.
3. Keep soundspan open until all tracks are saved.
4. Open `On this device`. Keep the page open until the message `Getting ready for offline use` disappears. If it says that soundspan cannot open without a connection yet, wait until that message disappears too, or reload the page.

Saving stops when you close soundspan and continues when you open it again. When the device or your budget is full, the parts that arrived stay on the device. Choose `Cancel` to free their space. Phones can also pause it while the screen is off. A track plays from the device only after all of it has arrived and was checked.

### Manage saved music

Open `On this device` from your profile menu. On a phone, open the side menu.

- `Saving` lists unfinished tracks. Each one shows its progress or why it stopped. Choose `Retry` or `Cancel`.
- `Saved music` lists albums and tracks with their size and quality. Remove a track or a whole album here. This also stops tracks of the album that are still being saved. The music stays in your library.
- `Budget` limits how much space your saved music uses on this device. It starts at 5 GB. Nothing is deleted when you lower it, but new saves wait until there is room.
- `Quality of new saves` sets the size of new files. To change a saved album, remove it and save it again.
- The page also shows free space and whether the browser agreed to keep your music. If it did not agree, it can delete music when the device runs low on space.

A track can show a note:

| Note | What to do |
| --- | --- |
| `Missing: the browser deleted this file` | Save the track again. |
| `The library has a different version` | The saved copy still plays. Save it again to get the other version. |
| `No longer in the library` | The saved copy still plays. Remove it when you do not need it. |

soundspan prefers the saved copy over streaming, even with a connection.

### Play without a connection

Open soundspan as usual. When it cannot reach the server, it opens `On this device` with your queue, your position and your shuffle order. This can take a few seconds when the server does not answer at all. Other pages need the server.

- Songs that are not on the device are skipped with a message.
- Match Vibe, artist radio, lyrics, likes, playlists, `Continue from another device` and Listen Together need the server.
- `My station` stays on, but it adds songs only after you reconnect.
- Your plays are kept on the device. They reach your history and your scrobbling services once, after you reconnect. Plays older than 30 days are dropped with a message.

Offline access lasts 30 days after your last connection to the server, also in a tab that stays open. After that, connect once to continue.

### Sign out and shared devices

When you sign out, soundspan asks what to do with saved music:

- `Remove from this device` deletes it, together with plays that were not sent yet.
- `Keep for my next sign-in` locks it. Only your account can open it again.

soundspan also asks when it cannot check what is stored on the device. It asks nothing when the device holds no music of yours. If the browser cannot remove the music, soundspan signs you out and shows a warning. Clear the site data of soundspan in your browser settings in that case.

Another account on the same browser never sees your saved music. If your session expires or your account is removed, your music locks at once. It is deleted when soundspan opens 30 days later without a new sign-in.

### Supported browsers

Saving is tested with Chromium on a desktop computer. Current versions of Chrome, Edge, Firefox and Safari offer the needed features, on phones and as an installed app too, but they are not tested. Private windows often turn the needed storage off. For background downloads, use a [Subsonic client](SUBSONIC_CLIENTS.md).

## Artist Playback Order

Artist-level Play queues owned albums newest-to-oldest, with track ordering by disc and track number.

## Podcast Behavior

soundspan checks each podcast for new episodes about once an hour. This does not depend on music enrichment: it also happens while enrichment is paused or has nothing left to do. When a feed cannot be read, soundspan continues with the others and tries it again a few minutes later.

Playing an older podcast episode creates a forward-only queue of newer episodes; starting the latest episode plays just that episode. If a queue is already active, the episode (and its not-yet-queued newer episodes) is inserted after the current item instead of replacing the queue, so anything you queued stays queued.

Podcast episodes and music tracks share one mixed-media play queue: while an episode plays you can queue tracks behind it (and vice versa) with "Add to queue" / "Play next", and skip controls and auto-advance move through the combined queue. Listen Together sessions remain music-only.

Video podcasts work too. When an episode is published only as a video (MP4, M4V, or WebM), soundspan plays its sound like any other episode; the picture is not shown. If an episode comes in both audio and video versions, soundspan uses the audio version. Video files are much larger than audio files, so these episodes take longer to cache and use more disk space.

Subsonic apps such as Tempus, DSub2000 and Ultrasonic can play your subscribed podcasts too. Stop an episode on your phone and continue it in the web player, or the other way round. Subscribe and unsubscribe in soundspan. Each app resumes in its own way: see [Podcasts in Subsonic clients](SUBSONIC_CLIENTS.md#podcasts).

## Playback Settings

Configure stream/transcode quality and cache behavior in Settings.

For local playback, soundspan checks the source path, byte size and modification time before reusing a transcode. A missing file returns **Track not available**. Replacing a recording with one that has exactly the same path, size and modification time can leave a cached copy in use. Change the file’s modification time to force a fresh check. Soundspan does not hash the entire recording at each seek.

Player quality badges show the codec and bitrate or the bit depth and sample rate. The mini player and full player share lookups for the same listener and track. For local playback, the badge prefers the playback version when available. Stream Info also shows the source file details.

TIDAL and YouTube Music badges show **Unknown** while quality information is missing. A YouTube Music lookup follows the public or linked connection selected for the current video. Quality settings can change these estimates while a track plays. The badge does not measure the audio bytes in transit.

### Automatic Match Vibe

When the last song of a music queue starts, soundspan looks for up to 50 songs that sound similar. If it finds some, they follow the last song, ordered by similarity. Shuffle turns off and vibe mode turns on. With shuffle on, the last song is the one at the end of the shuffled order, not the one at the end of the list. This needs vibe analysis on the server and an analyzed last song. Without a match, playback stops at the end of the queue.

Automatic matching stays off in these cases:

- `Repeat` is on.
- You are in a Listen Together group.
- `My station` is on. The station adds its own songs.
- A podcast or an audiobook is playing.

### Lyrics

Open **Lyrics** in the full player. soundspan looks for the lyrics of a library song in this order:

1. the lyrics that it already has for the song
2. the lyrics tags in your music file, synced or plain
3. [LRCLIB](https://lrclib.net), a free online lyrics database

soundspan keeps the lyrics that it finds. If LRCLIB does not have the song, soundspan asks it again after 30 days at the earliest. It still looks in your file each time, so lyrics that you add to a file without lyrics appear when you open the song again. If LRCLIB does not answer, you see no lyrics for now. soundspan waits a short time before it asks LRCLIB again, usually 30 seconds to 2 minutes.

Songs from a linked server or a streaming service have no file here, so their lyrics come from LRCLIB only.

### Volume Leveling

Volume leveling evens out loudness differences between songs so you do not reach for the volume knob between a quiet 90s master and a modern loud one. It is on by default in `Automatic` mode: albums played front-to-back keep their intended dynamics, while radio and queues with songs from several albums, such as most playlists and mixes, are leveled per song. With shuffle turned on in the player, a single album is leveled per song too. Set it to `By track`, `By album`, or `Off` under `Settings -> Playback -> Volume leveling`. Leveling only turns loud songs down and gives quiet songs a small, clip-safe boost; songs the analyzer has not measured yet play unchanged until the background measurement catches up. Songs streamed from TIDAL or YouTube Music are not measured, so they play unchanged.

## Scrobbling

Scrobbling sends the music you play in soundspan to your listening-history service. Each user connects their own accounts under `Settings -> Scrobbling`. Two services are supported:

- **ListenBrainz.** Copy your user token from `listenbrainz.org/settings` and paste it into the Connect form. No server setup is needed.
- **Last.fm.** Click `Connect Last.fm`. A Last.fm page opens asking you to approve the connection. Approve it, come back, and click `I've approved — finish connecting`. Last.fm requires the server operator to set `LASTFM_API_KEY` and `LASTFM_SHARED_SECRET` first; the settings page tells you if they are missing.

Once connected, each service has its own on/off toggle, so you can pause forwarding without disconnecting. `Disconnect` removes the stored credential.

What gets sent from the web player: a now-playing update when a song starts, and a scrobble when you finish listening to it. A song counts as finished when it is longer than 30 seconds and you heard at least half of it, or 4 minutes of a long one. Skipped songs stay in your soundspan history but are not scrobbled. Skipping ahead inside a song does not count as listening. This covers your library, songs from connected servers, TIDAL, and YouTube Music. Podcasts and audiobooks are never sent. In a Listen Together group, each member's own plays go to their own accounts.

Connected Subsonic clients send plays too. The client decides when a song counts as finished.

Scrobbling never delays or blocks playback — if a service is down, finished scrobbles retry in the background and are dropped after repeated failures. A now-playing update that fails is dropped without a retry. If a service rejects your stored credential, the connection is switched off and you are asked to reconnect.

## Social and History

- Activity panel `Social` tab lists users who are online and sharing presence.
- If a user shares listening activity, their current track appears inline in the Social roster.
- Non-admin accounts only see `Notifications` and `Social` in the activity panel (`Active`, `History`, and `Imports` remain admin-only).
- Open `My History` from `Settings -> History & Personalization` (`Open My History`). It has three views: `Recent`, `Statistics` and `Year in review`. Only you can see them.

### Recent

`Recent` lists your latest plays, up to 200. Click a song to play it and the songs after it (in a Listen Together session, only that song is shared), or open its menu to add it to the queue or a playlist. A song that was removed from the library stays in the list with a `REMOVED` label and cannot be played. A song from a connected server that is offline has an `OFFLINE` label and cannot be played until the server returns. A song from a streaming service that is not connected has a `NOT CONNECTED` label. A song whose entry was deleted entirely is not listed here, but its plays still count in `Statistics`.

### Statistics

Select `30 days`, `90 days`, `365 days` or `All time`. The page shows your plays over time, your top 10 recordings, artists and albums, your discoveries, where you listened from, and how much of the library you have explored. Every chart shows its numbers as text or has a `Show as table` link.

What the numbers mean:

- **Plays.** The page counts plays. It does not report minutes, because soundspan does not store how long you listened. A song you skipped after a few seconds counts as one play.
- **Days.** Days, months and years start at midnight in your browser's time zone. `30 days` means today and the 29 days before it.
- **Recordings.** Copies of the same recording count as one, for example a song from your library and the same song from a connected server or TIDAL. Soundspan combines copies only when it has verified the match. Live versions and remixes stay separate.
- **Top lists.** The item with more plays comes first. If two items have the same number, the one you played last comes first. Artists with the same name count as one artist. Albums with the same artist and title count as one album. Each play counts for the album and artist of the copy you played, so a song on an original album and on a compilation can add to both.
- **Discoveries.** Recordings that you played for the first time in the period. Soundspan looks at the history you still have. If you clear older history, a song you already knew can appear as a discovery.
- **Library explored.** The share of all recordings in the library that you have ever played. It always uses your whole history. Playing the TIDAL or YouTube Music version of a song does not count here.
- **Unknown.** Plays of library songs that were deleted. Soundspan cannot tell whether they came from your library or a connected server. They keep the title saved with the play, and cannot be played.

### Year in review

Select a year to see a summary, your top lists and your discoveries for that calendar year. The current year ends with today. `Play highlights` plays your top recordings that you can stream now. It is not available during a Listen Together session, because it would share your private ranking with the group.

### Clearing history

> **Warning:** You cannot undo a clear. It removes the plays from every statistic and year in review, and makes recommendations less accurate.

1. Open `Settings -> History & Personalization`.
2. Select a range under `Clear track play history`.
3. Tick the confirmation box.
4. Select `Clear History`. If you are offline, the clear fails and is not sent later.

## Requesting Music

Non-admin users cannot download music directly. Instead, they can ask for it.

### Asking for an album

- Open an album that is not in the library. A `Request` button appears where admins see `Download`. Artist pages, `New Releases For You` on Explore and Release Radar offer the same request.
- Click `Request`. The button changes to `Requested`, and the admins are notified.
- An admin can let your requests skip the review. The album then starts downloading at once, without a notice to the admins. The message after your click says so.

### Following your request

Open `My Requests` from the avatar menu, or from the side menu on a phone. Each request shows where it stands:

| Status                   | What it means                                                       |
| ------------------------ | ------------------------------------------------------------------- |
| `Pending`                | No admin has reviewed it yet. You can cancel it.                    |
| `Approved`               | It is approved. The status updates within a few minutes.            |
| `Approved — queued`      | It is approved. The download waits for its turn.                    |
| `Approved — downloading` | The album is downloading now.                                       |
| `In your library`        | The album arrived. `Open album` takes you to it.                    |
| `Declined`               | An admin said no. Their reason shows on the row when they gave one. |
| `Failed`                 | The download did not finish. An admin can retry it or decline it.   |
| `Cancelled`              | You cancelled it.                                                   |

The button on the album page follows along too: `Requested`, then `Approved`, then `Downloading`.

You get a notification when an admin approves or declines your request, when its download fails, and when the album is in your library. The library notification opens the album page. A failure notification says whether the download failed or was stopped before it finished.

### Reviewing requests (admins)

Your avatar and the `Requests` entry in the avatar menu and the phone side menu show how many requests are waiting. The `Requests` and `My Requests` entries are hidden while music requests are turned off. On the `Requests` page:

- `Approve` sends the album into the download queue. `Decline` asks for an optional reason, which the requester sees.
- `Approve all from <user>` approves that user's pending requests, up to 25 at a time. Run it again to approve the rest.
- `Decline stale` declines every pending request older than the age you pick (7, 14, 30, or 90 days), up to 200 at a time, with an optional reason.
- A bulk action that takes longer than 85 seconds shows a message that the server is still working on it.
- `From plays` lists songs that were saved because someone finished playing them. They are approved automatically, send no notifications and do not say who played them. See [Saving songs users play](INTEGRATIONS.md#saving-songs-users-play).
- A failed request shows `Retry` and `Decline`. `Retry` starts a new download. Admins also get a notification when an approved request fails.
- Use the status filter and the page buttons to move through long lists.

A download that starts when an admin approves a request gets only the album that was asked for. It never falls back to a different album by the same artist; when no source has the album, the request fails. If the album is already downloading for another reason when the request is approved, the request follows that download instead.

### Settings for one user (admins)

Open `User Management` on the Admin page, select a user, and change these settings. They show only for the `User` role while music requests are on.

- `Approve requests automatically` starts the download of every album this user requests, without a review. It is off by default. Requests that already wait stay in the queue; use `Approve all from <user>` for them.
- `Open requests` limits how many albums the user can wait for at once. Pending and approved requests count until the album arrives or the request fails. Leave it empty for no limit. You can still retry a failed request of a user who has reached the limit.
- `Requests in 7 days` limits how many albums the user can request in any 7 days. It replaces the daily limit for this user, so it can allow more or fewer requests than the daily limit does. Leave it empty to keep the daily limit.

Some requests of a user with automatic approval still wait for you: when the library or a federated server seems to have the album already, under another MusicBrainz ID or without one, and when the approval fails. The limits and the wait after a declined album apply to these users too. The download belongs to the admin account that has existed longest and shows in its Activity panel. You get no notification about an automatic approval, but you do get one when its download fails.

### Limits

- You cannot request an album that is already in the library, already requested, or already downloading.
- Each user has a daily request cap (default 10). Operators can change it with `REQUESTS_PER_USER_PER_DAY`. An admin can give a user a limit for 7 days instead, and a limit for open requests. Cancelled and declined requests count toward the daily and 7-day limits.
- After an admin declines an album, nobody can request it again for 30 days. If you try too early, the message says when you can ask again. Operators can change the wait with `REQUESTS_DENIED_COOLDOWN_DAYS`, and `0` turns it off. Declining stale requests does not start this wait.
- Songs saved from plays do not use up your daily requests. Your own are under `From plays` in `My Requests`.
- Operators can turn the whole feature off with `FEATURE_REQUESTS=false`.

On the default recommendation mode, Discover Weekly playlists generate for everyone from music the server already has and never download albums. The legacy download-based mode is admin-only.

## Keyboard Shortcuts

On mobile and tablet, use Tab to reach the mini-player controls. Enter or Space activates the focused button. Choose **Open full player** to expand the player. Play, Next and Like work independently.

In the full player, press Escape to minimize. Space toggles playback outside focused controls. With a queue, the Left and Right arrows select the previous and next track. Press Q for **Up Next**, L for **Lyrics** or R for **Related**. Sliders keep their arrow keys.

On mobile and tablet, opening a panel moves focus to **Back to player**. Activate it to close the panel and return focus to the corresponding panel button.

When the full player is closed, the playback shortcuts below apply outside text fields and selectors. Space on a button activates that button. Browser shortcuts with Control, Command or Alt keep their usual behavior.

| Key         | Action                   |
| ----------- | ------------------------ |
| Space       | Play / Pause             |
| N           | Next track               |
| P           | Previous track           |
| S           | Toggle shuffle           |
| M           | Toggle mute              |
| Arrow Up    | Volume up                |
| Arrow Down  | Volume down              |
| Arrow Right | Seek forward 10 seconds  |
| Arrow Left  | Seek backward 10 seconds |

N, P and S work only when a song is loaded, playing or paused. They do nothing for a podcast or an audiobook.

## Administration

Admins can manage users, integrations, downloads, enrichment automation, queue dashboards, and API keys.

### Common admin areas

- User Management
- `Connected Now` live card under User Management for currently connected accounts
- Integration and storage settings
- Download source/fallback settings
- Enrichment controls
- `Rebuild` on the Vibe Map's status chip, which throws away the cached map and builds a fresh one right away instead of waiting for the daily rebuild; the current map stays on screen until the new one is ready
- Activity panel events and active jobs
- Library Insights panels: metadata gaps, analysis coverage, duplicate clusters, storage breakdown, and low-bitrate albums
- Federation health panel with per-peer sync, stream, and error diagnostics
- API keys and Swagger docs
- Queue dashboard (Bull Board): `Open queue dashboard` on the Admin page opens it in a new tab. Access lasts 15 minutes; reopen it from the Admin page when it expires, or end it early with `End dashboard access`. The dashboard cannot be opened by typing its address directly.
- API keys: a key created under Settings is sent in an `X-API-Key` header (not as a Bearer token); the settings page shows an example

### Backups

`Admin → Backup` downloads a backup of everything in the database. Type a passphrase of at least 12 characters twice, then select `Download backup`. Keep the passphrase: the backup can't be restored without it. Music files are not in the backup. To restore, deploy a fresh soundspan and select `Restore from a backup` on its first-run screen. [`BACKUP_AND_RESTORE.md`](BACKUP_AND_RESTORE.md) lists what a backup restores and what you lose since the last one.

### Album downloads

Album downloads run through a queue. One album downloads at a time across the whole server, and the queue survives restarts — queued albums resume where they left off.

- `Download all missing albums` on an artist page queues each missing album and shows progress as the list is worked through. Promo releases, bootlegs, remix/live/demo/compilation groups, and albums where the artist is only featured are skipped.
- A download that delivers only part of an album is reported as `Partial download: N/M tracks` instead of claiming success.
- YouTube Music, TIDAL and Soulseek report their own album results. A matching Lidarr import or a partial local scan cannot complete those jobs.
- If the requested album cannot be found on the primary source, the job moves to your configured fallback source or fails with a clear reason. It never substitutes a different release.

#### Stopping or dismissing downloads

Open `Activity → Active` as an admin to see your active downloads.

- `Cancel` stops a queued album or artist download before its worker starts. Cancelling an artist does not stop albums already queued separately. Approved music requests and playlist imports keep their downloads.
- For a running YouTube Music library album, `Cancel` asks the provider to stop the saved transfer. Soundspan verifies both the job and the album. A shared transfer stays active. YouTube video downloads use a separate stop control.
- `Cancellation pending` means the stop is unconfirmed. The download can still finish. Check Activity for the result. If the request fails or is interrupted, check the transfer before selecting `Retry cancellation`. Repeating a stop does not delete downloaded files.
- `Cancel all` applies to the displayed jobs with a `Cancel` or `Retry cancellation` button. It sends up to three requests at a time. Check each named failure before retrying.
- `Manage in Lidarr` means the transfer stays active. Lidarr queue removal can delete downloaded data. Soundspan leaves the transfer, files and monitoring settings alone.
- `Dismiss` hides a library download from your Activity once a worker has started it. It does not stop the download, and a dismissed download still finishes or recovers after a restart. A queued download that no worker has started has no `Dismiss`. Running TIDAL and Soulseek transfers and albums without verified transfer IDs have no stop control here. A fallback that returns to the queue can appear again. Clearing history only hides finished entries.

#### Retrying downloads

If a worker restarts or a queue job exhausts its retries, Soundspan checks the saved YouTube Music transfer ID. It resumes tracking that transfer even if the download source setting has changed. Activity dismissal leaves this recovery in place.

After an interrupted YouTube Music or TIDAL submission, Soundspan allows up to 15 minutes for the original worker to return a result. If Soundspan cannot confirm a YouTube Music submission, it marks the job failed. The provider may still have saved tracks. Check the music folder and run a library scan before retrying. An unconfirmed TIDAL album starts again and follows the current download source settings.

Admins can retry their own failed downloads in Activity. A pending track must still belong to the original playlist, and the admin must own that playlist. The failed entry stays visible if Soundspan cannot create its replacement.

A completed retry stays complete if Soundspan cannot start the follow-up scan. Run a library scan if the downloaded track is missing from the library.

Technical admin configuration and security notes are in [`CONFIGURATION_AND_SECURITY.md`](CONFIGURATION_AND_SECURITY.md).

### Sharing libraries between servers (Federation)

Federation lets two soundspan servers share their music libraries. Sharing is read-only: a connected server can browse and stream your library, but it can never change it.

> **Warning:** You always share the whole local library. That includes all its albums, all audiobooks, and the feed address of every podcast that any user of your server has ever subscribed to. You cannot leave out an album, an audiobook or a podcast. A private podcast address can contain a personal access key. Connect only to servers whose admin you trust.

Every connection has two separate roles:

- **Share my library** — you give another server access to your library.
- **Connect to a library** — you get access to another server's library.

Each direction is set up on its own. There is no single "two-way" switch. This is deliberate: each step tells you clearly whether it worked, so a connection can never half-succeed without you knowing.

Both controls live on the `Admin` page under `Federation`. Federation must be enabled on both servers. The server that shares its library must be reachable from the other server over HTTPS; for two-way sharing that means both servers need an HTTPS address the other can reach.

#### Share your library with a friend

1. Open `Admin -> Federation -> Share my library`.
2. Enter a name for the server you are sharing with. Tick the embeddings box if you also want to share the data behind vibe features.
3. Click `Issue credential`. The token is shown once — copy it before closing the dialog.
4. Send the token to the other admin, along with your server's URL. Once they connect, your server shows them under `Sharing to them`.

Online-status sharing is built into every connection, but it is private by default. A user only appears in the other server's Social tab if they turn on `Share online presence` in their own Social settings — one switch covers this server and its peers. Remote users always show under a `From <server name>` heading, so it is clear they are on another instance.

If a token is lost or leaked, use `Rotate` on that peer's card to issue a fresh one, or `Revoke` to cut off access.

#### Connect to a friend's library

1. Ask the other admin to issue a credential for you and send you the token, plus their server URL.
2. Open `Admin -> Federation -> Connect to a library`.
3. Enter a name for their server, their server URL, and the token.
4. Click `Connect with token`. Their library appears in your search and browse surfaces after the first sync.

If the connection fails, the error tells you why: the token was rejected, the server was unreachable, or its certificate failed validation. Each of these has a different fix, so read the message before retrying.

#### Two-way sharing

Two-way sharing means both servers do both steps:

1. You issue a credential for them, and connect to their server with the token they issued for you.
2. The other admin does the same on their side.

That is four steps across the two servers. Each peer's card shows the two directions separately — `Sharing to them` and `Consuming from them` — so you can always see exactly which halves are active, offline, or revoked. A peer card without a URL shows `No remote URL — they connect to this server`: that is a server you share to, so the connection always comes from their side.

#### Instance display name

By default your server introduces itself to peers using its hostname, which in container deployments can look like `soundspan-backend-84975bdf86-h27qt`. Set a friendly name in `Admin -> Federation -> Instance display name` before you issue or accept a credential so the other side sees something readable.

#### Health and diagnostics

The federation health panel shows per-peer sync freshness, stream usage, and the class of the last failure (unreachable, TLS, authentication, or invalid response). It also shows whether vibe embeddings are federating with each peer; if the peers run different embedding spaces, the panel says so and the fix is upgrading the out-of-date server.

### Social sharing between servers (Federation)

If your server is federated with others, two social surfaces can cross between them: online status and public playlists. Sharing follows the same choices you already made for this server — share your presence, or make a playlist public, and it applies to peers too, unless an admin created the connection without social access. Presence is off by default. The library itself follows a different rule: an admin shares it as a whole. See [Sharing libraries between servers](#sharing-libraries-between-servers-federation).

**Seeing friends on other servers.** When your server is federated, the Social tab gains sections like "From Family server" listing people on that server who chose to share. Peer status updates every few minutes — the tab shows how fresh each section is. To appear on other servers yourself, turn on `Share online presence` in `Settings -> Social` — the same switch that shows you on this server. Your current track travels only if `Share listening status` is also on.

**Playlists from other servers.** Public playlists are shared automatically between federated servers — public means public, on this server and its peers. Private playlists never leave your server; make a playlist private to stop sharing it. Peer playlists show up right alongside your own: in the sidebar playlist list and on the Playlists page, each marked with a small badge naming the server it comes from. Use the `All / Local / Peers` buttons on the Playlists page (or the sidebar's filter menu) to narrow the view, and the "From your peers" section on Home for a quick look. Open one to play it, `Follow` it (it stays live and updates when the owner changes it), or `Save a copy` (a snapshot that becomes a normal playlist of yours). Tracks you also have locally play from your library; the rest stream from the peer, and anything the peer can no longer provide is shown dimmed.

When you opt in, the other server sees your username, and your display name if you set one — that is how friends recognize you. What never crosses servers: your listening history, your private playlists, your email, and your login details. The podcasts that you subscribe to are part of the shared library, but without your name.

---

## See also

- [Deployment Guide](DEPLOYMENT.md) — Docker and compose deployment options
- [Configuration and Security](CONFIGURATION_AND_SECURITY.md) — Environment variables and security hardening
- [Integrations Guide](INTEGRATIONS.md) — Lidarr, Audiobookshelf, Soulseek, YouTube Music, TIDAL, podcasts, and OpenSubsonic
- [Environment Variables](ENVIRONMENT_VARIABLES.md) — Complete env var reference by container
- [Backup and Restore](BACKUP_AND_RESTORE.md) — What a backup holds, taking one, and restoring it on a new server
