# Architecture

High-level runtime topology, request flows, and service interaction patterns for soundspan.

## Service Topology

```mermaid
graph TD
    Browser["Browser"]
    FE["frontend<br/>Next.js :3030"]
    BE["backend<br/>Express.js :3006"]
    BW["backend-worker<br/>Node.js, health and metrics on :3010<br/>(optional profile)"]
    PG["PostgreSQL<br/>pgvector/pg16 :5432"]
    RD["Redis 7 :6379"]
    TD["tidal-streamer<br/>FastAPI :8585"]
    YT["ytmusic-streamer<br/>FastAPI :8586"]
    AA["audio-analyzer<br/>Essentia/MusiCNN"]
    VQ["audio:clap:queue<br/>Redis provider jobs"]
    DC["vibe-provider-dclap<br/>DCLAP ONNX :8092<br/>(Compose/AIO default; Helm opt-in)"]
    PEER["peer soundspan instance<br/>/api/federation/v1"]
    IDP["OIDC identity provider"]

    Browser -->|HTTP/WS| FE
    FE -->|"custom-server streaming proxy /api/*, /rest/*, Listen Together WS"| BE
    BE --> PG
    BE --> RD
    BW --> PG
    BW --> RD
    BE -->|HTTP| TD
    BE -->|HTTP| YT
    BW -->|"HTTP downloads"| TD
    BW -->|"HTTP downloads"| YT
    AA --> PG
    AA --> RD
    BW -->|enqueue| VQ
    VQ -->|"BLPOP to worker"| BW
    VQ -.->|stored in| RD
    BW -->|"audio embedding HTTP"| DC
    BW -->|"TrackEmbedding writes"| PG
    BE -->|"text embedding HTTP"| DC
    BE <-->|"HTTPS catalog, cover, stream"| PEER
    BE -->|"HTTPS discovery, token, JWKS"| IDP
```

## Service Communication Map

| Source                   | Target                  | Protocol                                                                   | Port                            | Auth                                                                                                                          | Purpose                                                                                               |
| ------------------------ | ----------------------- | -------------------------------------------------------------------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| frontend                 | backend                 | HTTP (custom-server streaming proxy `/api/*`; Next route-handler fallback) | 3006                            | Bearer JWT (`Authorization` header, token in localStorage), plus `X-API-Key`; `?token=` query JWT only for media-element URLs | All API requests (admin-only surfaces such as Library Health included; Bull Board additionally accepts the path-scoped dashboard cookie minted from the Admin page; `/api/backup/download` accepts only the one-use backup cookie minted by `POST /api/backup/session`)                 |
| frontend                 | backend                 | WebSocket (Socket.IO, proxied by the custom server)                        | 3006                            | JWT (`handshake.auth.token`)                                                                                                  | Listen Together real-time sync                                                                        |
| backend                  | PostgreSQL              | TCP (Prisma)                                                               | 5432                            | Connection string                                                                                                             | All persistent state                                                                                  |
| backend                  | Redis                   | TCP                                                                        | 6379                            | None                                                                                                                          | Listen Together presence/state, OIDC flow state, cache, pub/sub, stream queues                        |
| backend / backend-worker | tidal-streamer          | HTTP                                                                       | 8585                            | `x-internal-secret` (`INTERNAL_API_SECRET`); `/health` exempt                                                                 | TIDAL OAuth, search and stream extraction (backend); library downloads (worker role) |
| backend / backend-worker | ytmusic-streamer        | HTTP                                                                       | 8586                            | `x-internal-secret` (`INTERNAL_API_SECRET`); `/health` exempt                                                                 | YT Music OAuth, search, stream proxy, browse shelves; `/yt/*` pasted-URL preview/stream/download jobs; library album download jobs |
| backend-worker           | PostgreSQL              | TCP (Prisma)                                                               | 5432                            | Connection string                                                                                                             | Background job state                                                                                  |
| backend-worker           | Redis                   | TCP                                                                        | 6379                            | None                                                                                                                          | Job queues (Bull/streams), scheduler claims                                                           |
| audio-analyzer           | PostgreSQL              | TCP (direct)                                                               | 5432                            | Connection string                                                                                                             | Analysis results write                                                                                |
| audio-analyzer           | Redis                   | TCP                                                                        | 6379                            | None                                                                                                                          | BRPOP job queue                                                                                       |
| backend / backend-worker | vibe-provider-dclap     | HTTP                                                                       | 8092                            | `x-internal-secret` (`INTERNAL_API_SECRET`)                                                                                   | Provider space identity plus text and audio embedding                                                 |
| backend / backend-worker | peer soundspan instance | HTTPS (`/api/federation/v1`)                                               | 443                             | Scoped instance Bearer token                                                                                                  | Catalog sync, health checks, cover art, and audio streaming                                           |
| backend                  | OIDC identity provider  | HTTPS                                                                      | 443                             | OIDC confidential client credentials                                                                                          | Provider discovery, authorization-code token exchange, and JWKS retrieval                             |
| backend / backend-worker | Lidarr                  | HTTP/HTTPS                                                                 | Configured URL                  | API key                                                                                                                       | Download requests, queue status, release calendar and webhook setup. Lidarr calls back on `/api/webhooks/lidarr`     |
| backend / backend-worker | Audiobookshelf          | HTTP/HTTPS                                                                 | Configured URL                  | API key                                                                                                                       | Audiobook catalog, covers, streaming and progress sync                                                |
| backend / backend-worker | Soulseek network        | TCP (`slsk-client`)                                                        | Server and peer ports           | Soulseek username and password                                                                                                | Peer file search and downloads                                                                        |
| OpenSubsonic client      | backend (`/rest`)       | HTTP/HTTPS                                                                 | 3006, or frontend proxy on 3030 | Local password, revocable `ssap_` app password, token digest, or API key                                                      | OpenSubsonic-compatible browse, state, and media operations                                           |

## Compose File Matrix

