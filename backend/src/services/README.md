# Backend Services

Start-here guide for business logic modules in `backend/src/services`.

## Start Here

1. API call entrypoints: `backend/src/routes/*.ts`.
2. Service-focused tests: `backend/src/services/__tests__/` and nested `__tests__/` directories under service domains.
3. Shared runtime helpers: `backend/src/utils/` and adjacent service modules.

## Import and discovery retries

Discover Weekly and Spotify import use `backend/src/utils/prismaReadRetry.ts`.
Standalone `findFirst`, `findUnique`, `findMany`, `count` and `aggregate` calls share the bounded Prisma retry policy. A single query has one retry sequence across observers. Batch reads stay lazy so Prisma can run them on the transaction connection.

Writes, transaction callbacks and other client operations run once. A connection failure can hide a successful commit. Check durable state before resubmitting a failed write. Only the workflow that can establish idempotency may decide to replay it.

## Podcast subscriptions and refresh

The subscription service looks up the normalized feed URL before parsing. It saves a new feed, its episodes and the first subscription in a single nested write. If another listener creates the same feed, the service joins by that exact URL. The listener and podcast key prevents duplicate subscriptions. A matching iTunes ID alone cannot substitute for the feed URL.

Podcast playback and progress saves check the episode, podcast and listener subscription together. A progress save and an unsubscribe each use a short serializable transaction. The service tries a transaction up to three times on a confirmed serialization failure or deadlock. A connection failure with an unknown commit outcome stops the operation. Unsubscribing removes that listener’s progress and download records in the same commit. Shared files have a separate lifecycle.

The background downloader reserves one slot per episode in each server process through cache lookup and transfer. It writes the shared file outside PostgreSQL and checks the subscription again in the transaction that saves a listener’s download record. The three-attempt limit covers both confirmed transaction aborts and transient query failures before the callback returns. A metadata failure cannot restart the transfer. An unreferenced file does not qualify for a cache hit.

The feed parser runs outside a database transaction. The refresh service retries only the initial read. It checks the stored URL, validators and refresh timestamp when updating a podcast. Feed metadata and episode inserts commit together. A concurrent change rejects the response. Fetch the current state before retrying an interrupted refresh.

## Mood assignments

Individual assignments and backfills use the same score writer. Each transaction locks one track, rechecks the analysis inputs and replaces only the known mood scores. A missing or changed analysis leaves its scores untouched. Reads can retry. A caller must check current state after a failed write. Backfills read up to 100 tracks in ID order per page. A run that exceeds 100,000 pages reports an error. Earlier transactions remain committed.

## Listener taste

`backend/src/services/listenerTaste/tasteHints.ts` is the interface for other features.
`loadTasteHints(userId)` returns the playable saved artist ids, the saved genres and a weight. The weight is 1 with no history and 0 from 50 distinct played tracks.
`selectTasteTrackIds` turns choices into playable track ids. It drops disliked tracks and tracks that cannot play now, caps each artist's share and fills the remaining share from neutral ids that the caller supplies.
Pass `localOnly` to `selectTasteTrackIds` to take the choices from local files only.
`trackPlayableNowWhere` in `backend/src/utils/librarySorting.ts` is the shared predicate for tracks that can play now. A track of an offline peer is left out, but its artist stays available.
Both functions accept a transaction client. Both only read.

WARNING: Do not feed the hints to Discover Weekly or to any other path that can acquire music.

`tastePolicy.ts`, `tasteSelection.ts`, `preferencePlan.ts` and `pickerPages.ts` hold the pure rules. The genre catalog reads the same fields that the genre station matches, so each offered genre selects tracks.

`tasteProfile.ts` answers which artists steer a listener's suggestions. `loadTasteProfile(userId)` weighs plays and likes from every source, dislikes and saved picks per artist, and also returns every artist the listener already knows. The rules are in `tasteProfilePolicy.ts`. `genreTracks.ts` keeps the random songs that stand for picked genres for one day in Redis, so every page and the worker follow the same artists.

## Artist suggestions

`backend/src/services/listenerDiscovery/artistSuggestions.ts` serves Recommended For You. The first read of a UTC day draws the shelf from the similar artists stored in `Artist.similarArtistsJson` and keeps it in `ListenerSuggestion`. `suggestionPolicy.ts` holds the pure scoring, resting and drawing rules.

Reading a shelf never contacts a provider. The worker job in `backend/src/workers/processors/listenerSuggestionsProcessor.ts` runs every six hours for listeners who played something in the last 30 days. It refreshes similar artists, draws the shelf and looks up pictures, for at most ten minutes. Only the picture route looks up a picture that is still missing.

## New releases

New Releases For You and Release Radar share the modules in `backend/src/services/listenerDiscovery/`:

- `recentReleases.ts` asks MusicBrainz for the releases of up to 25 artists in one query and stores them in `RecentRelease` for all listeners. Only the worker calls it.
- `newReleases.ts` personalizes the stored releases when a page loads. `releaseArtists.ts` maps the taste profile to MusicBrainz ids, `ownedReleases.ts` removes what the library has, and `releasePolicy.ts` holds the pure rules.
- `releaseRadar.ts` joins them with the Lidarr calendar. Lidarr gets eight seconds, and the radar goes on without it.
- `releaseLookupJobs.ts` queues the lookups. A visit queues one when an artist of the listener has no lookup of the last two days, at most every two minutes.

`backend/src/workers/processors/releaseLookupProcessor.ts` runs one lookup. It stops at the first failed query, because MusicBrainz answers every client with an error while it is busy. The next job continues with the artists that waited longest.

## Trending Now

`backend/src/services/listenerDiscovery/trendingSongs.ts` serves the global chart in the order that fits one listener. It reads stored rows only.

