# Device Library: Saved Music for Offline Playback

Status: shipped (partial: automatic sync, background transfers and playlists are not included)

## Goal

A listener saves owned albums and tracks in the web app and plays them without the server. The interface says "Save to this device" and "On this device", because "download" already means acquisition by the server.

## Scope

Only tracks with origin `LOCAL` can be saved. TIDAL, YouTube Music and peer tracks, podcasts, audiobooks and public shares cannot. Saving never triggers an acquisition.

## Server contract

`backend/src/routes/offlineDevice.ts` serves three routes under `/api/offline`. Each request authenticates again. None of them records a play.

| Route | Purpose |
| --- | --- |
| `POST /tracks/:id/prepare` | Resolves or encodes the file and returns its version, exact size, MIME type, actual quality and part layout |
| `GET /tracks/:id/parts/:index` | Returns one part of up to 4 MiB with its SHA-256 digest in `X-Content-SHA256` |
| `POST /reconcile` | Compares up to 500 saved files with the library and returns `ok`, `changed` or `removed` for each |

The version is opaque to clients. It has two halves. The first identifies the source recording by path, size and modification time. The second identifies the served file. A part request needs both halves, because parts of two encodes do not form one playable file. Reconciliation compares only the first half. The server evicts and rebuilds cached encodes, and that must not make a complete copy on a device look outdated. Reconciliation starts no encode.

A changed file answers 409. An index outside the file answers 416. The server reads one part into memory, never the whole file. It checks the file again after the read, so a part never mixes two versions.

`CachedTrack` records describe files of API clients. They do not name a device, so the web app neither reads nor writes them. The index on the device is the source of truth.

An older server has no device routes. A save then fails with a message, and the listener can retry it after the server update.

## Storage

IndexedDB holds the audio parts, artwork, the index, unfinished transfers, account profiles and waiting plays. Cache Storage holds only the offline page. `frontend/lib/deviceLibrary/storage.ts` defines the interface, and `indexedDbStorage.ts` implements it.

- Every record carries a scope: the web origin, the API base and the user id. Reads name one scope.
- The key of a saved file is scope, track and quality, so a repeated save cannot create a duplicate.
- An unfinished transfer lives in its own store. A file enters the index only in the transaction that counts its parts and bytes.
- At launch a sweep deletes parts and artwork without an owner. The list marks a file as missing when a part is gone.
- The budget applies to one account on one device. The default is 5 GiB. Nothing is evicted automatically.

Browsers report free space in rough steps, and Chromium can report far more than it grants. A transfer therefore checks the estimate before and during the save, and it also stops cleanly when a write fails because storage is full.

## Transfers

Transfers run only while soundspan is open, one track at a time. A Web Lock keeps two tabs from transferring at the same time. Browsers without Web Locks rely on the unique keys. Each verified part is stored at once, so a transfer continues with the missing parts. A 409 discards the parts and starts the track again, at most twice.

A lost connection, a full budget, a full device or an ended session stops the queue. An unavailable or damaged file stops only its own track.

Encoding a long recording can outlast the proxy timeout. The client repeats the prepare call, and the server joins it to the running encode.

## Offline access

The sign-in state has three values: signed in, signed out, and offline library.

| Event | Result |
| --- | --- |
| No server answers at launch, or none answers within 5 seconds | The account of the stored session opens its saved music. No other page opens. |
| The server rejects the session | Saved music locks. |
| 30 days pass without a confirmation by the server | Saved music locks until the listener reconnects. |
| The device clock is set back by more than 10 minutes | Saved music locks until the listener reconnects. |
| Sign-out | The listener chooses to delete the music or to keep it locked. |
| Another account signs in | It sees only its own music. |
| 30 days pass after a rejection without a new sign-in | The next launch deletes the music of that account. |

A marker in local storage ties the stored session to one account. The API client deletes it together with the tokens. A new session can therefore never open the music of the previous one.

An expired access token that cannot be renewed yet is not a rejection. The API client deletes the tokens when the server rejects them, and only then does the music lock.

In the offline library state the API client sends nothing except the session check. It repeats the check every 30 seconds, when the browser reports a connection and when the page becomes visible.

## Offline page

`frontend/public/sw-device-shell.js` keeps one version of `/on-this-device` while the device has saved music. A version is the complete HTML with its headers and every script, style and font that the HTML names, directly or through another file. The worker writes a new version into its own cache and then replaces one index entry. An incomplete version is deleted.

The cached HTML and its Content Security Policy header carry the same nonce. The nonce repeats on each offline launch, so it protects less there than a fresh one. Using it needs an injection into the static HTML, and that HTML contains no user content.

The worker opens the page only after a page load fails or gets no answer for 10 seconds. It never answers an API request. A worker update waits until playback and transfers are idle.

## Playback

`DeviceFileUrls` creates and revokes every object URL. The player and the audio engine hold a URL by role: current, next, loaded and preloaded. A URL is revoked when no role holds it. Load and preload get the same URL, because the engines match preloads by URL. The copy on the device is preferred online too.

Without a server the player looks for the next saved track in queue order and visits each entry at most once. A selection that cannot play stays in the queue. A broken copy is marked as missing. The player then uses the stream, or skips the track without a server.

## Plays

The outbox implements the `PlayTransport` interface of the play recorder. It stores the play id, the start time and the completion. Delivery runs in one tab at a time and in order. A play leaves the outbox only after the server accepted it. The play id makes a repeat harmless. Plays older than 30 days and plays that the server refuses are dropped with a notice. The outbox holds at most 5,000 plays.

## Browser support

"Verified" means that the required Chromium journeys pass. "Expected" means that the browser documents the needed features and nobody has tested it with soundspan.

| Browser | State |
| --- | --- |
| Chromium on desktop Linux (Playwright headless shell) | Verified |
| Chrome and Edge on desktop and Android, in a tab or installed | Expected |
| Safari on macOS and iOS, in a tab or on the Home Screen | Expected |
| Firefox on desktop and Android | Expected |
| Android WebView with the Howler engine | Expected |
| Any browser over plain HTTP, except on `localhost` | Not supported |

The journeys run `next start` behind a small fixture server. They leave these points unproven:

- the custom production server `frontend/server.js`, HTTPS and reverse proxies
- a real backend with real encodes, and large files
- storage eviction by a real device
- background playback, lock screen controls and installed apps

## Decisions

- **Blobs in IndexedDB instead of the origin private file system.** IndexedDB works on the main thread of every target browser and commits the index and the parts in one transaction.
- **Verified parts instead of the stream route.** The stream route has no validator and counts plays.
- **No signed URLs.** A part request uses the same bearer token as every other call, so a revoked session stops a transfer.
- **No client-side encryption.** The key would have to live next to the data. See [SECURITY.md](../SECURITY.md#music-saved-in-the-browser).