| File                                    | Purpose                                                                               |
| --------------------------------------- | ------------------------------------------------------------------------------------- |
| `docker-compose.yml`                    | Split-stack deployment (canonical ports)                                              |
| `docker-compose.aio.yml`                | All-in-one single container                                                           |
| `docker-compose.local.yml`              | Local npm/tsx dev with +1 ports (3031/3007)                                           |
| `docker-compose.services.yml`           | Optional Lidarr service                                                               |
| `docker-compose.override.ha.yml`        | HA-focused override                                                                   |
| `docker-compose.override.lite-mode.yml` | Analyzer-disabled override                                                            |
| `docker-compose.dev.yml`                | Deprecated development stack; use `docker-compose.local.yml` for host-run development |

## Request Flows

### Browser to API

```
Browser → frontend:3030 → custom-server streaming proxy /api/* → backend:3006 → Prisma → PostgreSQL
```

In same-origin mode the custom server (`frontend/server.js` and `frontend/server-proxy.js`) streams `/api/*` through http-proxy-middleware and preserves backend compression. The Next fallback (`frontend/app/api/[...path]/route.ts`) streams uploads directly to Node fetch. It applies the same nonce policy as the document proxy in the route handler to avoid buffering request bodies. Fetch decompresses responses, so the fallback removes the upstream encoding and length. Use `frontend/lib/api.ts` for browser API calls.

Both paths use `frontend/proxyTimeout.js` to bound the wait for upstream response headers. `PROXY_REQUEST_TIMEOUT_MS` defaults to 20 seconds. Playlist previews under `/api/import/preview` and `/api/import/m3u/preview` use the larger of 90 seconds and the ordinary budget unless `PROXY_IMPORT_PREVIEW_TIMEOUT_MS` overrides it. Bulk music requests under `/api/requests/bulk` get at least 90 seconds. Restore uploads under `/api/restore/uploads` get at least 120 seconds. Set positive whole milliseconds up to 2,147,483,647. Other values use the defaults.

A timeout returns `504 UPSTREAM_TIMEOUT`. Receiving headers ends this timer. The custom server retains a separate upstream inactivity timeout. Disconnecting the client stops the upstream transfer. An interrupted response fails the download. Proxy diagnostics omit the configured destination, request paths and upstream error text.

The browser JSON client gives a request one deadline across the response body, token refresh wait and retries. The default is 15 seconds. Both playlist previews have 60 seconds. Bulk request actions have 85 seconds. Creating and completing a restore upload have 120 seconds. The caller can cancel at any point. Audio and file streams use separate paths.

Plain GETs in one session share work when their endpoint, deadline length and error reporting agree. A request with its own cancellation signal or transport options runs independently. A timeout or fetch failure ends the operation. The client retries only after a successful session refresh.

Only a 401 carrying the authentication middleware's `AUTH_REQUIRED` marker permits session recovery before dispatching again, at most twice. One token rotation serves concurrent callers. It has its own 30-second deadline. Each caller can stop waiting without interrupting another. Credential publication and dispatch both check the session that started the operation.

### Music Playback (Local Library)

```
Browser → GET /api/library/tracks/:id/stream → backend reads file from /music → audio stream response
```

The web player logs plays itself. It adds `recordPlay=client` to the stream URL, so preloads, seeks and reconnects are not counted. When audio is heard it calls `POST /api/plays` with a generated `playId`, and it calls `POST /api/plays/:playId/complete` when the listen qualifies as finished. `frontend/lib/audio/playSession.ts` holds the policy. `backend/src/services/playRecorder.ts` owns every write to `Play`. For stream requests without that parameter, the backend logs a play itself. `HEAD` requests never log one.

Local files are served directly from the mounted `/music` volume. Transcoded variants are cached in `backend_cache` volume. The `/api/streaming` router carries authenticated playback client metrics; it does not serve audio.

The local cache key combines the track, quality, path, source byte size and filesystem modification time at nanosecond precision in a versioned SHA-256 digest. `TranscodedFile.sourceModified` records the same time at database precision. `cacheSize` counts encoded bytes only. A legacy local row without the digest is a miss. Identical path, size and timestamp cannot distinguish two recordings. The scanner also invalidates known replacements.

Each process shares a fill for the same source and quality. FFmpeg writes to a private staging path under the existing concurrency and timeout limits. A complete file gets a unique name before the index insert. A competing insert reuses the winner only after validation. Local fills check the current track path and source before and after insertion. Peer fills use independent names and retain catalog-based invalidation. The cache index contains no authorization decisions. Callers authorize playback before reading an entry.

The cache uses size-based eviction without a fixed TTL. PostgreSQL sums encoded bytes. Eviction considers up to 100 pages of 100 entries in last-access and ID order per pass. It stops when a candidate changes, so the next admission can recheck capacity. It removes files only after retiring the observed row. Files left by interrupted processes or failed unlinks can still consume disk space outside the index.

### Saved Music (Offline Playback)

```
Browser → POST /api/offline/tracks/:id/prepare → GET /api/offline/tracks/:id/parts/:index → IndexedDB
Player → object URL of the saved file (no request)
```

The web app saves local tracks in IndexedDB in verified parts. `backend/src/services/deviceTrackFile.ts` describes and reads the file that playback would serve. A service worker keeps the page `/on-this-device` for launches without a server. Plays wait in the browser and reach `POST /api/plays` with their original ids. The [design](designs/device-library.md) covers storage, offline access and browser support.

### Gap-Fill Playback (TIDAL)

```
Browser → GET /api/tidal-streaming/stream/:trackId
  → backend → tidal-streamer:8585/user/stream/:trackId
    → tidal-streamer uses tiddl + per-user OAuth token → TIDAL CDN
  → audio stream proxied back to browser
```

Each user authenticates their own TIDAL account via device-code OAuth flow. Stream quality is per-user configurable. The backend looks up the user's encrypted OAuth credentials from `UserSettings.tidalOAuthJson`.

