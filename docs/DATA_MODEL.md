# Data Model

Entity relationships, classification, and resolution chains for soundspan's Prisma schema.

Schema source: `backend/prisma/schema.prisma` (79 models, 1785 lines)

## Entity Relationship Overview

`|o` on the parent side means that the link can be empty. `||` means that it is required.

```mermaid
erDiagram
    User ||--o| UserSettings : has
    User ||--o{ Play : records
    User ||--o{ Playlist : owns
    User ||--o{ LikedTrack : likes
    User ||--o{ LikedRemoteTrack : likes
    User ||--o{ DislikedRemoteTrack : dislikes
    User ||--o{ PlaybackState : has
    User ||--o{ SyncGroup : hosts
    User ||--o{ SyncGroupMember : joins
    User ||--o{ DiscoveryAlbum : discovers
    User ||--o{ CachedTrack : caches
    User ||--o{ ApiKey : has
    User ||--o{ ExternalIdentity : links
    User ||--o{ AppPassword : creates
    User ||--o{ InviteCode : creates
    User ||--o| UserDiscoverConfig : configures
    User ||--o{ FederationPeer : creates
    User ||--o{ ScrobbleConnection : configures
    User ||--o| ListenerTasteProfile : has
    User ||--o{ ListenerArtistPreference : prefers
    User ||--o| PersonalStationSettings : tunes
    User ||--o{ ListenerGenrePreference : prefers

    Artist ||--o{ Album : has
    Artist |o--o{ TrackTidal : "resolved from"
    Artist |o--o{ TrackYtMusic : "resolved from"
    Artist ||--o{ SimilarArtist : "similar to"
    Artist ||--o{ ArtistCatalogReleaseGroup : "catalog lists"
    Artist |o--o{ ListenerArtistPreference : "preferred in"

    Album ||--o{ Track : contains
    Album |o--o{ TrackTidal : "resolved from"
    Album |o--o{ TrackYtMusic : "resolved from"

    Track |o--o{ Play : "played in"
    Track |o--o{ PlaylistItem : "appears in"
    Track |o--o{ TrackMapping : "mapped by"
    Track ||--o{ LikedTrack : "liked by"
    Track ||--o{ MoodBucket : categorized
    Track ||--o{ TrackGenre : tagged
    Track ||--o{ TrackEmbedding : "has embeddings by space"
    Track ||--o| TrackFingerprint : "has fingerprint"
    Track ||--o| TrackLyrics : "has lyrics"
    Track |o--o{ Track : "deduplicates federated copies"
    EmbeddingSpace ||--o{ TrackEmbedding : contains

    FederationPeer |o--o{ Artist : mirrors
    FederationPeer |o--o{ Album : mirrors
    FederationPeer |o--o{ Track : mirrors

    TrackTidal |o--o{ TrackMapping : "mapped by"
    TrackTidal |o--o{ Play : "played in"
    TrackTidal |o--o{ PlaylistItem : "appears in"
    TrackTidal |o--o{ LikedRemoteTrack : "liked by"
    TrackTidal |o--o{ DislikedRemoteTrack : "disliked by"

    TrackYtMusic |o--o{ TrackMapping : "mapped by"
    TrackYtMusic |o--o{ Play : "played in"
    TrackYtMusic |o--o{ PlaylistItem : "appears in"
    TrackYtMusic |o--o{ LikedRemoteTrack : "liked by"
    TrackYtMusic |o--o{ DislikedRemoteTrack : "disliked by"

    Playlist ||--o{ PlaylistItem : contains

    SyncGroup ||--o{ SyncGroupMember : has

    Podcast ||--o{ PodcastEpisode : has
    Podcast ||--o{ PodcastSubscription : "subscribed to"
    PodcastEpisode ||--o{ PodcastProgress : tracked
    PodcastEpisode ||--o{ PodcastDownload : downloaded

    Audiobook ||--o{ AudiobookProgress : tracked
    Audiobook |o--o{ PlaybackState : "playing in"
```

## Entity Classification

### Local and Federated Music Catalog

