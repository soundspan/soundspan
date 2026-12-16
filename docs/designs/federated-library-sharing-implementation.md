# Federated Library Sharing — Implementation Plan

Companion to [federated-library-sharing.md](federated-library-sharing.md) (the spec, issue #451). Drafted 2026-08-15 at the start of implementation on `feature/federated-library-sharing`. Status: **shipped** (F1–F14 complete). The spec's Resolved Decisions are implemented; this document records the build order, per-chunk contracts, and reviewed implementation decisions marked **[D]**.

## Context updates since the spec

- The **durable track identity prerequisite shipped** (#457, merged): `Track.audioHash`, `recordingMbid`, `isrc`, and `removedAt` all exist with backfill. The federation sync processor uses the same durable keys as its top dedup tiers, which is stronger than the original spec assumed.
- The removed-track exclusion audit introduced shared visibility fragments (`TRACK_VISIBLE_WHERE`, `LIBRARY_TRACK_WHERE`, `VISIBLE_TRACK_SQL`, `trackWhere()`); federation reuses the same pattern for origin scoping.

## Implementation decisions [D]

1. **Owner-reversed 2026-08-15: intelligence surfaces include federated tracks.** Mixes, radio, vibe/similarity, discovery seeds and recommendations, shuffle, Listen Together, and mood assignment/pools use the shared visible, local-wins browse predicate. File-backed analysis and enrichment queue-fill selectors remain local-only because consumers import peer features and embeddings instead of analyzing remote files.
2. **Owner-reversed 2026-08-15: Subsonic (`/rest`) exposes federated content.** Metadata, playlists, covers, streams, and downloads use the same visible, dedup-suppressed contract as the web library. Streams and downloads proxy through the owning peer.
3. **Owner-reversed 2026-08-15: complete federated streams use the consumer transcode cache.** A non-Range miss downloads to a temporary file, atomically renames it, records `TranscodedFile`, and then serves the complete file with Range support. Cache hits serve locally; Range misses remain direct passthrough and never cache partial content. Audio-hash changes and peer deletion remove cached rows and files.
4. **Tombstones are written only while federation is enabled** (`FEDERATION_ENABLED`), from the two places rows die: the retention purge and orphan cleanup. Tombstone retention is 90 days (`FEDERATION_TOMBSTONE_RETENTION_DAYS`). A cursor older than the retention window minus a two-day margin is rejected as stale, and the consumer performs a full resync. Duplicate tombstone rows for repeated deletion events are accepted because application is idempotent and retention removes them.
5. **Delta progress uses an `updatedAt` high-water mark plus instance `catalogEpoch`; full sync persists page progress.** Artist, album, and track rows all expose Prisma-maintained `updatedAt` values. The consumer persists the high-water timestamp in `lastSyncCursor`; the host uses a timestamp-and-ID keyset within each bounded delta page. During a full sync, `lastSyncCursor` instead stores `{ phase: "full", mediaType, cursor, serverTime, epoch }` after each applied page. A restart resumes that type and page with the saved host-time baseline after re-verifying the epoch. Because the in-memory seen set does not survive a restart, a resumed full sync performs one fresh bounded pass over the existing catalog pages to collect host IDs before unseen-row cleanup. This adds no endpoint and produces the same cleanup result as an uninterrupted full sync. A UUID `catalogEpoch` mismatch or stale cursor discards resume state and forces a new full resync. Full sync starts from the host manifest's `serverTime`, with a logged local-clock fallback for older hosts. A five-minute overlap on incremental pulls absorbs clock skew; idempotent upserts make overlap safe.
6. **Instance identity uses UUIDs.** Generated `federationInstanceId` and `catalogEpoch` UUIDs are stored in `SystemSettings` when identity is first needed and reported in the manifest.
7. **Embedding sharing ships as scoped API support host-side** (`embeddings:read` includes 512-dim vectors in track envelopes) **and consumer-side import into `TrackEmbedding`**, but federated tracks still do not join vibe/similarity in v1 (decision 1). Consumers advertise response-space validation with `X-Soundspan-Embedding-Space-Accept: 1`. Headerless pre-2.3 consumers receive vectors only while the exporter uses the seeded teacher space; after a non-teacher cutover they receive metadata without vectors until both peers are upgraded. The data lands so enabling intelligence later is a query change, not a resync.
8. **Owner-reversed 2026-08-15 for lyrics and stream caching; share links remain excluded.** Federated tracks may use metadata-only LRCLIB lookup, but embedded-file reads remain local-only. Complete proxied streams may enter the consumer transcode cache. Share links, acquisition downloads, and offline-library downloads remain deliberate egress exclusions: a consumer cannot grant third parties access to peer-owned media.
9. **Peer stream auth**: the consumer's backend attaches the outbound token as `Authorization: Bearer` on proxied requests. Browser never sees peer credentials; frontend URLs stay same-origin.
10. **Federated tracks keep local IDs.** The wire envelope uses the host ID. The consumer keys each mirror by `(peerId, remoteId)`. `unifiedTrackResponse` exposes `source: "federated"` and `peer: { id, name, online }`.
11. **Manifest instance name uses `HOSTNAME`.** `config.federation.instanceName` reports `process.env.HOSTNAME`, with `soundspan` as the fallback, because `SystemSettings` has no instance-name field.
12. **Existing denormalized artist counts remain local-only.** Federation sync may run the count backfill after catalog changes, but `libraryAlbumCount`, `discoveryAlbumCount`, and `totalTrackCount` exclude `FEDERATED` tracks. Peer-aware browse and search use their own row filters and projections.
13. **Owner-reversed 2026-08-15: federated lyrics use metadata lookup.** Visible, dedup-suppressed federated rows may query LRCLIB from synced metadata. Embedded tag extraction remains guarded by `origin: LOCAL` and a local file path.
14. **Bidirectional peers use one row with independent inbound and outbound state.** `BOTH` rows contain `credentialHash` plus `inboundStatus` for requests received from the peer, and `baseUrl`, encrypted `outboundToken`, plus `outboundStatus` for calls made to it. Authentication requires `inboundStatus=ACTIVE`; sync, health, browse availability, and proxy degradation use only `outboundStatus`. Because the federation tables remain unreleased within this PR series, the migration maps the former shared `status` value into the applicable direction fields and then drops that ambiguous column instead of carrying rollback-only writes. Rotation applies to inbound credentials on `HOST` and `BOTH`, preserves `ACTIVE` or `OFFLINE`, advances `PENDING` to `ACTIVE`, and never revives `REVOKED` peers. Pair linking generates a reciprocal short code and asks the host to call back through the same bounded `/pair` operation. Success upgrades the existing row on each instance to `BOTH`; callback failure returns a warning and retains a working one-directional link. Manual HOST, CONSUMER, and BOTH linking remains available. *(Superseded 2026-08: pairing codes, the `/pair` wire endpoint, and reciprocal/BOTH upgrades were removed — pairing is host credential + token only, one direction per act. Existing `BOTH` rows remain readable.)*
15. **Private-network federation is intentional.** Admin-configured HTTPS peer URLs may resolve to LAN, private, or VPN addresses. Federation requests disable redirects and bound time, retries, concurrency, and JSON response size. The public-address-only SSRF rule is not applied because private networking is a primary self-hosted use case; administrators must treat linked peers as trusted.
16. **Removed tracks never seed intelligence.** `TRACK_VISIBLE_WHERE` applies to play and like history used by mixes, radio, and recommendations, so retained soft-removed rows cannot influence generated results.
17. **Podcasts federate as listings, not `Podcast` mirrors.** Hosts disclose the complete subscribed-feed catalog to trusted peers with `library:read`. Consumers use `FederationPodcastListing`; native subscription by feed URL remains authoritative and episodes are excluded.
18. **Audiobooks federate as full mirrors with double-proxied playback.** Hosts export only `Audiobook.peerId = null`; consumers mint `fed:<uuid>` IDs with `node:crypto` `randomUUID()` and use `(peerId, remoteId)` for idempotency. Cover and Range stream requests recheck export eligibility. The peer calls the existing Audiobookshelf stream proxy, which inherits its single-track `media.tracks[0]` limitation.
19. **Wire additions do not break older consumers.** Manifest media types are bounded strings filtered to known types, count objects accept unknown keys, and additive manifest fields are tolerated. Tombstone fields remain strict, but unknown bounded entity types are skipped, counted, and logged once per sync. Malformed known tombstones still reject the page.
20. **Audiobook identifier deduplication is deferred.** v1 does not merge by ASIN or ISBN. A future local-wins policy may use those fields after collision and edition semantics are specified.
21. **Duplicate visibility is consumer-side and peer-specific.** The shared Prisma predicate admits a linked federated row when its owning peer has `showDedupedCopies=true`; the shared SQL predicate uses the equivalent bounded peer `EXISTS`. The default false value preserves prior suppression, including deployments with no federated rows.
22. **Host caps are nullable and enforced after peer authentication.** `maxConcurrentStreams` uses an atomic Redis `INCR`, a refreshed 60-second crash-recovery TTL, and an idempotent TTL-guarded decrement on response finish, close, request abort, and handler completion. Exhaustion returns typed `429` plus `Retry-After`. `maxStreamKbps` inserts a 100-millisecond byte-window pacing Transform in both track and audiobook pipelines. Null values bypass coordination and pacing.
23. **Manual dedup arbitration is pinned.** Link and unlink set `dedupPinned=true`; federation sync and scanner reconciliation use atomic `dedupPinned=false` update guards. Reset clears the pin and immediately runs the standard strongest-first matcher, recording a federation mapping when a local winner exists.

## Review disposition appendix

The release review accepted these behaviors without code changes:

- A stalled sync may transiently interleave with a replacement job; idempotent upserts repair the result.
- A concurrent MusicBrainz-ID uniqueness race may fail one sync attempt; the bounded retry and next sync self-heal it.
- Deleting a peer cascades its mirrored rows and playlist items. The destructive scope is disclosed in the changelog and confirmation UI.
- Full-resync counters may count the same logical row more than once across overlapping pages; the effect is cosmetic.
- Federation credentials share the configured HMAC pepper. Their independent random values and scoped verification make this acceptable for v1.
- The peer-specific limiter runs after authentication. The global API limiter still covers unauthenticated traffic.
- The 52 frontend component-suite failures measured on `main` remain the comparison baseline; the federation-specific regression must pass within that sweep.
- Duplicate tombstone rows are accepted because tombstone application is idempotent.

Page application batches remote identity reads, local deduplication lookups and
artist, album and track writes. Full and incremental syncs recompute counts for
touched artists. Full sync saves page progress and refreshes host IDs before
cleanup after a restart.

Each nonempty artist, album or track group uses one parameterized upsert in
the page transaction. The [database rule](../../AGENTS.md#repository-specific-rules)
limits this path to 500 rows per group. The consumer validates the returned
peer and row identities, then restores input order. A conflicting insert
keeps the stored local ID. A missing, duplicate or unexpected result aborts
the transaction.

When a track ID changes, the consumer checks active tracks from the same peer.
It groups each identifier type separately and keeps track positions scoped to
their album and disc. The first matching stored ID in ascending order wins.
Candidate reads return at most 500 rows. Each full page removes at least one
resolved identity before the next read. Each track page reads prior audio
hashes and candidate IDs in the same repeatable-read snapshot as the writes.
On a write conflict the page rolls back and the job retries from the saved
cursor. Cache file removal follows commit. For tracks with changed audio
hashes, a second check compares concurrent downloads with the current
recording. It keeps new audio and retires stale files before the cursor
advances. If that check fails after commit, playback still verifies the
recording and rejects stale files on lookup.

## Build chunks (each = one implementation increment + review gate + commit)

| # | Chunk | Status | Contents |
| --- | --- | --- | --- |
| F1 | Schema foundations | Complete | `FederationPeer`, `FederationTombstone`, `SystemSettings` UUID identity fields; `Track.origin` (`LOCAL\|FEDERATED`, default LOCAL), `Track.filePath` DROP NOT NULL, `peerId`/`remoteId` (+unique pair) on Artist/Album/Track; `AlbumLocation.FEDERATED`; expand-only migrations; scanner + purge + backfill guards (`origin: LOCAL`, `filePath: not null`) |
| F2 | Peer auth + credentials | Complete | `config.features.federation` (`FEDERATION_ENABLED`, default false); hashed peer credentials (reuse `apiKeyHash`); `requireFederationPeer(scope)` middleware → `req.federationPeer` (never `req.user`); admin peer CRUD routes (`requireAuth`+`requireAdmin`): create/list/rotate/revoke + pairing-code flow (DeviceLinkCode pattern; *pairing codes removed 2026-08 — host credential + token only*); per-peer rate limiter |
| F3 | Host federation API | Complete | `/api/federation/v1`: `GET /manifest` (UUID identity/epoch, `HOSTNAME` name, version, local-only counts, media types); generic keyset catalog and delta envelopes; cover and Range stream endpoints; visible local-library export only; `stream:read`/`library:read`/`embeddings:read` scopes; tombstone writes in purge + orphan cleanup |
| F4 | Consumer sync | Complete | `federation-sync` queue/processor: full import + delta; upsert FEDERATED artist/album/track rows keyed `(peerId, remoteId)`; identity-tier local dedup through `dedupOfTrackId` and `TrackMapping source:"federation"`; scoped embedding import; peer health; bounded/resumable/idempotent epoch resync; local-only denormalized counts preserved |
| F5 | Consumer playback | Complete | Stream route branch for `origin: FEDERATED` → proxy `{peer.baseUrl}/api/federation/v1/stream/:remoteId`; complete responses use the consumer transcode cache, while Range misses pass through without caching; cover proxy fallback; `unifiedTrackResponse` `source:"federated"` + peer info; play logging unchanged; offline-peer → 503 with typed code |
| F6 | Admin UI + API mixin | Complete | `FederationSection.tsx` (peers list/status/scopes/sync-now/revoke, add via pairing code or URL+token — *codes removed 2026-08, token only*), sidebar entry, `frontend/lib/api/federation.ts` mixin, features-context flag |
| F7 | Frontend provenance | Complete | `PeerBadge` via track-row/card badge slots; now-playing badge; flag-gated Search “Peers” pill; library Local/Peers filter; offline greying from `peer.online` |
| F8 | Surface scoping | Superseded by F11 | The former local-only intelligence, Subsonic, lyrics, and no-consumer-cache decisions were reversed by the owner on 2026-08-15. File operations, analysis/enrichment producers, import matching, acquisition/offline downloads, and share links remain local-only. |
| F11 | First-class federation | Complete | Audio features sync additively; intelligence and Subsonic use visible, dedup-suppressed federated rows; LRCLIB metadata lookup supports federated tracks; complete peer streams are cached with single-flight fills and hash-change/peer-delete invalidation. |
| F12 | Sync throughput + bidirectional peers | Complete | Page-batched existence/dedup reads, touched-artist incremental counts, resumable full sync with convergent cleanup, split inbound/outbound status, manual and reciprocal `BOTH` linking (*reciprocal/BOTH creation removed 2026-08 — two-way is now two one-way credential exchanges; existing `BOTH` rows stay readable*). |
| F13 | Podcast and audiobook media types | Complete | Additive manifest compatibility; podcast catalog listings and native subscription state; full audiobook mirrors, cleanup/tombstones/resume, provenance, local progress, and Range/cover double proxies. Closes #477. |
| F14 | Per-peer settings and dedup arbitration | Complete | Peer-specific duplicate visibility, nullable distributed host stream concurrency and bandwidth caps, admin settings and keyset arbitration APIs, durable manual pins honored by sync/scanner dedup, and UUID-backed federated audiobook IDs. Closes #476. |
| F9 | Docs + contracts | Complete | Architecture, data model, environment, security, feature index, route/service indexes, OpenSubsonic contract, changelog, and design status synchronized to F1–F8 |
| F10 | Release review + sweep + PR | Pending | Adversarial review, chunked regression sweep, all enforcement gates, and PR publication |

## Non-negotiable engineering constraints (from coding-handbook + AGENTS.md)

Expand-only migrations with `CONCURRENTLY` indexes; all outbound peer HTTP bounded (timeout, retry limit, backoff, concurrency cap) through a single federation HTTP client; peer sync bounded/resumable/idempotent/observable with keyset+epoch cursors; no floating promises; catch narrowed `unknown`; errors never identified by message text; raw-error leak ratchet at zero for all new files; functions ≤60 lines; TDD per chunk with negative-path tests at every trust boundary (peer auth scope enforcement, revoked/expired credentials, malformed envelopes, epoch mismatch, offline peer); mocked-prisma unit style per repo convention; targeted suites only; Prettier/format gate before every commit; no AI attribution in commits.

## Testing strategy

- Peer API: route tests with mocked prisma + supertest-style handlers (repo convention), covering scope enforcement, pagination, tombstones, Range streaming, and rejection paths.
- Sync: processor tests proving idempotent re-runs, epoch resync, dedup tiers (local wins), tombstone application (soft-hide vs delete), embedding import gating.
- Playback proxy: Range passthrough, peer-offline 503, no credential leak to client.
- Frontend: component tests for PeerBadge rendering, filter pills, admin section states.
- Flag-off: with `FEDERATION_ENABLED=false`, routes unmounted (404 FEATURE_DISABLED pattern), workers unregistered, zero schema-visible behavior change.