The download and streaming clients share the device-code exchange and
response checks. Each client owns its credentials. Device links must use
HTTPS on tidal.com or a subdomain. A link without a scheme uses HTTPS.
The browser ties the code to the web session that initiated sign-in.
The admin and listener screens share device link validation and a single
polling timer per attempt. Each `slow_down` increases the interval by
five seconds for the rest of the attempt. HTTP 408 and 504 replies double
the delay. A denied, expired or consumed code ends the attempt.
A listener can
also supply a JSON object with a nonempty access token and a string refresh
token. The backend validates the input before storage.

Each API process orders listener credential changes with the same
[service](../backend/src/services/listenerCredentials.ts) for TIDAL and
YouTube Music. Each provider has its own state. The process caches up to
1,000 status flags per provider. A positive flag lasts up to 60 seconds
and a negative flag lasts up to 15 seconds. A TIDAL sign-in reserves
its order before the asynchronous enablement check. A disconnect
retires pending checks without waiting for them. A pending device poll
does not supersede a successful grant. A sign-in
waits for an earlier restore and confirms that the sidecar has cleared its
previous session before it saves a replacement. If the clear fails, the
saved credential remains unchanged. A failed restore reports a sign-in
error and leaves the saved credential available for a later restore.
After the provider exchanges a device code, an invalid reply, a superseded
sign-in or an installation failure stops the browser from polling that code.
Before exchange, a transport failure can retry until the code expires.
The backend reuses a session only when the sidecar confirms the listener
and the saved provider account. Legacy hints and status replies without
an account ID require a fresh restore on a session cache miss.

Streaming, playlist imports and track reconciliation pass the stored value to
one restore service. It applies the configured decryption policy and validates
the credential and sidecar reply. A refreshed token replaces the stored value
only if the listener and the original value still match. A disconnect,
replacement or concurrent update prevents the write. The search for a usable
TIDAL connection during track upgrades scans at most 1,000 pages of 100
listeners under the reconciliation timeout.

The backend sends the saved `tidal_user_id` to the sidecar as
`expected_user_id` on restore. The sidecar checks the account returned by
the provider session before installing a client. Legacy credentials can
supply a `user_id` hint. The verified session determines their account.
A `tiddl` renewal must match both the active account and the provider session.
The internal status response includes `tidal_user_id` for active sessions.

The backend owns a private, per-process cache for the eight personal TIDAL
browse routes. The saved listener connection in `UserSettings` determines
access on every read. The key covers the listener, connection revision,
stream quality, page, identifier and playlist limit. For authenticated v2
envelopes the revision uses the listener ID and public random salt and nonce.
Older rows use a listener-specific scrypt derivation. TIDAL and YouTube
Music use separate identifiers and share the [derivation budget](../backend/src/services/providerCredentialRevision.ts).
Each API process admits two derivations and queues up to six more. Further browse requests that
need a derivation return 503. The backend rechecks the saved connection
after derivation and before restoring a session. A replacement or disconnect
makes the old key unreachable. A failed lookup denies access. Browser
responses use `private, no-store`.

The sidecar returns `X-Soundspan-Tidal-Binding` only on successful personal
reads. For verified accounts it carries the Soundspan listener ID and TIDAL
account ID in one base64url-encoded JSON pair prefixed with `account.`.
The encoding provides no confidentiality. Keep this header out of logs,
traces, caches and public responses. The backend compares the exact pair
against the current connection. A legacy credential without a verified account
uses an opaque `legacy_revision` from the exact saved value at restore.
After a restore with token renewal, the backend saves the verified account
and the sidecar uses that account for the binding. The backend checks the
binding against the current credential before returning a fresh result.
The binding stays on the internal connection. A missing session returns
403. A missing binding or changed session returns 409. Upgrade the sidecar
before the API when rolling out the binding check. Legacy sessions need one
restore through the matching API to associate a revision with the connection.
Roll back in reverse order.

The cache stores validated shelf, category, mix and playlist data for at
most five minutes. It holds up to 256 encoded responses of 256 KiB each
and evicts the oldest on overflow. Larger responses bypass storage.
Expired or invalid entries trigger a fresh read. Equal requests share one
read. At 64 distinct reads in flight, additional misses return 503.
Hits and requests for an active read still work. Failed reads stay uncached.

The `tidalapi` browse client receives only the access token. The session
ID for the provider account and the profile ID must both match the primary
account before the client can serve a personal request.
A provider 401 with a token expiry indicator permits one retry through
the same verified renewal as streaming. Personal reads check the captured
connection again after receiving the result. Each browse request has one
15-second deadline for session setup, provider reads and any retry.
The `tidalapi` and `tiddl` clients use the remaining time for each socket
timeout. An inner renewal inherits the earlier deadline. A running worker
can finish after the caller times out. The transport checks the deadline
again before each SDK retry.