| Entity                | Purpose                                                                   | Key Fields                                                                                                                                          |
| --------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Track`               | Local file-backed or peer-mirrored music row                              | `origin`, nullable unique `filePath`, `peerId`/`remoteId`, `dedupOfTrackId`, `dedupPinned`, durable identity keys, soft-removal and analysis fields |
| `TranscodedFile`      | Cached transcoded variant for locally served content                      | `trackId`, `quality`, `cachePath`                                                                                                                   |
| `EmbeddingSpace`      | Registry identity and lifecycle for one compatible vector space           | `family`, `checkpointHash`, `dim`, `preprocessing`, `status`, `hadVectors`                                                                          |
| `TrackEmbedding`      | Space-scoped 512-dim vector; peer embeddings can be imported when compatible | composite `(trackId, spaceId)` primary key, `embedding` (pgvector), `analyzedAt`                                                                  |
| `TrackFingerprint`    | Local Chromaprint plus optional AcoustID lookup state                      | primary/foreign key `trackId`, `fingerprint`, `duration`, lookup status/retry/result fields, timestamps                                              |
| `TrackLyrics`         | Synced/plain lyrics for a library track, local or from a peer             | `trackId`, `source` (lrclib, embedded, none)                                                                                                        |
| `LibraryHealthRecord` | Current missing-file or unreadable-metadata condition for one local track | unique `trackId`, `status`, `filePath`, `detail`, detection/update timestamps                                                                       |

`embedding_spaces` is the compatibility registry for every stored vector. Its
`status` is `active`, `migrating`, or `retired`. Exactly one active space serves
steady-state similarity queries. The durable `hadVectors` flag becomes true
when the first vector is stored and remains true if vectors are later removed;
the lifecycle uses it to distinguish a genuinely fresh empty space from a
previously populated space that lost data.

`track_embeddings` stores `space_id` as a required foreign key to
`embedding_spaces`. Its composite `(track_id, space_id)` primary key allows one
track to hold active and migrating vectors during blue/green re-embedding.
Reads, counts, ANN queries, federation exchange, and text searches select an
explicit registered space, so vectors from different model or preprocessing
identities are never compared as one set.

### Remote-Provider (catalog references)

| Entity         | Purpose                       | Unique Key          | Resolved To                |
| -------------- | ----------------------------- | ------------------- | -------------------------- |
| `TrackTidal`   | TIDAL track reference         | `tidalId` (numeric) | `Artist?`, `Album?` via FK |
| `TrackYtMusic` | YouTube Music track reference | `videoId` (string)  | `Artist?`, `Album?` via FK |

### Glue Layer (resolution/mapping)

| Entity         | Purpose                               | Links                                                                              |
| -------------- | ------------------------------------- | ---------------------------------------------------------------------------------- |
| `TrackMapping` | "We believe these are the same track" | `trackId?` → Track, `trackTidalId?` → TrackTidal, `trackYtMusicId?` → TrackYtMusic |

TrackMapping is **advisory, not authoritative**:

- Does not own data — connects independent records
- Each active combination of local, TIDAL and YouTube Music keys is unique. A track can participate in several distinct combinations.
- `confidence` field indicates match certainty
- `source` indicates how the mapping was created: `gap-fill`, `isrc`, `import-match`, `manual`, or `federation`
- `stale` retires a mapping. `staleAt` starts its retention period.
- An automatic mapping never joins songs of different artists, however close the title is. A provider song that no longer fits loses its place in the mapping and gets its own row. See [how soundspan compares artists](ARCHITECTURE.md#artist-check-for-track-mappings).

Each mapping must retain at least one link. Deleting a provider row from a
mapping with multiple links clears that provider key. The remaining links and
the retention timestamp stay intact. See
[provider track garbage collection](designs/provider-track-garbage-collection.md).

### Universal Entities (cross-provider)

| Entity   | Purpose                                | Notes                                                                                                                                    |
| -------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `Artist` | Universal artist (MusicBrainz-backed)  | `mbid` (unique), Prisma-maintained `updatedAt`, enrichment fields, `remoteTrackCount`, nullable `catalogSyncedAt`, optional peer identity                       |
| `Album`  | Universal album (release-group-backed) | `rgMbid` (unique), Prisma-maintained `updatedAt`, `location` enum (`LIBRARY`, `DISCOVER`, `REMOTE`, `FEDERATED`, `CATALOG`), nullable `catalogTouchedAt`, nullable `matchedRgMbid` and `rgMbidCheckedAt`, optional peer identity |

Remote tracks (`TrackTidal`, `TrackYtMusic`) resolve to `Artist`/`Album` entities via `artistResolutionService` and `albumResolutionService`. This enables:

- Artist pages that list a user's liked `REMOTE` albums next to the library albums
- Album pages for those `REMOTE` albums, which list the user's liked songs
- Unified play counts across providers

An artist page lists a `REMOTE` album only to a user who liked one of its
`TrackTidal` or `TrackYtMusic` rows. The provider must be connected for that
user, at least one liked row must not be linked to a visible library track,
and the library must not hold the album's match (see below). A `REMOTE` album
hides a MusicBrainz discography entry only when the entry's release group equals
its `matchedRgMbid`, because its album page then offers that download. A
matching title alone never hides an entry: the placeholder `rgMbid` is not a
release group that can be downloaded.

A `REMOTE` album that `albumResolutionService` cannot match starts with a
placeholder `rgMbid` of the form `remote:<hash>`. The
`remote-album-mbid-resolution` worker job looks up placeholder albums that hold
liked streaming songs in MusicBrainz and stores a confident release-group match
in `matchedRgMbid`; `rgMbid` itself never changes. Library and Search song rows
and the album detail response carry `matchedRgMbid`, and their add-to-library
options use it when it is set. The library holds a match when a `LIBRARY` album
with at least one visible local track has `rgMbid` equal to an album's
`matchedRgMbid`. Song rows and the album detail response then report
`matchedInLibrary: true`, the album is not offered for download or request, and
a `REMOTE` placeholder leaves the per-user remote album lookups behind album
lists, artist pages, and artist album counts. This is decided when each response
is built: the placeholder's `TrackTidal` and `TrackYtMusic` rows keep their
`albumId`, so a cleared or replaced match takes effect without moving rows back. A library
scan can adopt a placeholder by title; it then becomes a `LIBRARY` album that
keeps its `remote:` `rgMbid` and its `matchedRgMbid`, and the job, which only
checks `REMOTE` albums, leaves that match as it is. `rgMbidCheckedAt` records
the last check (Various Artists albums are marked checked without a lookup). An
album without a match is checked again after seven days, and a matched album
after thirty days, when a new answer replaces or clears the match. Artist browse
results come from the MusicBrainz cache, which can be up to 30 days old.

Metadata-catalog persistence stores each artist's last MusicBrainz
release-group list in `ArtistCatalogReleaseGroup`: one row per artist and
release group (composite key `artistId` + `rgMbid`) with `position`, `title`,
nullable `firstReleaseDate`, `primaryType`, and a `secondaryTypes` array. Each
sync replaces the artist's rows, and the rows are deleted with their artist.
They do not reference `Album`, so a collaboration owned by another artist, or a
release group held by an album in another location, stays in the artist's list.
Persisted catalog album skeletons use `Album.location=CATALOG` and
`catalogTouchedAt` for retention paging. `Artist.catalogSyncedAt` records the
last sync that stored at least one release group.

### Federation

| Entity                     | Purpose                                                                  | Key Fields                                                                                                                                                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FederationPeer`           | One host, consumer, or bidirectional instance link                       | `direction`, `baseUrl`, unique `credentialHash`, encrypted `outboundToken`, `scopes`, nullable `inboundStatus`, nullable `outboundStatus`, `showDedupedCopies`, nullable `maxConcurrentStreams`/`maxStreamKbps`, sync cursors, `createdById` |
| `FederationTombstone`      | Deleted host catalog identity retained for incremental peer deltas       | `entityType`, `entityId`, indexed `deletedAt`                                                                                                                                                                                                |
| `FederationPodcastListing` | Lightweight peer podcast catalog row; never a native subscription mirror | `peerId`, `remoteId`, `feedUrl`, `title`, nullable `author`/`imageUrl`, `updatedAt`; unique `(peerId, remoteId)`, indexed `feedUrl`                                                                                                          |
| `FederationPlaylistFollow` | A user's live follow of a peer's public playlist                         | `userId`, `peerId`, `remoteId`, `name`; cascades from both `User` and `FederationPeer`                                                                                                                                                       |