- `chartSongs.ts` keeps the chart in `ChartSong` for all listeners. Only the worker calls it. The chart comes from [`musicData`](#music-data), and Deezer adds the album, length, ISRC and cover of songs that are new in the chart.
- `trendingPolicy.ts` holds the pure rules: which rows count, how well an artist fits, and the order of one day. `seedNeighbors.ts` reads the stored similar artists for it and for Recommended For You.
- `libraryCopies.ts` finds the songs that the listener dislikes under any copy, and the copy in the library or on a linked server that can play now. The browser looks up streaming copies when the row comes near the viewport.

`backend/src/workers/processors/trendingChartProcessor.ts` runs every six hours for at most five minutes. A failed request keeps the stored chart, which is shown for up to seven days.

## Music data

`backend/src/services/musicData/` answers questions about music outside the library. `sources.ts` asks one service after the other and takes the first answer. Last.fm goes first, but it refuses keys without Pro: `lastfmAccess.ts` remembers that, so a refused key costs no request. Call these modules instead of `lastFmService` for data that another service has too.

- `similarArtists.ts` finds similar artists. `lookUpSimilarArtists` throws on a failure, so callers that store the result can keep the old one. `getSimilarArtists` returns an empty list then.
- `charts.ts` reads the song chart and the popular artists.
- `topMusic.ts` finds the best-known songs and albums of an artist and albums of a genre.
- `genres.ts` finds genres of artists and albums for servers without Last.fm data. `listenBrainzMetadata.ts` reads the ListenBrainz part.
- `artistNames.ts` corrects how an artist name is written before a download searches for it.
- `artistSummary.ts` reads the Wikipedia text about an artist.
- `deezerArtists.ts` finds the Deezer entry of an artist by name, and `deezerGenres.ts` maps fine genres to the broad ones of Deezer.
- `withinPageTime` in `sources.ts` keeps a slow lookup from holding up a page.

## Personal station

`backend/src/services/personalStation/personalStation.ts` serves the next batch. `stationPool.ts` coordinates the reads in `stationLibrary.ts`, `stationProviders.ts`, `stationHistory.ts`, `stationDislikes.ts` and `recordingLinks.ts`. `stationRanker.ts`, `stationBaseline.ts`, `stationCandidates.ts` and `recordingIdentity.ts` are pure. [The design](../../../docs/designs/personal-station.md) lists the pool, the ranking, the relaxation order and the rollout thresholds.

WARNING: Station pools are private to one listener. Do not store them in `libraryRadioCache.ts`.

## Service Modules

| Service File | Area |
| --- | --- |
| `backend/src/services/acquisitionService.ts` | Discovery and playlist acquisition with per-request results for individual tracks |
| `backend/src/services/adminConnectionTest.ts` | Direct, address-checked Lidarr and Audiobookshelf admin tests |
| `backend/src/services/albumResolutionService.ts` | Core |
| `backend/src/services/albumMatchPolicy.ts` | Shared fail-closed provider album artist/title/kind matching policy |
| `backend/src/services/albumReleaseKind.ts` | Reads album, EP and single from any catalog and decides which kinds a download must not mix up |
| `backend/src/services/albumDownloadJobs.ts` | Album download-job input, artist-name correction and creation |
| `backend/src/services/albumDownloadQueueOwnership.ts` | Persisted album-download queue ownership marker and metadata predicate |
| `backend/src/services/albumDownloadQueueService.ts` | Durable queue admission and recovery of pending albums, artist expansions and submitted transfers |
| `backend/src/services/albumDownloadCompleteness.ts` | Pure downloaded-versus-expected album track-count classification |
| `backend/src/services/artistDownloadExpansionJobs.ts` | Locked creation and active-job deduplication for durable artist discography expansion |
| `backend/src/services/albumTitleGuards.ts` | Shared remote-album placeholder-title classification |
| `backend/src/services/albumLoudness.ts` | Transactional active-track loudness rollups and per-album serialization |
| `backend/src/services/artistCountsService.ts` | Core |
| `backend/src/services/artistResolutionService.ts` | Core |
| `backend/src/services/artistSlotAllocation.ts` | Core |
| `backend/src/services/audioAnalysisCleanup.ts` | Core |
| `backend/src/services/audioFormatLabel.ts` | Scanner audio-format label derivation |
| `backend/src/services/audiobookCache.ts` | Core |
| `backend/src/services/audiobookshelf.ts` | Core |
| `backend/src/services/audioStreaming.ts` | Local and peer playback, bounded FFmpeg execution and byte ranges |
| `backend/src/services/backup/` | Whole-database backup export and fresh-install restore: archive format, key wrapping, catalog introspection, upload staging, schema reset, migration replay, data load, credential re-encryption, and restart/in-progress barriers |
| `backend/src/services/browseImageCache.ts` | Core |
| `backend/src/services/browseImageCacheQuota.ts` | Limits, least-recently-used eviction and cleanup of the browse image directory, which several backend processes can share |
| `backend/src/services/cacheHelpers.ts` | Core |
| `backend/src/services/coalescedLibraryScan.ts` | Deployment-wide full-library scan coalescing and follow-up admission |
| `backend/src/services/coverArt.ts` | Core |
| `backend/src/services/coverArtExtractor.ts` | Core |
| `backend/src/services/coverArtResize.ts` | Core |
| `backend/src/services/catalogSearch/` | External song, artist and album search: one adapter per catalog, listener access, time limits, page cache, and the filter for artists already in the library |
| `backend/src/services/curatedVibeMixDefinitions.ts` | Data-driven curated vibe mix catalog |
| `backend/src/services/dataCache.ts` | Core |
| `backend/src/services/deezer.ts` | Core |
| `backend/src/services/deviceTrackFile.ts` | Describes local recordings to devices, reads verified parts and compares saved files |
| `backend/src/services/discoverWeekly.ts` | Discover Weekly compatibility facade |
| `backend/src/services/discoverWeekly/batchLifecycle.ts` | Discover Weekly batch transitions |
| `backend/src/services/discoverWeekly/candidateSelection.ts` | Discover Weekly candidate eligibility |
| `backend/src/services/discoverWeekly/generationService.ts` | Discover Weekly generation orchestration |
| `backend/src/services/discoverWeekly/helpers.ts` | Discover Weekly pure helpers |
| `backend/src/services/discoverWeekly/index.ts` | Discover Weekly public service composition |
| `backend/src/services/discoverWeekly/lidarrCleanup.ts` | Discover Weekly Lidarr cleanup |
| `backend/src/services/discoverWeekly/playlistPersistence.ts` | Discover Weekly playlist persistence |
| `backend/src/services/discoverWeekly/recommendationStrategies.ts` | Discover Weekly recommendation strategies |
| `backend/src/services/discoverWeekly/state.ts` | Discover Weekly Prisma retry state |
| `backend/src/services/discoverWeekly/types.ts` | Discover Weekly shared types |
| `backend/src/services/discovery/discoveryAlbumLifecycle.ts` | Discovery |
| `backend/src/services/discovery/discoveryBatchLogger.ts` | Discovery |
| `backend/src/services/discovery/discoveryRecommendations.ts` | Discovery |
| `backend/src/services/discovery/discoverySeeding.ts` | Discovery |
| `backend/src/services/discovery/index.ts` | Discovery |
| `backend/src/services/discoveryLogger.ts` | Core |
| `backend/src/services/downloadDispatcher.ts` | Configured-source album download dispatch (policy resolution and provider routing) |
| `backend/src/services/downloadArtistMbid.ts` | Artist-MBID reuse and MusicBrainz fallback for manager-backed album downloads |
| `backend/src/services/downloadJobStatus.ts` | Shared download-job status transitions and guarded metadata patch writes |
| `backend/src/services/download/albumAttempt.ts` | Conditional worker updates, transfer ownership and recovery after a lost database acknowledgement |
| `backend/src/services/download/albumIdentity.ts` | Exact artist and album name matching for grabs, timeouts and retries |
| `backend/src/services/download/albumRetryStrategy.ts` | Same-artist fallback decisions and retry orchestration |
| `backend/src/services/download/albumSubmission.ts` | Provider selection and in-flight submission checks for redelivered album jobs |
| `backend/src/services/download/cancellation.ts` | Download actions, ownership checks, queued cancellation and manual job updates |
| `backend/src/services/download/downloadJobEvents.ts` | Closed typed download-job notification event vocabulary |
| `backend/src/services/download/downloadJobNotificationSubscriber.ts` | Notification-policy subscriber and delivery side effects |
| `backend/src/services/download/lidarrQueueReconciler.ts` | Snapshot-based Lidarr library and queue reconciliation |
| `backend/src/services/download/lidarrWebhookJobs.ts` | Transactional matching and replay handling for Lidarr callbacks |
| `backend/src/services/download/notificationDismiss.ts` | Ownership and status filter for dismissing an Activity entry |
| `backend/src/services/download/notificationRetry.ts` | Retry dispatch for owned Activity history and Spotify import fallback |
| `backend/src/services/download/pendingTrackRetry.ts` | Playlist ownership checks, pending-track search and retry dispatch |
| `backend/src/services/download/activeDownloadJob.ts` | Create a download job or reuse the active job of the same target, alone or in a caller's transaction |
| `backend/src/services/download/durableQueueJob.ts` | Admission-failure notes and retained Bull job checks shared by the album and song queues |
| `backend/src/services/download/providerOwnership.ts` | Provider ownership predicates for reconciliation reads and writes |
| `backend/src/services/download/retryJob.ts` | Atomic history replacement, guarded retry outcomes and follow-up scans |
| `backend/src/services/download/staleDownloadSweeper.ts` | Time-window-based stale download cleanup |
| `backend/src/services/download/youtubeAlbumTransfer.ts` | YouTube Music album transfer identity, receipt and status validation |
| `backend/src/services/download/youtubeSongTransfer.ts` | YouTube Music song lookup, receipt and status validation |
| `backend/src/services/download/tidalTrackTransfer.ts` | TIDAL track download options, reply validation and final refusals |
| `backend/src/services/matchTitles.ts` | Song title comparison for the TIDAL and YouTube Music matchers |
| `backend/src/services/songDownload/` | Durable single-song downloads: target keys, jobs, queue admission and recovery, provider downloads, completion, admin start and retry |
| `backend/src/services/songGenres/` | The genres of a song: the rule, a Prisma filter, the counts, and albums of the same genre |
| `backend/src/services/songSave/` | Save finished provider plays: isolated trigger, pure policy, library matching, decision and request storage |
| `backend/src/services/songUpgrade/` | Replace a YouTube copy with a lossless TIDAL file: eligibility, file identity, track re-point and the hidden folder for replaced files |
| `backend/src/services/musicRequestOrigin.ts` | Request origins and the rule that hides the listener of a play request |
| `backend/src/services/musicRequestSongs.ts` | Approval of song requests by a new decision against the current library |
| `backend/src/services/libraryFile.ts` | Resolve paths to regular library files with the scanner's link and hidden-folder rules |
| `backend/src/services/libraryFileScan.ts` | Queue a scan of only the files that soundspan just wrote |
| `backend/src/services/download/youtubeStop.ts` | Conditional album stop reservations, shared transfer checks and provider responses |
| `backend/src/services/download/youtubeStopPolicy.ts` | Eligibility and retry decisions for running YouTube Music library albums |
| `backend/src/services/embeddingSpaceLifecycle.ts` | Blue/green embedding-space cutover and retirement cleanup |
| `backend/src/services/embeddingSpaces.ts` | Provider-space registry resolution, active cache, and worker target |
| `backend/src/services/enrichment.ts` | Enrichment settings and compatibility facade over shared metadata field rules |
| `backend/src/services/enrichmentCommit.ts` | Conditional Redis state changes and paired enrichment notifications |
| `backend/src/services/enrichmentFailureService.ts` | Core |
| `backend/src/services/enrichmentSnapshot.ts` | Enrichment state validation, worker progress and control decisions |
| `backend/src/services/enrichmentState.ts` | Enrichment progress, control messages and Redis connection lifecycle |
| `backend/src/services/externalAlbumMatch.ts` | Certain MusicBrainz match for an album from another catalog, and whether the library has it |
| `backend/src/services/fanart.ts` | Core |
| `backend/src/services/featureDetection.ts` | Core |
| `backend/src/services/fileValidator.ts` | Core |
| `backend/src/services/federationCatalog.ts` | Host federation manifest, filtered catalog envelopes, and deltas |
| `backend/src/services/federationClient.ts` | Bounded, validated consumer HTTP client for peer calls |
| `backend/src/services/federationCredentialCipher.ts` | Federation outbound-token encryption and rolling-startup read compatibility |
| `backend/src/services/federationCredentials.ts` | Bounded, idempotent federation outbound-token startup backfill |
| `backend/src/services/federationCoverProxy.ts` | Backpressured consumer proxy for peer album covers |
| `backend/src/services/federationEmbeddingSpace.ts` | Federation embedding-space identity and compatibility decisions |
| `backend/src/services/federationEmbeddingSpaceHeader.ts` | Federation embedding-space response-header encoding and tolerant parsing |
| `backend/src/services/federationPeers.ts` | Encrypted peer credentials, identity, and linking lifecycle |
| `backend/src/services/federationPlaylistExport.ts` | Host export of every public playlist to peers with `social:read`. Private playlists are never exported |
| `backend/src/services/federationPeerPlaylists.ts` | Bounded on-demand peer playlist browse, resolution, follow, and copy orchestration |
| `backend/src/services/federationStreamProxy.ts` | Backpressured consumer proxy for peer audio streams |
| `backend/src/services/genericImportJobRunner.ts` | Core |
| `backend/src/services/hybridSimilarity.ts` | Core |
| `backend/src/services/imageBackfill.ts` | Core |
| `backend/src/services/imageProvider.ts` | Core |
| `backend/src/services/imageProxy.ts` | Core |
| `backend/src/services/imageStorage.ts` | Core |
| `backend/src/services/importJobStore.ts` | Core |
| `backend/src/services/itunes.ts` | Core |
| `backend/src/services/lastfm.ts` | Core |
| `backend/src/services/lastfmAccess.ts` | Remembers which API keys Last.fm refuses to send data for |
| `backend/src/services/lastfmApi.ts` | HTTPS endpoint for metadata, connection tests and scrobbling |
| `backend/src/services/listenBrainzMetadata.ts` | Genres and albums from the open ListenBrainz metadata |
| `backend/src/services/lastfmKeyTest.ts` | Admin test of a Last.fm API key, with and without Pro |
| `backend/src/services/trackTagRetry.ts` | Resets a song whose mood tag lookup failed for another attempt |
| `backend/src/services/libraryDownloadProcessor.ts` | Shared provider-backed library album download orchestration and fallback handoff |
| `backend/src/services/libraryRadioArtistQueue.ts` | Artist radio: songs of the artist mixed with similar library artists |
| `backend/src/services/libraryRadioBuilder.ts` | Core |
| `backend/src/services/libraryRadioCache.ts` | Shared, listener-independent radio pools and genre and decade aggregates in Redis |
| `backend/src/services/libraryRadioGenreCandidates.ts` | Genre station predicates and candidate pools shared with listener taste |
| `backend/src/services/libraryRadioPoolQueues.ts` | Liked, mood, and all-songs radio |
| `backend/src/services/libraryRadioQueue.ts` | Radio station contract and the shared steps that finish a queue |
| `backend/src/services/libraryRadioRandomSample.ts` | Pivot sampling over the indexed random track key |
| `backend/src/services/libraryRadioSeededQueues.ts` | Playlist and track-list radio from seed songs |
| `backend/src/services/libraryRadioStationSelection.ts` | Shared Quick Start, genre, and decade radio selection |
| `backend/src/services/libraryRadioTrackResponse.ts` | Library-radio playback response mapping |
| `backend/src/services/libraryRadioVibeFallbacks.ts` | Fills a vibe queue when too few songs match |
| `backend/src/services/libraryRadioVibeLog.ts` | Debug report of a finished vibe queue |
| `backend/src/services/libraryRadioVibeQueue.ts` | Vibe radio: songs that sound like one source song |
| `backend/src/services/libraryRadioVibeScoring.ts` | Ranks candidates by audio-feature and tag similarity |
| `backend/src/services/libraryOrphanCleanup.ts` | Deletes non-CATALOG library parents after their final track row is purged |
| `backend/src/services/libraryHealthDashboard/index.ts` | Library Health read-model composition and cached panel surface |
| `backend/src/services/libraryHealthDashboard/analysisCoverage.ts` | Local analysis, vibe, loudness, and failure coverage |
| `backend/src/services/libraryHealthDashboard/cache.ts` | Redis caching, invalidation, and request coalescing |
| `backend/src/services/libraryHealthDashboard/duplicateClusters.ts` | Report-only durable-identity duplicate clusters |
| `backend/src/services/libraryHealthDashboard/metadataGaps.ts` | Local metadata-gap counts and drill-down pages |
| `backend/src/services/libraryHealthDashboard/pagination.ts` | Bounded service-level offset pagination |
| `backend/src/services/libraryHealthDashboard/predicates.ts` | Shared visible-local track predicate |
| `backend/src/services/libraryHealthDashboard/qualityOutliers.ts` | Lossy album bitrate outlier analytics |
| `backend/src/services/libraryHealthDashboard/storageAnalytics.ts` | MIME, storage, bitrate, and artist analytics |
| `backend/src/services/libraryTrackPreferences.ts` | Core |
| `backend/src/services/lidarr.ts` | Core |
| `backend/src/services/lidarr/lidarrAlbumSelection.ts` | Pure Lidarr album catalog matching and edition fallback selection |
| `backend/src/services/lidarr/lidarrArtistCatalog.ts` | Artist presence and bounded album-catalog polling |
| `backend/src/services/lidarr/lidarrHttpClient.ts` | Bounded Lidarr HTTP transport |
| `backend/src/services/lidarr/lidarrQueue.ts` | Lidarr queue inspection and cleanup |
| `backend/src/services/lidarr/lidarrReconciliation.ts` | Queue and downloaded-album reconciliation snapshots |
| `backend/src/services/lidarr/lidarrReleaseGrab.ts` | Lidarr album monitoring, search, and edition fallback acquisition |
| `backend/src/services/lidarr/lidarrTagService.ts` | Lidarr discovery-tag lifecycle and artist tagging |
| `backend/src/services/lidarr/lidarrWebhookSetup.ts` | soundspan webhook in Lidarr and its secret |
| `backend/src/services/listenerDiscovery/` | [Artist suggestions](#artist-suggestions) outside the library |
| `backend/src/services/listenerTaste/` | Private artist and genre choices: storage, pickers, preview, and [recommendation hints](#listener-taste) |
| `backend/src/services/listeningStatistics/index.ts` | Private play statistics for one listener, from one repeatable-read snapshot |
| `backend/src/services/listeningStatistics/catalogLinks.ts` | Pure choice of rows to load, copies and links behind the recording catalog |
| `backend/src/services/listeningStatistics/copyPlays.ts` | Pure sums of plays per track key |
| `backend/src/services/listeningStatistics/listeningInsights.ts` | Pure source counts, discoveries, library coverage and data quality |
| `backend/src/services/listeningStatistics/listeningTrend.ts` | Pure zero-filled daily or monthly trend |
| `backend/src/services/listeningStatistics/playableTracks.ts` | Playable track payloads for the ranked recordings |
| `backend/src/services/listeningStatistics/playCalendarBuckets.ts` | Raw SQL counts per local day, one of the permitted classes in `AGENTS.md` |
| `backend/src/services/listeningStatistics/playTallies.ts` | Play counts per track, grouped by Prisma |
| `backend/src/services/listeningStatistics/recordingCatalog.ts` | Batched loading of played copies and the links between them |
| `backend/src/services/listeningStatistics/recordingCopy.ts` | Types for copies of a recording |
| `backend/src/services/listeningStatistics/recordingCopyMapping.ts` | Pure mapping from stored rows and snapshots to copies |
| `backend/src/services/listeningStatistics/recordingGroups.ts` | Pure grouping of verified copies |
| `backend/src/services/listeningStatistics/recordingRanking.ts` | Pure ranking of recordings, artists and albums |
| `backend/src/services/listeningStatistics/statisticsPeriod.ts` | Pure period boundaries |
| `backend/src/services/listeningStatistics/statisticsResponse.ts` | Pure assembly of the response |
| `backend/src/services/listeningStatistics/zoneCalendar.ts` | Pure calendar arithmetic in an IANA time zone |
| `backend/src/services/listenerCredentials.ts` | Listener session ownership and retirement of pending provider reads |
| `backend/src/services/listenTogether.ts` | Core |
| `backend/src/services/listenTogetherAvailability.ts` | Queue identity checks for late availability resolution |
| `backend/src/services/listenTogetherAvailabilityPublication.ts` | Resolve, revalidate, and publish per-user queue availability |
| `backend/src/services/listenTogetherCallbacks.ts` | Per-stage fenced snapshot, membership, and socket publication queue |
| `backend/src/services/listenTogetherClusterSync.ts` | Post-authority-check deferred cluster effects, replay watermarks, direct local identity revocation, and reconnect reconciliation ownership |
| `backend/src/services/listenTogetherDeadline.ts` | Bounded Listen Together Redis, publication, and shared-deadline operations |
| `backend/src/services/listenTogetherExternalSnapshot.ts` | Bounded adoption of externally produced group snapshots |
| `backend/src/services/listenTogetherGroupDeparture.ts` | Abort-aware fenced PostgreSQL departure, group ending, and host-transfer orchestration |
| `backend/src/services/listenTogetherGroupEnding.ts` | Idempotent fenced PostgreSQL group ending for normal and retry cleanup paths |
| `backend/src/services/listenTogetherGroupError.ts` | Stable Listen Together domain error |
| `backend/src/services/listenTogetherLeaseFencing.ts` | Mutation fencing contracts |
| `backend/src/services/listenTogetherInternalCompletion.ts` | Bounded ready-gate completion retry policy |
| `backend/src/services/listenTogetherManager.ts` | In-memory group state and shared normal/shutdown playback transitions |
| `backend/src/services/listenTogetherMembershipFence.ts` | Pre-write and pre-commit lease validation around PostgreSQL membership fencing |
| `backend/src/services/listenTogetherMembershipPublication.ts` | Committed membership overlay and publication |
| `backend/src/services/listenTogetherMutationAdmission.ts` | Command-owned HTTP/socket admission, shutdown-owned work, and fixed-deadline drain |
| `backend/src/services/listenTogetherMutationLock.ts` | Renewable per-group mutation leases and fencing tokens |
| `backend/src/services/listenTogetherPlaybackPosition.ts` | Playback position calculations |
| `backend/src/services/listenTogetherPersistenceState.ts` | Publication eligibility for periodic persistence |
| `backend/src/services/listenTogetherReadyGate.ts` | Ready-gate state transitions |
| `backend/src/services/listenTogetherResolution.ts` | Core |
| `backend/src/services/listenTogetherSnapshot.ts` | Version-aware snapshot membership and playback adoption helpers |
| `backend/src/services/listenTogetherShutdownDrain.ts` | Shared shutdown drain deadline and outcome |
| `backend/src/services/listenTogetherSocket.ts` | Socket command admission, fenced mutation orchestration, and ordered fanout |
| `backend/src/services/listenTogetherRestoreBarrier.ts` | Rejects new Listen Together socket connections while a restore runs or waits for its restart |
| `backend/src/services/listenTogetherSocketMutationAuthority.ts` | Locked Redis-authority hydration and stale local socket-group eviction |
| `backend/src/services/listenTogetherSocketMutationEligibility.ts` | In-lock pending-deletion check and local socket revocation for acting users |
| `backend/src/services/listenTogetherSocketPlayback.ts` | Socket playback command validation and manager dispatch |
| `backend/src/services/listenTogetherSocketRevocation.ts` | Retry-safe group and all-user socket eviction by socket and user identity |
| `backend/src/services/listenTogetherSocketReconciliation.ts` | Single-flight reconnect audit of exact attached socket-membership pairs; the current Prisma read is non-cancelable, so one 100-pair batch remains active until settlement before a coalesced trailing audit may start |
| `backend/src/services/listenTogetherStateStore.ts` | Core |
| `backend/src/services/listenTogetherUserCleanup.ts` | Abortable fail-closed administrative user cleanup with historical and final cluster revocation sweeps |
| `backend/src/services/listenTogetherUserEligibility.ts` | Transactional create/join and reconnect fences for pending user deletion |
| `backend/src/services/listenTogetherUserQuiescence.ts` | Bounded per-group local mutation-tail barrier before administrative user cleanup |
| `backend/src/services/localTrackFile.ts` | Served file of a local track, shared by playback and device transfers |
| `backend/src/services/localTranscodeCache.ts` | Filesystem signatures, local cache hits and staged encoding |
| `backend/src/services/lyrics.ts` | Core |
| `backend/src/services/m3uParser.ts` | Core |
| `backend/src/services/metadata/albumCoverResolver.ts` | Canonical bounded album-cover provider ladder, cache, and in-flight deduplication |
| `backend/src/services/metadata/albumEnrichmentFields.ts` | Shared MusicBrainz, genre, cover, and album-column enrichment rules |
| `backend/src/services/metadata/artistEnrichmentFields.ts` | Shared Wikidata-first bio, genre, image, and artist-column enrichment rules |
| `backend/src/services/metadata/artistImageResolver.ts` | Canonical bounded artist-image provider ladder, cache, and in-flight deduplication |
| `backend/src/services/metadata/catalogPersistence.ts` | Kill-switchable write-through and fresh read-first access for MusicBrainz album and track skeletons |
| `backend/src/services/metadata/discographyFiltering.ts` | Library artist discography secondary-type filtering policy |
| `backend/src/services/moodBucketService.ts` | Core |
| `backend/src/services/musicbrainz.ts` | Core |
| `backend/src/services/musicScanner.ts` | Core |
| `backend/src/services/musicScannerIdentity.ts` | Scanner artist and album identity resolution |
| `backend/src/services/musicRequestService.ts` | Album request deduplication, quota, review, and notification lifecycle |
| `backend/src/services/musicRequestBulkActions.ts` | Admin bulk request actions: approve one user's pending requests and decline stale ones in bounded batches |
| `backend/src/services/nativeCoverHealing.ts` | Core |
| `backend/src/services/notificationPolicyService.ts` | Core |
| `backend/src/services/notificationService.ts` | Core |
| `backend/src/services/outboundAddressPolicy.ts` | Shared outbound IP address classification policy |
| `backend/src/services/outboundUrlSafety.ts` | Core |
| `backend/src/services/personalStation/` | Private continuous station: tuning, candidate pool, ranking and fallback. See [Personal station](#personal-station) |
| `backend/src/services/pinnedLookup.ts` | Per-connection DNS lookup restricted to one host and its approved addresses |
| `backend/src/services/playbackAvailability.ts` | Providers and peers that one listener can stream from now |
| `backend/src/services/playbackBlock.ts` | Pure reasons and messages for tracks that cannot be played now |
| `backend/src/services/playHistoryTrack.ts` | Track shape shared by the play history and listening statistics responses |
| `backend/src/services/playRecorder.ts` | Only writer of `Play` rows: metadata snapshots, idempotent plays, single-scrobble completion |
| `backend/src/services/playTrackKey.ts` | Track identity stored with each play |
| `backend/src/services/playlistImportErrors.ts` | Safe diagnostics for playlist imports |
| `backend/src/services/playlistImportPreview.ts` | Shared playlist preview schema and source counts |
| `backend/src/services/playlistImportService.ts` | Playlist matching and import |
| `backend/src/services/playlistMutationLock.ts` | Shared Playlist-first lock and ordinary item-mutation transactions |
| `backend/src/services/playlistTrackResolution.ts` | Core |
| `backend/src/services/playbackContinuation.ts` | Read-only lookup of a recent music queue from another device |
| `backend/src/services/playbackContinuationPolicy.ts` | Pure snapshot eligibility, position and per-entry availability rules |
| `backend/src/services/playbackTrace.ts` | Playback telemetry |
| `backend/src/services/podcastBookmarkPolicy.ts` | Decides what a Subsonic bookmark or scrobble means for episode progress |
| `backend/src/services/podcastCache.ts` | Core |
| `backend/src/services/podcastDownload.ts` | Bounded episode downloads, file validation and cache cleanup |
| `backend/src/services/podcastErrors.ts` | Podcast error classes and log-safe failure details |
| `backend/src/services/podcastFeedFields.ts` | Shared feed and episode field projection |
| `backend/src/services/podcastFeedRefresh.ts` | Conditional RSS refresh and episode insertion |
| `backend/src/services/podcastListenerState.ts` | Subscription checks, progress saves, client bookmarks and atomic unsubscribe |
| `backend/src/services/podcastMedia.ts` | Shared media redirects, complete download validation and playback range fallback |
| `backend/src/services/podcastSubscription.ts` | Atomic subscription and concurrent feed creation |
| `backend/src/services/programmaticPlaylistArtistCap.ts` | Core |
| `backend/src/services/programmaticPlaylists.ts` | Programmatic playlist compatibility façade |
| `backend/src/services/programmaticPlaylists/activityMixes.ts` | Party, chill, workout, and focus mixes |
| `backend/src/services/programmaticPlaylists/audioAnalysisMixes.ts` | Audio-analysis energy, mood, dance, and acoustic mixes |
| `backend/src/services/programmaticPlaylists/contextualMixes.ts` | Tag, road-trip, and day-of-week mixes |
| `backend/src/services/programmaticPlaylists/curatedMixes.ts` | Data-driven daily curated-vibe mixes |
| `backend/src/services/programmaticPlaylists/index.ts` | Programmatic playlist public module surface |
| `backend/src/services/programmaticPlaylists/libraryMixes.ts` | Library-history, genre, era, artist-similarity, and discovery mixes |
| `backend/src/services/programmaticPlaylists/service.ts` | Mix rotation orchestration and shared service instance |
| `backend/src/services/programmaticPlaylists/shared.ts` | Shared types, selection helpers, constants, and service state |
| `backend/src/services/programmaticPlaylists/weeklyAndMoodMixes.ts` | Weekly curated and on-demand mood mixes |
| `backend/src/services/providerFidelity.ts` | Pure provider-fidelity cosine, recall-overlap, and gate evaluation metrics |
| `backend/src/services/providerFidelityValidation.ts` | Testable provider-fidelity sampling, orchestration, reporting, and CLI parsing |
| `backend/src/services/radioPlaylistIdentity.ts` | Generated-radio playlist discriminator and standard-list exclusion filter |
| `backend/src/services/radioPlaylistService.ts` | User-scoped generated-radio playlist persistence and mutation |
| `backend/src/services/radioVibeEngine.ts` | Core |
| `backend/src/services/rateLimiter.ts` | Core |
| `backend/src/services/releaseContracts.ts` | Core |
| `backend/src/services/remoteTrackBackfillService.ts` | Core |
| `backend/src/services/remoteLibrary/` | Per-user liked provider library loading, deduplication, derivation, and response mapping |
| `backend/src/services/remoteTrackMetadataRefresh.ts` | Core |
| `backend/src/services/scannedTrackPersistence.ts` | Scanner track persistence, audio-change invalidation, and album loudness refresh |
| `backend/src/services/scrobbleConnections.ts` | Encrypted per-user scrobbler connection and provider-auth lifecycle |
| `backend/src/services/scrobbleForwarder.ts` | Failure-isolated music event fan-out to the durable scrobble queue |
| `backend/src/services/scrobbleSigning.ts` | Last.fm API signature construction |
| `backend/src/services/scrobbleSubmission.ts` | Timeout-bounded Last.fm and ListenBrainz queue submission adapters |
| `backend/src/services/remoteTrackMetadataResolver.ts` | Core |
| `backend/src/services/remoteProviders/adapters.ts` | Shared remote playback, playlist-import, and playlist-row provider routing |
| `backend/src/services/remoteProviders/response.ts` | Sidecar status extraction and cleanup of unclaimed audio |
| `backend/src/services/remoteProviders/streamInput.ts` | Provider media identifiers and quality selections |
| `backend/src/services/remoteProviders/streamResponse.ts` | Shared audio headers and transport cleanup |
| `backend/src/services/remoteProviders/types.ts` | Canonical remote-provider identities and mapping/streaming translators |
| `backend/src/services/remoteProviders/youtubeDetail.ts` | YouTube Music catalog identifiers and album, artist and song response validation |
| `backend/src/services/remoteProviders/youtubeRetry.ts` | Deadlines and backoff for YouTube Music metadata and catalog reads |
| `backend/src/services/remoteProviders/youtubeSearchResponse.ts` | Catalog result checks and positional batch validation |
| `backend/src/services/remoteProviders/youtubeStreamInfo.ts` | Player fields for a requested YouTube Music recording |
| `backend/src/services/rssParser.ts` | Core |
| `backend/src/services/scannerAlbumDedup.ts` | Bounded normalized scanner-album duplicate merging before orphan cleanup |
| `backend/src/services/scannerAlbumIdentityPolicy.ts` | Shared deterministic scanner-album keeper preference |
| `backend/src/services/search.ts` | Core |
| `backend/src/services/simpleDownloadManager.ts` | Core |
| `backend/src/services/soulseek/albumCoherence.ts` | Pure Soulseek album-folder grouping, coherence eligibility, and peer-signal ranking |
| `backend/src/services/soulseek/albumFolderDownload.ts` | Soulseek folder selection and per-track retry. Ordered outcomes drive acquisition results, album totals and notification retries |
| `backend/src/services/soulseek/batchSearch.ts` | Process-wide batch search queue and its limits, per-track deadlines and cancellation |
| `backend/src/services/soulseek/downloadErrorCategory.ts` | Pure Soulseek download-failure classification that decides whether a peer counts toward the failed-user circuit breaker |
| `backend/src/services/soulseek/slskSession.ts` | slsk-client adapter for bounded session setup, credential tests and search result normalization |
| `backend/src/services/soulseek/trackTitleNormalization.ts` | Pure track-title cleanup that strips live, remaster, and similar descriptors before a Soulseek search |
| `backend/src/services/soulseek/trackTransfer.ts` | Soulseek transfer cancellation, deadlines and per-attempt partial files |
| `backend/src/services/similarArtistCards.ts` | Similar artists of an artist page, matched with the library |
| `backend/src/services/soulseekLibraryDownload.ts` | Soulseek album track-list resolution, batch download, and download-job persistence |
| `backend/src/services/socialPresenceEvents.ts` | Core |
| `backend/src/services/soulseek.ts` | Shared Soulseek session, search retries, peer ranking and downloads |
| `backend/src/services/spotify.ts` | Core |
| `backend/src/services/spotifyImport.ts` | Spotify import compatibility façade |
| `backend/src/services/spotifyImport/index.ts` | Spotify import public module surface and shared service instance |
| `backend/src/services/spotifyImport/jobManagement.ts` | Spotify import job reads, refresh, and cancellation |
| `backend/src/services/spotifyImport/lifecycle.ts` | Spotify import job start, acquisition, completion, and scan lifecycle |
| `backend/src/services/spotifyImport/matching.ts` | Spotify import library and MusicBrainz matching |
| `backend/src/services/spotifyImport/pendingTracks.ts` | Spotify import pending-track reconciliation and reads |
| `backend/src/services/spotifyImport/playlistBuilder.ts` | Spotify import playlist creation and post-scan matching |
| `backend/src/services/spotifyImport/preview.ts` | Spotify and Deezer import preview generation |
| `backend/src/services/spotifyImport/state.ts` | Shared Spotify import persistence, retry, cache, and logger state |
| `backend/src/services/spotifyImport/types.ts` | Shared Spotify import contracts |
| `backend/src/services/staleJobCleanup.ts` | Core |
| `backend/src/services/textEmbedding.ts` | Provider-backed text embedding and registered search-space routing |
| `backend/src/services/tidal.ts` | Admin account checks, conditional token refresh, search and downloads |
| `backend/src/services/tidalAuthResponses.ts` | TIDAL admin device, token, refresh and session response validation |
| `backend/src/services/tidalLibraryDownload.ts` | TIDAL album matching and submission through the shared library processor |
| `backend/src/services/tidalSharedAccount.ts` | Opens the shared listener session with the admin TIDAL account |
| `backend/src/services/tidalSharing.ts` | Sharing mode, session choice and quality mapping for the shared TIDAL account |
| `backend/src/services/tidalSharingSettings.ts` | Checks and applies saved changes to TIDAL sharing |
| `backend/src/services/tidalStreaming.ts` | Core |
| `backend/src/services/tidalTitle.ts` | TIDAL song title with its separate version label |
| `backend/src/services/trackMappingService.ts` | Core |
| `backend/src/services/trackAlbumResolution.ts` | Bounded external-track to MusicBrainz release-group resolution |
| `backend/src/services/trackBatch.ts` | Fixed worker pools for ordered playlist import, Soulseek track batches and Soulseek batch searches |
| `backend/src/services/trackDeletion.ts` | Transactional track deletion and former-album loudness refresh |
| `backend/src/services/trackEmbeddings.ts` | Transactional vibe pgvector reads, writes, generation finalization, ANN queries, and embedding counts |
| `backend/src/services/trackIdentityMatcher.ts` | Durable track move identity matching |
| `backend/src/services/trackPreference.ts` | Core |
| `backend/src/services/trackReconciliation.ts` | Core |
| `backend/src/services/trackRebinding.ts` | Moved-track identity persistence and audio-change decisions |
| `backend/src/services/trackReplacement.ts` | Replacement analysis, transcode invalidation, and loudness refresh |
| `backend/src/services/transcodeCacheStorage.ts` | Conditional cache publication, encoded byte accounting and bounded eviction |
| `backend/src/services/umapProjection.ts` | Core |
| `backend/src/services/unifiedTrackResponse.ts` | Core |
| `backend/src/services/userDeletion.ts` | Transactional deletion reservation, last-admin guards, and marker cancellation |
| `backend/src/services/vibeAlchemyBlend.ts` | Pure vector math that blends "more" and "less" alchemy seeds into one query |
| `backend/src/services/vibeAnalysisCleanup.ts` | Core |
| `backend/src/services/vibeCalibration.ts` | Vibe distance calibration |
| `backend/src/services/vibeEmbedJobs.ts` | Provider-backed audio embedding job lifecycle |
| `backend/src/services/vibeEmbeddingCoverage.ts` | Worker target-space audio embedding coverage metrics |
| `backend/src/services/vibeEmbeddingEligibility.ts` | Shared local-track eligibility for vibe production and coverage |
| `backend/src/services/vibeInvalidation.ts` | Atomic vibe-state reset and generation invalidation fence |
| `backend/src/services/vibeProvider.ts` | Validated, bounded vibe-provider HTTP client and registry-space trust boundaries |
| `backend/src/services/vibeVocabulary.ts` | Core |
| `backend/src/services/vibeVocabularyGenerator.ts` | Testable provider-backed vocabulary artifact generation |
| `backend/src/services/wikidata.ts` | Core |
| `backend/src/services/workerEventLoopMonitor.ts` | Core |
| `backend/src/services/youtubeDownload.ts` | YouTube sidecar client and bounded job status polling |
| `backend/src/services/youtubeLibraryDownload.ts` | YouTube Music album matching, submission and recovery by transfer ID |
| `backend/src/services/youtubeMusic.ts` | YouTube Music sidecar client, catalog matching and playback |
| `backend/src/services/youtubeMusicCredentials.ts` | YouTube Music account restoration, replacement and listener playback access |

## Update Rule

- Keep services reusable and route handlers thin. If service entrypoints or contracts change, update impacted docs/tests in the same change set.