The sidecar supplies `tiddl` with a bounded HTTPX client for the device,
poll and refresh grants. The SDK provides the client identity and validates
the response models. Grant requests use the same form fields as the SDK,
do not follow redirects and never retry an exchange. The poll endpoint
returns HTTP 428 with `authorization_pending` or `slow_down` for the two
retry signals in [RFC 8628](https://www.rfc-editor.org/rfc/rfc8628.html#section-3.5).
Other OAuth rejections return HTTP 400 with `authorization_failed`.

The primary API uses the SDK's Requests session. Only an HTTP 401 during
saved-session verification permits a refresh. A socket timeout or provider
outage during verification keeps the listener's session available for a later
attempt. Signing out stops further HTTP retries from a pending restore. Provider
error bodies and token validation details stay out of sign-in replies and logs.

The sidecar keeps up to 50 authenticated browse sessions and 1,000 stream
manifests. Stream entries expire after ten minutes. Restoring, refreshing or
clearing a connection retires both sets of entries for that listener.
Workers check the connection before using a cached result and again before
storing a provider response. The auth lock precedes either cache lock.
Provider calls run outside those locks. The sidecar rejects late results with
401 for a missing session and 409 for a replacement. A 401 from the
current session invalidates its cached status for the next request.
The API checks the admin setting and sidecar availability before opening
a stream. It caches these checks for 30 and 10 seconds respectively.
A disconnect or replacement retires pending status, search, match and
stream results in the same API process. The API releases unused stream
bodies and cancels a pending audio request when the browser disconnects.
An open audio stream can finish.

The sidecar gives a listener's restore or token refresh one 30-second
deadline. Concurrent requests can share a refresh of the same connection.
A late token-expiry response can retry once with that connection's renewed
client. A clear or replacement retires pending restores, including work that
is waiting for a thread. A timed-out SDK call can keep its thread until
the provider responds. During that time, a duplicate exchange for the same
listener and refresh token returns 503. A timeout returns 504. Neither a
late result nor a failed refresh can overwrite a replacement sign-in.

TIDAL has **two separate auth identities**: the per-user OAuth above (streaming only) and a single admin-owned connection for downloads and [shared streaming](#shared-tidal-streaming), whose encrypted tokens live in `SystemSettings.tidalAccessToken`/`tidalRefreshToken`. Album and single-song downloads always use the admin connection (`backend/src/services/tidal.ts`), never per-user credentials. The admin connection is established exclusively through the `/api/system-settings/tidal-auth` device-code endpoints; the general settings API neither returns the token material (`GET` reports a `tidalConnected` boolean instead) nor accepts it on save, so a settings round-trip cannot overwrite the stored tokens.

The TIDAL sidecar keeps `app.py` as a compatibility entrypoint and composition
shim. Focused auth, browse, download, lifecycle, search, serialization, and
stream modules own route behavior; `tidal_runtime.py` owns FastAPI composition,
logging, paths, and client construction. Sidecar imports of shared helpers use
the repository-qualified `services.common` prefix.

#### Shared TIDAL streaming

`SystemSettings.tidalStreamingUseInstanceAccount` puts every listener on the
admin connection while `tidalEnabled` is on. The
[sharing module](../backend/src/services/tidalSharing.ts) resolves the session
for each request once: the reserved key `shared-tidal-account` or the listener
ID. Search, matching, streams, browse, playlist imports, metadata refresh and
track reconciliation use that key for the sidecar session and for the ordering
of credential changes. Personal credentials stay in `UserSettings` and are not
read. Sign-in requests for a personal account answer 409.

The backend decrypts the admin tokens only to send them to the sidecar, with
`tidalUserId` as `expected_user_id`. The status route reports `sharedAccount`
and availability flags without the account. A renewed access token is saved
only while the sign-in it came from is current. After a restore the backend
compares the saved sign-in with the one it sent. If another process replaced
it, the backend opens the new account once and otherwise clears the session.
When two processes restore at once, the superseded one waits up to five seconds
for the session of the other. A failed lookup of the mode rejects the request. Browse results are cached once
for all listeners under a revision of the admin sign-in. Each read checks the
mode and the sign-in in one database snapshot.

A change of the setting, the country or the admin sign-in retires pending
shared reads and clears the sidecar session. Other API processes cache the
mode for 30 seconds and the session status for up to 60 seconds. The admin API
rejects sharing without a connected account.

### Single-Song Downloads

```
Admin: POST /api/downloads/tidal-track
Finished play: completePlay → song-save job → save decision → approved MusicRequest
  → DownloadJob (type "track") and the song-download Bull queue
    → tidal-streamer or ytmusic-streamer writes one file under MUSIC_PATH
    → library scan of only that file
```

`DownloadJob.targetMbid` and `MusicRequest.rgMbid` hold the song key: `tidal:<trackId>` or `ytmusic:<videoId>`. The partial unique indexes then allow one active download per song and one open request per user and song. `metadata.currentSource` is set when the row is created, so the Lidarr, stale-job and scan reconcilers leave song rows alone. A five-minute sweep queues a row again when Redis lost its job.

The two entry points use different TIDAL endpoints on purpose:

| Endpoint | Used by | Existing files |
| -------- | ------- | -------------- |
| `POST /download/track` | Admin action | Keeps a file that is already there. Moves a broken one to `.soundspan-replaced/` once its replacement has passed the checks. Without hard links or no-replace renames, it copies to a free name |
| `POST /download/song` | Saved plays | Never changes a file. Reports `existing_file` and keeps it |

There is no fallback between them. A sidecar without `/download/song` answers 404, which ends the job. Songs from YouTube Music use `POST /yt/download/song`, with the same rule. Both sidecars prepare the audio in a hidden folder, compare its decoded length with the provider's, write the tags, and then publish it with a hard link or a no-replace rename. For saved plays, a filesystem with neither ends the job with `no_safe_publish`.

`POST /download/album` sends each track through the same steps as `POST /download/track`. A track that fails is listed in `errors`, leaves no file, and does not stop the others.

### Saving Finished Plays

`completePlay` has one winner per play. It queues a `song-save` job and never waits for it. The worker decides in this order: setting, metadata, earlier automatic requests for the song, declined album, daily cap, library match. YouTube songs must also be on a YouTube Music album. The outcome is counted in `soundspan_song_save_decisions_total`.

The request row stores the listener for the daily cap and for their own list. Responses to administrators leave the listener out, and automatic requests send no notifications.

An upgrade replaces a YouTube copy with a lossless TIDAL file. The worker reads both files before it acts. It points the existing `Track` row at the new file in one transaction and clears everything derived from the old audio, so likes, playlists and plays keep their track ID. An upgrade only starts when the music folder supports hard links, because they can restore a name without overwriting. The worker then retires the old file in three steps: rename it to a private `.soundspan-<uuid>` name in its own folder, check that it is still the exact YouTube file that was matched, and move it to `.soundspan-replaced/`. A file that fails the check gets its name back. If the TIDAL file has disappeared before this point, the track returns to the YouTube file and the job tries again. The job row records each name before it is used, so a repeated or overlapping attempt continues from the state that it finds.

### Gap-Fill Playback (YouTube Music)

The sign-in sidecar returns device codes only to the caller. It records credential changes and retries with the error class and numeric status, never the error message. The shared error helper logs the HTTP status, the operation, the error class and, outside sign-in and search paths, a redacted message. Keep request bodies, query strings and credential file contents out of diagnostics.

Install the YouTube Music sidecar before the backend. Roll back the backend first. The backend calls the internal `POST /auth/device-code/exchange` endpoint to obtain a grant without creating a listener session. It encrypts the grant in `UserSettings.ytMusicOAuthJson` before calling `POST /auth/restore`. The sidecar also accepts `POST /auth/device-code/poll` for API processes that install credentials during the exchange.

Each API process orders sign-ins and disconnects per listener. Connection checks require a saved credential. On a cache miss the API reads the saved link before trusting a live sidecar session. It caches up to 1,000 connection flags for 60 seconds on success and 15 seconds on a negative result. A successful database write can outlive a failed installation. The same API process retries installation from storage on a subsequent connection check. Disconnect removes the saved link before clearing the sidecar files. A failed cleanup can leave private files on disk. Retry disconnect to remove them. A restart or a second API process can lose the order of concurrent changes. Reconnect if the active account differs from the saved one.

Device authorization treats missing or blank access tokens, invalid JSON values and failed storage as terminal errors. A transport failure before the provider replies can be retried. If storage outlives its deadline, the sidecar returns HTTP 503 and keeps the listener's playlist cache invalid until the operation settles.

The backend checks the saved link before and after reading personal songs, albums, mixes and playlists for import. Concurrent lookups for a listener share one read. A link change discards unfinished private reads. An import without a usable connection tries the public playlist. Home, charts and moods use public data.

Only personal mixes need a cache identifier. The API checks the owner and decrypts the saved grant even on a cache hit. For authenticated v2 grants the identifier uses the provider, listener ID, random salt and nonce. For older grants the API rechecks the saved row after the shared scrypt operation. If all eight slots are occupied, a mixes request that needs this operation returns HTTP 503.

Keep `DATA_PATH` private to the YouTube Music sidecar. Each listener's OAuth and client files must be regular files directly under that directory. The sidecar refuses symbolic links, multiple hard links and files over the backend's 1 MiB JSON limit. It opens the files without following links and passes parsed data to the SDK. Concurrent requests on one client share a token renewal. The sidecar checks both file versions again before saving a renewed token.

Each write replaces one file at mode `0600`. Client construction and refresh reject an incomplete pair. If the second write fails, the sidecar restores the previous token or removes the first-time token. A process crash between the two writes or a failed rollback can require reconnecting the account. The write lock is local to one process. Do not share the writable credential directory between independent writers.

```
Browser → GET /api/ytmusic/stream/:videoId (or /stream-public/:videoId)
  → backend → ytmusic-streamer:8586/proxy
    → ytmusic-streamer downloads the full track via yt-dlp (HLS)
      into a bounded LRU disk spool (256 MiB default), sharing one
      download per track and quality across concurrent requests
  → Range requests served from the spooled file back to the browser
```

YouTube `videoId` is permanent; stream URLs from yt-dlp expire in hours. Only `videoId` is stored in `TrackYtMusic`, stream URL is extracted at playback time.

### YouTube URL Paste (Stream & Download)

```
Browser pastes a YouTube URL on /search
  → GET /api/youtube/info | /playlist-info (any authenticated user)
  → GET /api/youtube/stream/:videoId → ytmusic-streamer /yt/proxy/:id (instant playback)
  → POST /api/youtube/download (admin only)
    → ytmusic-streamer /yt/download → yt-dlp writes audio under YT_DOWNLOAD_DIR on the shared /music volume
    → backend watcher polls the job to a terminal state and enqueues ONE coalesced library scan
      (stable Bull jobId; completions during an active scan trigger exactly one follow-up scan)
```

Download endpoints (start/status/list/cancel) are admin-gated server-side (`requireAdmin`), matching the app's downloads model; the download UI and downloads polling are hidden for non-admin users. The ytmusic-streamer pod mounts the music volume for this flow (RWX in multi-node Helm deployments).

### Track Resolution Priority

With the default settings, resolution follows this priority chain:

```
LOCAL Track.filePath → TIDAL (if user connected or account shared) → YouTube Music → Unplayable
FEDERATED Track → owning peer stream proxy → local twin → mapped providers → Unplayable
```

Administrators can change the order of the library, peers, TIDAL and YouTube
Music with the **Playback Sources** setting
(`SystemSettings.playbackSourceOrder`, default `library,peers,tidal,ytmusic`).

The `TrackMapping` table bridges between local tracks and provider tracks.
Mappings are populated lazily during gap-fill, playlist import, background
reconciliation, or federation deduplication. A federated row can also point to
its local winner through `Track.dedupOfTrackId`.

#### Artist check for track mappings

The matchers score the title, artist, album and length of a song. Before a
candidate counts, [`canBeSameArtist`](../backend/src/utils/artistCredit.ts)
decides whether both songs can be by the same artist. It is a veto and does not
change the score. Library matching by names in playlist and M3U import,
background reconciliation, and the TIDAL and YouTube Music searches use it. It
ignores case, accents, punctuation and words such as "the", "and" and "band".

| Artists | Result |
| --- | --- |
| Equal ISRC | accepted, because the code names one recording |
| An unknown artist, Various Artists, a soundtrack or a cast | accepted |
| The artist of one song is in the credit of the other | accepted |
| One credit has all words of the other, and these are two or more | accepted |
| One word of a longer name, two credits that share another artist, a close spelling, a Latin and a non-Latin name, or a work with a catalogue number or key | accepted only if the lengths differ by at most 5 seconds |
| Anything else, also another name of the same artist | rejected |

A longer name such as "… Tribute" is accepted, and the score decides. An M3U
entry that matches by its path or filename is not checked.

The `track-mapping-reconcile` job also checks the stored mappings with the
source `gap-fill` or `import-match`. It runs shortly after the worker starts and
every six hours. Each run checks at most `TRACK_RECONCILIATION_MAX_ROWS` rows,
stops after `TRACK_RECONCILIATION_TIMEOUT_MS`, and continues later from a
position in Redis. It removes the key of the song that does not fit. If another
active mapping already has the remaining keys, it retires the wrong one.
Mappings with another source do not change, and no row, playlist item, play or
like is deleted.

Web and Subsonic playback try at most one local twin and one mapping per
provider before reporting the peer offline. Provider attempts follow the
configured playback source order. Each attempt checks the administrator
setting before selecting a listener. TIDAL requires an available sidecar and
a connected personal or shared account. YouTube Music can use its public client without a link.
For original quality the YouTube Music sidecar uses its default quality.
Disconnecting or replacing an account retires pending streams in that API
process. A client disconnect cancels the pending audio request. Playback
does not switch providers after sending headers.

### Listen Together (Real-Time Sync)

```
Browser ↔ Socket.IO WebSocket ↔ backend:3006
  → Redis pub/sub (cross-replica sync)
  → Redis state store (session persistence)
  → PostgreSQL (SyncGroup/SyncGroupMember persistence)
```

Listen Together uses in-memory state with Redis-backed cluster sync for multi-replica deployments. Mutation locks prevent concurrent state corruption. State is periodically persisted to PostgreSQL.

### Federated Library Sharing

```mermaid
sequenceDiagram
    participant Host as Host instance
    participant API as /api/federation/v1
    participant Worker as Consumer federation-sync worker
    participant DB as Consumer PostgreSQL
    participant Browser as Consumer browser
    participant Proxy as Consumer backend

    Host->>API: Export visible local artists, albums, tracks, tombstones
    Worker->>API: Pull manifest, catalog pages, or deltas
    API-->>Worker: Scoped generic media envelopes
    Worker->>DB: Upsert FEDERATED rows and local-wins dedup links
    Browser->>Proxy: Request federated cover or track stream
    Proxy->>API: Forward Range request with peer Bearer token
    API-->>Proxy: Cover or audio bytes
    Proxy-->>Browser: Same-origin streamed response
```

The host mounts the read-only `/api/federation/v1` surface for manifest,
catalog, delta, cover, and stream requests. It exports only visible local
library rows, so content received from another peer is never re-exported. The
consumer periodically materializes peer metadata in its own database. Its
browse and search reads therefore stay available when a peer is offline.

Pairing is directional and explicit. A host administrator creates a host peer
and receives its token once. A client administrator enters the host URL and
token to create a consumer link. Reverse sharing requires a separate host
credential and token exchange. Existing `BOTH` rows remain supported by
authentication, health, and sync reads.

Presence capability is granted implicitly to library peers, but each user stays
hidden unless they enable **Share online presence** in their Social settings.
That single setting controls visibility on the local instance and to federated
peers. **Share listening status** independently controls whether track details
are included. Every playlist marked public is available to peers with the
`social:read` scope; users must make a playlist private to prevent peer export.
On the consuming instance, the Social roster includes cached peer presence
whenever federation is enabled; there is no administrator display gate. A peer
snapshot read failure fails closed to the local roster instead of failing the
request.

The browser never receives an instance credential. Federated cover and stream
requests use the consumer's ordinary authenticated routes; the consumer backend
decrypts its outbound token and proxies the request to the owning peer. Audio
Range headers pass through, and the host remains responsible for any requested
transcoding and cache use.

### Audio Analysis Pipeline

```
backend-worker writes audio:analysis:queue in Redis
  → audio-analyzer BRPOP → Essentia analysis (BPM, key, mood, energy) → writes to PostgreSQL

backend-worker writes and consumes audio:clap:queue in Redis
  → backend-worker POSTs the audio reference to vibe-provider-dclap
  → DCLAP returns a 512-dim vector over HTTP
  → backend-worker validates the provider space and writes TrackEmbedding through Prisma/pgvector

backend text vibe query
  → backend POSTs text to vibe-provider-dclap
  → backend queries TrackEmbedding rows in the provider's registered space
```

The MusiCNN analyzer remains an independent worker and writes mood/feature
columns on `Track`. Its Redis read timeout defaults to 35 seconds and is kept at
least five seconds above `BRPOP_TIMEOUT`; deployments can tune it with
`AUDIO_REDIS_SOCKET_TIMEOUT`.

The `vibe-provider-dclap` sidecar is an HTTP-only inference provider. It reads
audio from the read-only music mount and has no direct PostgreSQL or Redis
access. The backend owns queue admission, retries, space registration, and
`TrackEmbedding` writes. Split Compose and AIO enable DCLAP by default. Helm
keeps `vibeProviderDclap.enabled: false` until an operator opts in.

The API process also serves `/api/vibe/map` by reading CLAP embeddings from PostgreSQL, projecting them through an in-process Node worker thread, and caching the normalized coordinates in Redis. That worker entrypoint must resolve in both tsx `src/` runtime and compiled `dist/` runtime layouts.

The same authenticated vibe router builds track- or mood-targeted journeys from
service-layer embedding reads (`trackEmbeddings.ts`) and reports library-relative
distance calibration from a bounded sample (`vibeCalibration.ts`). Calibration
results use the existing Redis cache; these services add no new runtime process
or network boundary.

### Enrichment Pipeline

```
Scheduler (backend or backend-worker) → enrichment worker
  → MusicBrainz API (artist/album metadata)
  → Last.fm API (similar artists, tags; needs a key with Pro)
  → Deezer API (similar artists and genres when Last.fm sends none)
  → ListenBrainz API (genres when Last.fm sends none)
  → Fanart.tv API (artist hero images)
  → Wikidata API (artist summaries)
  → writes enriched data to Artist/Album rows via Prisma
```

The worker wakes every five seconds and starts a regular cycle at most every ten seconds. A manual run or a library scan can start one at once. While it finds nothing to do, the interval grows to at most five minutes. The interval is fixed in code. `Artist.enrichmentStatus` tracks progress. `EnrichmentFailure` table tracks retry state for failed lookups.

The API and workers share `enrichment:state` in Redis 7. A progress update
compares the stored snapshot with the one used to decide the change. A
control request also publishes the command to `enrichment:control` and
`audio:analysis:control` in the same [Redis script](https://redis.io/docs/latest/develop/programmability/eval-intro/).
The Redis account needs `EVAL`, `GET`, `SET` and `DEL` for this key and
`PUBLISH` on both channels. The script checks both channel permissions before
writing. See [Redis script permissions](https://redis.io/docs/latest/develop/programmability/lua-api/).

Each stored snapshot carries an internal revision. The status API omits it.
After a disconnect or command timeout, Soundspan reads the current value
to confirm the result. It never resends a write after a lost reply. A
conflict can mean another writer changed the state after the request ran.
Read the status before repeating a failed control.
[Pub/Sub delivery](https://redis.io/docs/latest/develop/pubsub/) is best effort.
Disconnected subscribers can miss a command. A worker that acknowledges a
stored stop also holds scheduled cycles until a local start or resume.
This hold stays in that worker process. Run the same build on all API and
worker replicas. A writer that skips the comparison can overwrite a newer
snapshot.

At startup, only the worker holding `enrichment:cycle:claim` can initialize
the shared state. The worker preserves a stored pause or stop and skips
the first cycle if another writer wins. Ordinary reads and controls reject
malformed state.

Only repair of malformed state requires a Redis script that reads both
`enrichment:cycle:claim` and `enrichment:state` atomically. If the endpoint
cannot run the script across these keys, repair fails without replacing the
snapshot. The script verifies ownership and the exact stored value before
writing fresh progress. The worker logs a warning without the stored value.

## Backend Process Roles

The backend supports three runtime roles via `BACKEND_PROCESS_ROLE`:

| Role     | Serves API                | Runs Workers/Cron | Default |
| -------- | ------------------------- | ----------------- | ------- |
| `all`    | Yes                       | Yes               | Yes     |
| `api`    | Yes                       | No                |         |
| `worker` | No (health endpoint only) | Yes               |         |

For small deployments, `all` is fine. For scale-out, run separate `api` and `worker` containers sharing the same DB and Redis.

The entrypoint and its shared Prisma client use one startup configuration. Without an explicit role, `index.js` and `index.ts` run `all` with up to 12 pooled connections. The dedicated `worker.js` and `worker.ts` entrypoints default to `worker` with four. An API-only process uses eight. An invalid role triggers a warning and the entrypoint default. The API entrypoint rejects `worker`. The worker entrypoint rejects `api`.

#### Worker startup and migrations

The backend entrypoint applies database migrations. A dedicated worker of the same release can start first, so it [compares the migrations it ships](../backend/src/utils/migrationReadiness.ts) with the finished ones in the database before it reads anything else. It checks every two seconds and logs the first missing migration every 30 seconds. `/health/live` answers during the wait. `/health/ready` and `/metrics` return 503. After 15 minutes the worker exits with an error, and the container restarts and waits again. A database that has the soundspan tables but no migration history skips the wait.

Budget the sum of per-process limits across all replicas, including rollout overlap. Two API replicas and two worker replicas can use 24 pooled connections at the defaults. Allow additional connections for the analyzer, materialization, backup, migrations and other clients. Keep the total below PostgreSQL's [available connection slots](https://www.postgresql.org/docs/16/runtime-config-connection.html#GUC-MAX-CONNECTIONS) after subtracting reserved slots. Check the actual server settings and usage before scaling.

### Durable Worker Lanes

| Queue                  | Ownership      | Runtime contract                                                                                                                                     |
| ---------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `album-download`       | backend-worker | Durable Bull queue with two attempts and exponential backoff. One processor per worker plus a renewable Redis claim serializes provider dispatch across replicas; claim contention is re-enqueued with a delay. |
| `worker-artist-expansion` | backend-worker | Durable Bull queue that turns `Download all missing albums` of one artist into album downloads. Two attempts with exponential backoff, one job at a time per worker. |
| `generic-import`       | backend-worker | Durable Bull queue for playlist imports. Three attempts with exponential backoff, two jobs at a time per worker. |
| `song-download`        | backend-worker | Durable Bull queue for `song-download` and `song-save` jobs. Two attempts with exponential backoff, one job at a time per worker, and at most one job start every three seconds. A refusal that a retry cannot fix ends after one attempt. |
| `scrobble-forwarding`  | backend-worker | Durable, per-user-rate-limited Bull queue for Last.fm and ListenBrainz. Four processors consume secret-free jobs with three bounded attempts; invalid credentials disable only the exact connection that failed. |
| `release-lookup`       | backend-worker | Durable Bull queue with one job per listener, queued every six hours for active listeners and by a visit that finds no recent lookup. One attempt, one job at a time per worker, five minutes per job. Several workers can store the same releases safely. |

Scheduled and serialized worker operations share
`utils/schedulerClaim.ts`. The primitive acquires Redis `NX`/expiry leases with
bounded connection recovery, identifies each owner with a unique token, and
releases or extends a lease only when that token still owns it. Album downloads
use the same primitive instead of busy-polling while another replica holds the
claim.

Redis commands have a ten-second timeout. The scheduler retries reads and
owner-checked lease operations up to three attempts. A lost acquisition
reply requires a fresh lease or proof that the same invocation still owns
the key. The scheduler sends each reconciliation cursor write and circuit
breaker transition once. After a failed cursor write, the next pass reads
the stored position. The circuit breaker uses its process-local fallback
when the store is unavailable.

Shutdown stops admission and waits up to ten seconds for pending claim
operations and callbacks to finish. The Redis client has a separate ten-second
limit for QUIT. If the grace period expires or release fails, a lease can stay
in Redis until expiry. A targeted release always checks the stored owner.

Album downloads and artist expansion record `DownloadJob.startedAt` immediately
before dispatch. The write requires an active row with the same job ID, owner,
target and type. A redelivery skips missing and terminal rows. Local scans and
queue recovery only complete active matches. Their follow-up work uses the rows
returned by the conditional write.

Coarse feature flags (`AUDIO_ANALYSIS_ENABLED`, `DISCOVERY_ENABLED`,
`AUTO_PLAYLISTS_ENABLED`, and `FEATURE_REQUESTS`, all default `true`;
`FEDERATION_ENABLED`, default `false`) gate both sides. `FEATURE_REQUESTS`
gates `/api/requests` and the request-fulfillment reconciler. With a flag off, the API process mounts a disabled
handler for the subsystem's routes (requests get `404` with
`code: FEATURE_DISABLED`) and the worker process does not run its jobs. With `DISCOVERY_ENABLED=false`, the scheduler still registers the listener-suggestion, trending-chart and release-lookup jobs. The first two return at once, and no worker consumes the third. With `AUDIO_ANALYSIS_ENABLED=false`, the loudness backfill schedule stays but queues nothing. Disabling federation also prevents identity initialization,
tombstone writes, peer sync/health work, and federated playback branches. The flags are exposed through Helm values (`config.features.*`, with
`FEATURE_REQUESTS` as `config.features.requests`) and forwarded by the
docker-compose files.

### Scheduled Federation Jobs

| Job                                                                  | Schedule                                                                           | Purpose                                                                                                                     |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Federation sync (`federation-sync` queue: `sync-tick` → `peer-sync`) | Startup after 10 seconds and every `FEDERATION_SYNC_INTERVAL_MINUTES` (default 15) | Enqueue one coalesced, bounded catalog sync for each non-revoked consumer peer. The sync processor runs with concurrency 2. |
| Federation health (`federation-sync` queue: `peer-health`)           | Startup and hourly                                                                 | Ping consumer-peer manifests and update peer `ACTIVE`/`OFFLINE` status. Health work runs with concurrency 1.                |

### Scheduled Podcast Jobs

| Job | Schedule | Purpose |
| --- | --- | --- |
| Podcast feed refresh (`podcast-feed-refresh`) | One minute after startup, then every five minutes | Refreshes each feed whose last successful refresh is more than one hour old, one feed at a time. A claim lets one worker refresh at a time. A feed is cancelled after 30 seconds and stays due when it fails. A run starts no more feeds after five minutes, and the next run of that worker continues behind the last feed that it tried. The state of music enrichment has no effect. |
| Podcast cache cleanup (`podcast-cache-cleanup`) | Startup and daily repeat | Removes cached episode audio that has expired. |

### Scheduled Library Maintenance Jobs

| Job                                         | Schedule                 | Purpose                                                                                      |
| ------------------------------------------- | ------------------------ | -------------------------------------------------------------------------------------------- |
| Library scan (`library-auto-sync`) | Hourly, no startup run | Queues a full scan of the music folder while `Auto sync library` is on. Skips its turn when another full scan waits or runs. |
| Data integrity check (`data-integrity-check`) | Startup and daily repeat | Removes expired discovery exclusions, orphaned discovery, album and artist rows and old download jobs, and merges duplicate artists. Returns albums that Discover Weekly did not download to the library. Never removes songs. |
| Catalog retention (`catalog-retention-sweep`) | Startup and hourly repeat | Deletes unused catalog albums after `CATALOG_RETENTION_DAYS` (default `180`). |
| Audio hash backfill (`track-audio-hash-backfill`) | Startup one-shot         | Fills missing durable audio hashes in bounded pages without blocking startup.                |
| Loudness backfill (`track-loudness-backfill`) | Startup, then every six hours | Queues loudness measurement for tracks that have none, in batches of `LOUDNESS_BACKFILL_BATCH_SIZE`. |
| Track removal purge (`track-removal-purge`) | Startup and daily repeat | Permanently deletes soft-removed tracks after `TRACK_REMOVAL_RETENTION_DAYS` (default `90`). |
| Remote album MusicBrainz match (`remote-album-mbid-resolution`) | 10 minutes after startup, then hourly | Stores a confident MusicBrainz release-group match in `Album.matchedRgMbid` for placeholder `remote:` albums that hold liked streaming songs, 25 albums per run. The album's own `rgMbid` never changes, Various Artists albums are skipped, unmatched albums are checked again after seven days, and matched albums after thirty days. |

The worker process runs an event-loop stall watchdog (`services/workerEventLoopMonitor.ts`): its `/health/live` endpoint answers unconditionally, so a liveness-probe timeout usually means that the single-threaded event loop was blocked. Attribution has two paths: stalls the loop recovers from are logged by a `monitorEventLoopDelay` sampler naming the active Bull jobs (threshold `WORKER_EVENT_LOOP_WARN_MS`, default 1s); stalls that end in a kubelet kill can never reach that sampler (a pegged loop runs no timers), so the heavy queues (`worker-scheduler`, `worker-scheduler-maintenance`, `library-scan`, `album-download`) log a `job-start` line for every job. The last such lines before a stop show which jobs had started, and one of them is the likely cause. The line has the level `info`. Production uses the level `warn` by default, so set `LOG_LEVEL=info` on the worker to see it.

## Key Runtime Boundaries

- **Frontend API boundary:** `frontend/lib/api.ts` — all HTTP calls go through here. The `ApiClient` is composed from an abstract `ApiClientCore` (`frontend/lib/api/core.ts`, holding the token/URL/`request` plumbing) plus per-domain mixin modules under `frontend/lib/api/` (library, playlists, media, discover, downloads, podcasts, audiobooks, vibe, ytmusic, youtube, tidal, etc.); `api.ts` re-exports the shared response types and the `api` singleton, so consumers keep calling `api.<method>()` unchanged
- **Backend config:** `backend/src/config.ts` — Zod-validated env vars
- Use Prisma for database access. [AGENTS.md](../AGENTS.md#repository-specific-rules) defines the permitted SQL exceptions and verification requirements.
- Use shared logging helpers (`frontend/lib/logger.ts`, `backend/src/utils/logger.ts`, `services/common/logging_utils.py`). The API and workers register Prisma event handlers when constructing the shared client. Database warnings and errors log a fixed event name, the operation target and the reason. The reason masks quoted values and redacts URLs, credentials and email addresses. Optional development query timing logs the SQL text of slow queries and never logs argument values.
- **DCLAP provider boundary:** `services/vibe-provider-dclap/http_server.py` — authenticated HTTP-only embedding and space-identity contract