`FederationPeer.createdById` uses a restricted user relation, so an owning
administrator cannot be deleted while the peer remains. Deleting a peer
cascades to its mirrored artists, albums, tracks, audiobooks, and podcast
listings.

`inboundStatus` controls credentials presented by the peer and is populated for
`HOST` and `BOTH`. `outboundStatus` controls sync, health, playback, and online
provenance for `CONSUMER` and `BOTH`. Revocation sets both fields to `REVOKED`.
This separation ensures an outbound health failure cannot disable valid inbound
authentication on a bidirectional row. `maxConcurrentStreams` and
`maxStreamKbps` are nullable host-side limits; null preserves unlimited
streaming. During full sync, `lastSyncCursor` may
contain a JSON full-phase page cursor; completed syncs store the delta
high-water timestamp.

Mirrored `Artist`, `Album`, and `Track` rows store a nullable `peerId` and the
host's `remoteId`; each model has a unique `(peerId, remoteId)` pair. Local rows
leave both fields null. `Track.filePath` remains unique but is nullable because
federated tracks have no consumer-side file.

Mirrored `Audiobook` rows use the same nullable `peerId`/`remoteId` provenance
and unique pair. Their primary IDs are consumer-minted `fed:<uuid>` strings, so
they cannot collide with Audiobookshelf IDs. `AudiobookProgress` references the
audiobook through its `audiobookshelfId` field (a historic name — it holds
`Audiobook.id`, including `fed:` ids) with a cascading foreign key, so deleting
an audiobook removes its progress rows; `PlaybackState.audiobookId` is nulled
by the same mechanism. Federated progress uses the existing table and is never
written back to Audiobookshelf. Podcast peers
use `FederationPodcastListing` instead of `Podcast`; matching `feedUrl` values
drive native per-user subscription state without violating the global
`Podcast.feedUrl` uniqueness contract.

`Audiobook.sections` stores sync-time validated navigation as a discriminated
JSON object with `kind` (`chapters`, `parts`, or `none`) and ordered
`{ index, title, startSeconds }` entries. Legacy and federated rows may keep this
column null; API readers map null or invalid JSON to `none`. `numChapters`
is an unused legacy column retained in the schema; nothing reads or writes it.

### User & Auth

| Entity                           | Purpose                                                                                                                              |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `User`                           | Account with role, 2FA, profile; `pendingDeletionAt` reserves the account during administrative deletion cleanup. Admins set the album-request policy: `requestAutoApprove`, `requestOpenLimit?` and `requestWeeklyLimit?`, which replaces `REQUESTS_PER_USER_PER_DAY` for the user |
| `ExternalIdentity`               | OIDC link with `userId`, `provider`, and `providerSubject` keys; unique `(provider, providerSubject)` and `(userId, provider)` pairs |
| `AppPassword`                    | Revocable OpenSubsonic credential with AES-GCM `encryptedSecret`, `revokedAt`, and `lastUsedAt`                                      |
| `UserSettings`                   | Per-user preferences, OAuth tokens (encrypted) for YT Music and TIDAL                                                                |
| `ScrobbleConnection`             | Per-user outbound scrobble provider connection, encrypted credential/pending token, username, and enabled state; unique by user/service |
| `ApiKey`                         | Subsonic/API key auth                                                                                                                |
| `DeviceLinkCode`                 | Device pairing codes                                                                                                                 |
| `InviteCode` / `InviteCodeUsage` | Invite system                                                                                                                        |
| `MusicRequest`                   | Non-admin album request queue backing `/api/requests`: requester, `artistName`/`albumTitle`/`rgMbid`, `status` lifecycle (`pending`, `approved`, `fulfilled`, `denied`, `failed`, `cancelled`), reviewer fields (`reviewedById` is null with `reviewedAt` set when the requester's policy approved it), optional `downloadJobId` (not a foreign key; several requests can share one job, and an admin retry relinks a failed request to a new job), and `cooldownUntil` (set by a single admin decline while `REQUESTS_DENIED_COOLDOWN_DAYS` is above 0, null for stale bulk declines; while it is in the future and the setting is above 0, nobody can request the same `rgMbid`). `type` is `album` or `track`; a `track` row has a `trackTitle?`, and its `rgMbid` holds `tidal:<trackId>` or `ytmusic:<videoId>`. `origin` is `user`, or `play` for a song saved from a finished play. Responses to administrators never name the listener of a `play` row |

`User.passwordHash` is nullable for OIDC-only accounts. The credential-stranding
guard blocks unlinking an external identity when the account has no local
password and no other linked identity.

### Playback & Social

| Entity                          | Purpose                                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------------------------- |
| `Play`                          | Play history — links to `Track?`, `TrackTidal?`, `TrackYtMusic?`, `ListenSource` enum. `clientPlayId?` is unique per user and makes logging a play idempotent; `completedAt?` marks a finished listen; `recordedTrackKey?` (`library:<id>`, `tidal:<tidalId>` or `ytmusic:<videoId>`), `recordedTitle?`, `recordedArtist?` and `recordedAlbum?` keep the identity and metadata when the linked track is deleted. Repeat checks compare the key |
| `PlaybackState`                 | Per-user per-device queue/position state. `shuffleOrder` lists the indices of `queue` in play order, or is null when the order is unknown. `lastPlayedAt` is the last time the saving client played this queue, from the age it reports. Browsers keep that time across reloads with the queue it belongs to. It is null for a queue that client did not play, and for copied `legacy` rows, Subsonic queues and Listen Together queues. `isMixedQueue` is true when the full queue mixes tracks and episodes, even when `queue` keeps only part of it. `GET /api/playback-state/continue` reads at most ten rows through the `(userId, lastPlayedAt)` index |
| `SyncGroup` / `SyncGroupMember` | Listen Together sessions; `membershipFence` rejects commits from expired distributed lease holders |
| `ListeningState`                | Resume position for audiobooks/podcasts                                                           |
| `LikedTrack`                    | Local track likes                                                                                 |
| `TrackRating`                   | Per-user 1–5 star ratings keyed `(userId, trackId)`; served through the OpenSubsonic surfaces      |
| `LikedRemoteTrack`              | Remote track likes (Tidal/YT Music)                                                               |
| `DislikedRemoteTrack`           | TIDAL or YouTube Music song that a listener does not want recommended. A check constraint requires exactly one of `trackTidalId` and `trackYtMusicId`. Unique by user and song. Setting a like removes the row |
| `DislikedEntity`                | Library or peer song that a listener does not want recommended. `entityType` is `track` and `entityId` the `Track` id. It has no foreign key, so a dislike outlives a removed track |
| `Bookmark`                      | Per-user track bookmark with resume position and optional comment                                 |
| `CachedTrack`                   | Files that API clients report as kept, keyed by user, track, and quality. It names no device, and the web app does not use it |
| `ShareLink`                     | Revocable public share token for a playlist, album, or track, with optional expiry and play limit |

### Playlists

| Entity                 | Purpose                                                                                     |
| ---------------------- | ------------------------------------------------------------------------------------------- |
| `Playlist`             | User-owned playlist                                                                         |
| `PlaylistItem`         | Mixed-source items: `trackId?`, `trackTidalId?`, `trackYtMusicId?`                          |
| `PlaylistPendingTrack` | **@deprecated** — legacy Spotify import pending tracks                                      |
| `HiddenPlaylist`       | Per-user playlist hiding                                                                    |
| `SpotifyImportJob`     | Spotify playlist import state                                                               |
| `ImportJob`            | Provider-neutral playlist import job lifecycle, progress, summary, and resolved-track state |

### Discovery & Recommendations

| Entity                               | Purpose                                  |
| ------------------------------------ | ---------------------------------------- |
| `DiscoveryAlbum` / `DiscoveryTrack`  | Weekly discovery albums and their tracks |
| `DiscoveryBatch` / `DownloadJob`     | Download orchestration                   |
| `DiscoverExclusion`                  | Don't-suggest-again tracking             |
| `UserDiscoverConfig` / `UserMoodMix` | Per-user discovery preferences           |
| `UnavailableAlbum`                   | Albums that couldn't be acquired         |
| `SimilarArtist`                      | Weighted artist similarity graph         |
| `OwnedAlbum`                         | Album ownership tracking                 |
| `ListenerTasteProfile`               | Taste setup status per user. Every account-creation path writes a `PENDING` row with the user. No row means an existing listener who is never prompted |
| `ListenerArtistPreference`           | Saved artist choice with `position`. `artistId` becomes null when the artist row is deleted. The `artistMbid` and `artistName` snapshots then find the artist again by MBID, or by one matching normalized name. Unique by user and artist |
| `ListenerGenrePreference`            | Saved genre choice: case-folded `genre`, display `label` and `position`. Unique by user and genre |
| `ListenerSuggestion`                 | Artist suggested to one listener in Recommended For You. The rows whose `shelfDay` is the current UTC day are that day's shelf, ordered by `position`. `shownOn` is the last day on which the listener received the artist, which then rests. `hiddenAt` marks an artist the listener is not interested in. `artistKey` is the normalized name, because a suggested artist needs no `Artist` row. Unique by user and artist key. The worker removes rows that are not hidden 90 days after their last shelf |
| `RecentRelease`                      | Official album, EP or single dated from 90 days ago to 90 days ahead, by an artist that a listener follows. All listeners share the rows. `rgMbid` is the MusicBrainz release group, `artistName` the first credited artist, `artistCredit` the printed credit and `artistMbids` every credited artist. Each lookup replaces the rows of its artists |
| `ReleaseArtistCheck`                 | When MusicBrainz last answered for the releases of an artist. The worker looks an artist up again after 20 hours and removes the row after 30 days without a lookup |
| `ListenerRelease`                    | What one listener saw or hid. `shownOn` is the UTC day on which the release started its current run on the shelf. It then rests, so it is drawn rarely for 21 days. `hiddenAt` marks a release the listener is not interested in. Unique by user and release group. The worker removes rows that are not hidden 90 days after `shownOn` |
| `ChartSong`                          | Song of the Last.fm or Deezer chart behind Trending Now. All listeners share the rows, and each refresh replaces them. `songKey` is the normalized artist and title, `rank` the chart position. `album`, `isrc`, `coverUrl` and a missing `durationSec` come from Deezer, which last answered at `factsCheckedAt`. The worker asks again after 30 days. A chart whose `listedAt` is older than seven days is not shown |
| `PersonalStationSettings`            | Personal station tuning per user: `familiarity` 0 to 100, `energy` 0 to 100 or null for any energy, and `sources`. No row means 50, any energy and `LIBRARY`. Deleted with the user |

The listener taste rows are private starting hints. Only the owning listener can read them. The taste
service lowers their weight from 1 with no history to 0 at 50 distinct played tracks. They feed
previews, Favorites radio before the first play on any source, Recommended For You, New Releases For You, Trending Now and the personal station. They
never feed Discover Weekly or another path that can acquire music.

### Content & Media

| Entity                                                        | Purpose                                                                             |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `Podcast` / `PodcastEpisode`                                  | Podcast catalog (RSS-backed)                                                        |
| `PodcastSubscription` / `PodcastProgress` / `PodcastDownload` | Per-user podcast state                                                              |
| `PodcastRecommendation`                                       | Cached podcast recommendations                                                      |
| `Audiobook` / `AudiobookProgress`                             | Local Audiobookshelf rows and peer-mirrored audiobooks with local per-user progress |
| `Genre` / `TrackGenre`                                        | Unused. Genres are in the tag columns of `Track` and `Artist`                       |
| `MoodBucket`                                                  | ML-derived mood classifications                                                     |

### System

| Entity              | Purpose                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------ |
| `SystemSettings`    | Singleton admin config, including generated federation instance identity and catalog epoch |
| `EnrichmentFailure` | Retry tracking for failed enrichment lookups                                               |
| `Notification`      | User notification system                                                                   |

`SystemSettings.tidalStreamingUseInstanceAccount` puts every user's TIDAL
search, browse and streaming on the admin account. Rows in `UserSettings` keep
their own credentials.

`SystemSettings.saveTidalPlays` and `saveYoutubePlays` save finished songs to
the library. `upgradeYoutubeSongs` lets a lossless TIDAL download replace a song
from YouTube Music. `savePlaysAdminId` names the admin who turned saving on and
owns the downloads. If that admin is gone, the oldest admin owns them.

`SystemSettings.audiobookshelfProgressUserId` names the user who owns the
Audiobookshelf API key. Only this user's audiobook progress is sent to
Audiobookshelf. Null, the default, sends none. Deleting the user sets it to null.

`SystemSettings.federationInstanceId` and `SystemSettings.catalogEpoch` are
nullable schema fields populated with UUIDs when federation identity is first
needed. The instance ID remains stable. The epoch identifies the current host
catalog generation and forces consumers to perform a full sync when it changes.

## Durable Track Identity and Lifecycle

`Track.id` is the stable local identity. File paths remain unique and
authoritative for same-path updates, while nullable content and tag keys let the
scanner preserve that ID when a file moves, is renamed, or is retagged.

| Field           | Meaning                                                                                                  |
| --------------- | -------------------------------------------------------------------------------------------------------- |
| `audioHash`     | Indexed, non-unique `sha256:<hex>` hash of the primary encoded audio stream. Tag edits do not change it. |
| `audioHashedAt` | Time when `audioHash` was computed, used to track backfill and hash freshness.                           |
| `recordingMbid` | Indexed, non-unique MusicBrainz recording ID read from file tags.                                        |
| `isrc`          | Indexed, non-unique first ISRC read from file tags.                                                      |
| `removedAt`     | Indexed soft-removal timestamp. `null` means the track is active.                                        |

Identity keys are deliberately non-unique because the same audio or recording
can legitimately exist at multiple paths or on multiple releases. Matching
uses the precedence documented in
[`durable-track-identity.md`](designs/durable-track-identity.md): an existing
path wins first, then audio hash, recording MBID, ISRC, album position, and a
tightly bounded metadata fallback.

When a scan cannot find a track, the scanner sets `removedAt` and retains the
row and its relations. It also retains the associated `MISSING_FROM_DISK`
`LibraryHealthRecord`. Normal library, search, recommendation, and streaming
reads exclude these rows, while playlists keep them visible with
`playback.isPlayable: false` and `playback.reason: "track_removed"`.

If a matching file returns, a later scan clears `removedAt`, updates the file
fields, and restores the existing track and its relations. The scheduled purge
permanently deletes rows after `TRACK_REMOVAL_RETENTION_DAYS` (default `90`;
`0` makes them eligible on the next purge cycle).

## Federated Provenance and Local-Wins Deduplication

`Track.origin` separates file-backed `LOCAL` rows from peer-mirrored
`FEDERATED` rows. A federated row stores the owning peer and wire identity in
`peerId`/`remoteId`; its `filePath` is null. Its parent album uses
`AlbumLocation.FEDERATED`, and its artist and album carry the same peer
provenance.

The sync worker compares each federated track with active local tracks by audio
hash, recording MBID, ISRC, then release-group/disc/track position. When a local
match exists, the federated row remains as the peer-owned alternate and sets
`dedupOfTrackId` to the winning local `Track.id`. Browse and search suppress
federated rows with a dedup target by default; `showDedupedCopies` exposes only
the configured peer's alternates.
Deleting the local winner sets `dedupOfTrackId` to null, allowing the peer copy
to become visible again. Peer-to-peer row identity remains the unique
`(peerId, remoteId)` pair.

Administrator link and unlink actions set `dedupPinned=true`. Federation sync
and scanner reconciliation skip pinned rows. Reset clears the pin and
immediately applies the same strongest-first identity matcher, so automatic
arbitration resumes without waiting for another catalog sync or scan.

Federated rows are available to the web library, search, playlists, normal
stream resolution, intelligence surfaces, metadata-based lyrics lookup, and
Subsonic. The track catalog envelope carries optional nullable analyzer fields:
`bpm`, `beatsCount`, `key`, `keyScale`, `keyStrength`, `energy`, `loudness`,
`loudnessLufs`, `truePeakDb`, `dynamicRange`, `danceability`, `valence`,
`arousal`, `instrumentalness`, `acousticness`, `speechiness`, seven mood scores,
`danceabilityMl`, `moodTags`, `essentiaGenres`, and `lastfmTags`, plus the scoped
optional embedding. `Track.loudness` remains the Essentia Steven's-law value;
`loudnessLufs` and `truePeakDb` are EBU R128 integrated LUFS and dBTP measured
over the full native stream. `Album.albumLoudnessLufs` stores the local
duration-weighted energy mean, and `Album.albumTruePeakDb` stores the maximum
member track true peak; neither album value is federated. The consumer
validates finite numbers and bounded arrays/entries before upsert.
Denormalized artist counts, local file analysis/enrichment, imports,
acquisition/offline downloads, and share links remain local-only. Complete
peer streams may use `TranscodedFile`; audio-hash changes and peer deletion
invalidate both cache rows and files.

## Resolution Chains

### Track Playback Resolution (per-user)

```
PlaylistItem/Queue Item
  → trackId? → active Track.filePath where Track.removedAt is null (local file, best quality)
  → trackId? → active FEDERATED Track → consumer proxy → owning peer /api/federation/v1/stream/:remoteId
  → trackTidalId? → TrackTidal.tidalId → tidal-streamer:8585/user/stream/:tidalId (if the user has TIDAL OAuth or an admin shares the TIDAL account)
  → trackYtMusicId? → TrackYtMusic.videoId → ytmusic-streamer:8586/proxy/:videoId (public client or linked account)
  → Removed local playlist item → retained as unplayable with reason track_removed
  → Other unplayable item (skipped)
```

When a song is available from several sources, `SystemSettings.playbackSourceOrder`
decides the order. The default is `library,peers,tidal,ytmusic`. When a peer cannot
play its song, a local copy always comes first, and the setting orders the rest.

### Artist/Album Resolution (remote tracks)

```
TrackTidal/TrackYtMusic
  → artistResolutionService.resolveArtistForRemoteTrack → Artist (exact or similar name, or a new row, usually with a temporary MBID)
  → albumResolutionService.resolveAlbumForRemoteTrack → Album (existing album, or a new row with location=REMOTE)
```

### Gap-Fill (album page)

```
Album loads → check TrackMapping for existing mappings
  → missing tracks: search TIDAL API (if connected) → create TrackTidal + TrackMapping
  → missing tracks: search YT Music API → create TrackYtMusic + TrackMapping
  → next visit: TrackMapping cache hit, no API calls
```

## Enums

| Enum                  | Values                                                             | Used By                                                         |
| --------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------- |
| `ListenSource`        | `LIBRARY`, `DISCOVERY`, `DISCOVERY_KEPT`, `TIDAL`, `YOUTUBE_MUSIC` | `Play.source`                                                   |
| `ListenerTasteStatus` | `PENDING`, `COMPLETED`, `SKIPPED`                                  | `ListenerTasteProfile.status`                                   |
| `StationSources`      | `LIBRARY`, `ALL`                                                   | `PersonalStationSettings.sources`                               |
| `DiscoverStatus`      | `ACTIVE`, `LIKED`, `MOVED`, `DELETED`                              | `DiscoveryAlbum.status`                                         |
| `AlbumLocation`       | `LIBRARY`, `DISCOVER`, `REMOTE`, `FEDERATED`, `CATALOG`            | `Album.location`                                                |
| `TrackOrigin`         | `LOCAL`, `FEDERATED`                                               | `Track.origin`                                                  |
| `PeerDirection`       | `HOST`, `CONSUMER`, `BOTH`                                         | `FederationPeer.direction`                                      |
| `PeerStatus`          | `PENDING`, `ACTIVE`, `OFFLINE`, `REVOKED`                          | `FederationPeer.inboundStatus`, `FederationPeer.outboundStatus` |
| `LibraryHealthStatus` | `MISSING_FROM_DISK`, `UNREADABLE_METADATA`                         | `LibraryHealthRecord.status`                                    |
| `EmbeddingSpaceStatus` | `active`, `migrating`, `retired`                                  | `EmbeddingSpace.status`                                         |

## Migration Conventions

- All migrations via Prisma: `npx prisma migrate dev` (development) or `npx prisma migrate deploy` (production)
- Additive/non-breaking preferred: new nullable columns, new tables, deprecate-in-place
- Local file lifecycle code must scope track reads to `origin=LOCAL` before it uses `filePath`
- Peer-mirrored rows use nullable provenance fields and additive relations; deleting a peer owns their cleanup
- Provider tables (`TrackTidal`, `TrackYtMusic`), federation rows, and `TrackMapping` remain additive layers around the shared catalog
