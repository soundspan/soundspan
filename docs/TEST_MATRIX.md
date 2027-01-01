# Test Matrix

Canonical domain-to-test mapping for fast, targeted verification.

## Constraints

- Prefer targeted impacted commands from this matrix before broad suite runs.

## Fast Commands

### Backend (Jest)

```bash
# Single test file
npm --prefix backend test -- <testFile>

# Pattern match
npm --prefix backend test -- --testPathPatterns "<pattern>"

# With coverage (slower)
npm --prefix backend run test:coverage
```

### Frontend

```bash
# Unit tests (Node test runner, use the version in .nvmrc)
npm --prefix frontend run test:unit

# Component tests
npm --prefix frontend run test:component

# Lint
npm --prefix frontend run lint

# Build check
npm --prefix frontend run build

# Component coverage report
npm --prefix frontend run test:component:coverage
```

## Domain-to-Test Map

### Backend Route Tests (`backend/src/routes/__tests__/`)

| Domain            | Test Files                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Route Module                       |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| Admin             | `admin.test.ts`, `adminRuntime.test.ts`, `adminSecretsStatusRuntime.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                     | `admin.ts`                         |
| Analysis          | `analysisRuntime.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `analysis.ts`                      |
| API Keys          | `apiKeysRuntime.test.ts`, `apiKeysInteractiveAuthRuntime.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                | `apiKeys.ts`                       |
| Artists           | `artistsRuntime.test.ts`, `artistsPreviewYtMusic.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                        | `artists.ts`                       |
| Audiobooks        | `audiobooksRuntime.test.ts`, `audiobooksAdvancedRuntime.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                 | `audiobooks.ts`                    |
| Auth              | `authRuntime.test.ts`, `authOidcRuntime.test.ts`, `authAdminSsoRuntime.test.ts`, `authInteractiveAuthRuntime.test.ts`, `authModuleBoundariesRuntime.test.ts`, `totpBehavior.test.ts`                                                                                                                                                                                                                                                                                              | `auth.ts` / `auth/*.ts`            |
| Browse            | `browseRuntime.test.ts`, `browseTidal.test.ts`, `browseUrlParse.test.ts`, `browseYtMusicRoutes.integration.test.ts`, `browseBranchCoverage.test.ts`                                                                                                                                                                                                                                                                                                                              | `browse.ts`                        |
| Device Link       | `deviceLinkRuntime.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `deviceLink.ts`                    |
| Discover          | `discoverRuntime.test.ts`, `discoverRecommendationCompat.test.ts`, `discoverCleanupLidarrLeak.test.ts`                                                                                                                                                                                                                                                                                                                                          | `discover/`                        |
| Downloads         | `downloadsRuntime.test.ts`, `downloadsInteractiveCompat.test.ts`, `downloadsReleasesCompat.test.ts`                                                                                                                                                                                                                                                                                                                                                                              | `downloads.ts`                     |
| Enrichment        | `enrichmentRuntime.test.ts`, `enrichmentFullOptionsCompat.test.ts`, `enrichmentMetadataCompat.test.ts`, `enrichmentMusicBrainzLookupCompat.test.ts`, `enrichmentErrorLeak.test.ts`, `enrichmentFailuresBoundedQuery.test.ts`, `enrichmentRepairCovers.test.ts`                                                                                                                                                                                                                   | `enrichment.ts`                    |
| Federation        | `federationRoutes.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `federation.ts`                    |
| Federation Admin  | `federationAdminRoutes.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `federationAdmin.ts`               |
| Homepage          | `homepageRuntime.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `homepage.ts`                      |
| Library           | `libraryRuntime.catalog.test.ts`, `libraryRuntime.preferencesMedia.test.ts`, `libraryRuntime.radioErrors.test.ts`, `libraryRuntime.scanPolicyStream.test.ts`, `libraryArtistLookupCompat.test.ts`, `libraryCoverArtCompat.test.ts`, `libraryRadioVibeReliabilityCompat.test.ts`, `libraryRemotePreference.test.ts`, `libraryBranchCoverage.test.ts`, `libraryRouteTable.test.ts`                                                                                                                                                                                                                                     | `library.ts` / `library/*.ts`      |
| Listen Together   | `listenTogetherRuntime.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `listenTogether.ts`                |
| Listening Preferences | `listeningPreferencesRuntime.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                            | `listeningPreferences.ts`          |
| Listening State   | `listeningStateRuntime.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `listeningState.ts`                |
| Lyrics            | `lyricsRuntime.test.ts`, `lyricsService.test.ts`, `lyricsLookup.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                         | `lyrics.ts`                        |
| Metadata          | `metadataAlbumMatch.test.ts`, `metadataTrackAlbum.test.ts`; policy: `services/__tests__/albumMatchPolicy.test.ts` | `metadata.ts` |
| Mixes             | `mixesRuntime.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `mixes.ts`                         |
| Notifications     | `notificationsRuntime.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `notifications.ts`                 |
| Offline           | `offlineRuntime.test.ts`, `offlineDeviceRequest.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `offline.ts`, `offlineDevice.ts`                       |
| Onboarding        | `onboardingRuntime.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `onboarding.ts`                    |
| Personal Station  | `stationRuntime.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `station.ts`                       |
| Playback State    | `playbackStateRuntime.test.ts`; policy: `services/__tests__/playbackContinuationPolicy.test.ts`; real PostgreSQL: `tests-integration/playbackContinuePostgres.integration.test.ts` | `playbackState.ts`                 |
| Playlist Import   | `importRoutes.integration.test.ts`, `playlistImportCore.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                 | `playlistImport.ts`                |
| Playlists         | `playlistsRuntime.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `playlists.ts`                     |
| Plays             | `playsHistoryCompat.test.ts`, `playsCore.test.ts`, `playsIdentified.test.ts`, `playRequest.test.ts`, `playStatistics.test.ts`                                                                                                                                                                                                                                                                                                                                                    | `plays.ts`                         |
| Podcasts          | `podcastsCoreRuntime.test.ts`, `podcastsDiscoveryRuntime.test.ts`, `podcastsStreamingRuntime.test.ts`, `podcastsDiscoverTopCompat.test.ts`, `podcastsBranchCoverage.test.ts`                                                                                                                                                                                                                                                                                           | `podcasts.ts`                      |
| Recommendations   | `recommendationsRuntime.test.ts`; policy: `services/listenerDiscovery/__tests__/suggestionPolicy.test.ts`, `services/listenerTaste/__tests__/tasteProfilePolicy.test.ts`; worker: `workers/processors/__tests__/listenerSuggestionsProcessor.test.ts`; real PostgreSQL: `tests-integration/artistSuggestionsPostgres.integration.test.ts`; Trending Now: `services/listenerDiscovery/__tests__/trendingPolicy.test.ts`, `workers/processors/__tests__/trendingChartProcessor.test.ts`, `tests-integration/trendingSongsPostgres.integration.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `recommendations.ts`               |
| Releases          | `releasesRuntime.test.ts`; policy: `services/listenerDiscovery/__tests__/releasePolicy.test.ts`, `services/listenerDiscovery/__tests__/releaseRadar.test.ts`; worker: `workers/__tests__/releaseLookupWorker.test.ts`; real PostgreSQL: `tests-integration/newReleasesPostgres.integration.test.ts`                                                                                                                                                                              | `releases.ts`                      |
| Requests          | `requestsRuntime.test.ts`; services: `services/__tests__/musicRequest*.test.ts`; worker: `workers/processors/__tests__/requestFulfillmentProcessor.test.ts`; real PostgreSQL: `tests-integration/musicRequestPolicyPostgres.integration.test.ts` | `requests.ts` |
| Scrobbling        | `scrobblingRoutes.test.ts`; services: `services/__tests__/scrobble/*.test.ts`; worker: `workers/processors/__tests__/scrobbleProcessor.test.ts` | `scrobbling.ts` |
| Search            | `searchRuntime.test.ts`, `searchDiscoverCompat.test.ts`, `searchCatalog.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                          | `search.ts`                        |
| Settings          | `settingsDisplayNameCompat.test.ts`, `settingsCore.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                      | `settings.ts`                      |
| Share Links       | `shareLinksCore.test.ts`, `shareLinksRuntime.test.ts`; real PostgreSQL: `tests-integration/shareLinkMaxPlaysPostgres.integration.test.ts`                                                                                                                                                                                                                                                                                                                                        | `shareLinks.ts`                    |
| Social            | `socialCompat.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `social.ts`                        |
| Soulseek          | `soulseekRuntime.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `soulseek.ts`                      |
| Streaming         | `streamingRuntime.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `streaming.ts`                     |
| Subsonic          | `subsonicCoreCompat.test.ts`, `subsonicBrowseCompat.test.ts`, `subsonicCollectionsCompat.test.ts`, `subsonicEntityCompat.test.ts`, `subsonicLegacyCompat.test.ts`, `subsonicMediaCompat.test.ts`, `subsonicMetadataCompat.test.ts`, `subsonicProfileCompat.test.ts`, `subsonicRuntimeFocused.test.ts`, `subsonicStateCompat.test.ts`, `subsonicStreamCoverArtHandlers.test.ts`, `subsonicTierB.test.ts`, `subsonicBranchCoverage.test.ts`, `subsonicCoverArtResizeDedup.test.ts`, `subsonicModuleBoundariesRuntime.test.ts`, `subsonicPodcasts.test.ts`, `subsonicPodcastMedia.test.ts`, `subsonicPodcastState.test.ts`; real PostgreSQL: `tests-integration/subsonicBrowsePostgres.integration.test.ts`, `tests-integration/subsonicPlaylistOwnershipPostgres.integration.test.ts`, `tests-integration/subsonicPodcastPostgres.integration.test.ts` | `subsonic.ts` / `subsonic/*.ts`   |
| System            | `systemCore.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `system.ts`                        |
| System Settings   | `systemSettingsRuntime.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `systemSettings.ts`                |
| TIDAL Streaming   | `tidalStreamingRuntime.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `tidalStreaming.ts`                |
| Track Mappings    | `trackMappingsRuntime.test.ts`, `trackMappingsRoutes.integration.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                        | `trackMappings.ts`                 |
| Vibe              | `vibeSearchCompat.test.ts`, `vibeAlchemyRuntime.test.ts`, `vibeCalibrationRuntime.test.ts`, `vibeErrorShapeCanon.test.ts`, `vibeJourneyRequest.test.ts`, `vibeJourneyRuntime.test.ts`, `vibeMapAnchorsRuntime.test.ts`, `vibeMapRebuildRuntime.test.ts`; real PostgreSQL: `tests-integration/vibeAlchemyPostgres.integration.test.ts`                                                                                                                                                                                                              | `vibe.ts`, `vibeAlchemy.ts`, `vibeAlchemyRequest.ts`, `vibeJourneyRequest.ts` |
| Webhooks          | `webhooksRuntime.test.ts`, `webhooksGrabConcurrency.test.ts`, `lidarrWebhookFailClosed.test.ts`, `lidarrWebhookSetup.test.ts`; real PostgreSQL: `tests-integration/lidarrWebhookSecretPostgres.integration.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                     | `webhooks.ts`                      |
| YouTube           | `youtubeRuntime.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `youtube.ts`                       |
| YouTube Music     | `youtubeMusicRuntime.test.ts`, `youtubeMusicPublicRoutes.integration.test.ts`, `youtubeMusicPublicStream.test.ts`, `youtubeMusicBranchCoverage.test.ts`                                                                                                                                                                                                                                                                                                                          | `youtubeMusic.ts`                  |

### Backend Contract/Cross-Domain Tests (`backend/src/__tests__/`)

Audiobook service behavior is covered by
`src/services/__tests__/audiobookSections.test.ts`,
`src/services/__tests__/audiobookCacheService.test.ts`, and
`src/services/__tests__/audiobookshelfService.test.ts`. The validated section
component contract is covered by
`frontend/tests/component/chapterList.component.test.ts`.

Programmatic playlist service behavior is covered by
`src/services/__tests__/programmaticPlaylistsBehavior.test.ts`,
`src/services/__tests__/programmaticPlaylistsCuratedMixes.test.ts`,
`src/services/__tests__/programmaticPlaylistsDataDriven.test.ts`, and
`src/services/__tests__/programmaticPlaylistsPriorityMixes.test.ts`. The random
pools of the mixes, of radio from several songs and of Subsonic `getRandomSongs`
are covered on real PostgreSQL by
`tests-integration/randomPoolsPostgres.integration.test.ts`.

| Domain                   | Test Files                                                                                                                                                                                                                   |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API Entrypoint           | `apiEntrypointRuntime.test.ts`, `apiEntrypointDbResilienceContract.test.ts`                                                                                                                                                  |
| Embedding Migration      | `embeddingSpaceMigration.test.ts`, `src/services/__tests__/embeddingSpaceLifecycle.test.ts`, `src/services/__tests__/embeddingSpaces.test.ts`, `src/services/__tests__/vibeEmbeddingCoverage.test.ts`, `src/services/__tests__/vibeEmbedMigrationFlow.test.ts` |
| Federation Export Guard  | `src/services/__tests__/federationCatalog.test.ts`                                                                                                                                                                          |
| Provider Audio Jobs      | `src/services/__tests__/vibeEmbedJobs.test.ts`, `src/services/__tests__/vibeProvider.test.ts`, `src/workers/__tests__/vibeEmbedWorker.test.ts`, `src/workers/__tests__/legacyVibeRedisCleanup.test.ts`                         |
| Authorization / Security | `artistsRouteAuthz.test.ts`, `audiobooksCoverAuthz.test.ts`, `configBoundary.guard.test.ts`, `enrichmentRouteAuthz.test.ts`, `listenTogetherEndGroupAuthz.test.ts`, `apiRouteAuthBoundary.test.ts` (every route rejects anonymous requests)                                                          |
| Backup and Restore       | `src/services/backup/__tests__/*.test.ts`, `backupRuntime.test.ts`, `restoreRuntime.test.ts`, `onboardingRuntime.test.ts`, `nativeCoverHealing.test.ts`; real PostgreSQL: `tests-integration/backupRestorePostgres.integration.test.ts`; end to end: `npm --prefix backend run smoke:backup-restore` |
| Config                   | `config.test.ts`                                                                                                                                                                                                             |
| Data Integrity           | `src/workers/__tests__/dataIntegrity.test.ts`, `src/utils/__tests__/prismaRetry.test.ts`                                                                                                                                     |
| Dependencies             | `src/utils/__tests__/dependencyReadinessBehavior.test.ts`                                                                                                                                                                    |
| Discovery                | `src/workers/processors/__tests__/discoverProcessor.test.ts`, `discoverQueueHandlerContract.test.ts`                                                                                                                                       |
| Enrichment               | `src/workers/__tests__/unifiedEnrichmentRuntime.test.ts`, `src/workers/__tests__/moodBucketWorker.test.ts`, `src/services/__tests__/enrichmentState.test.ts`, `src/services/__tests__/enrichmentSnapshot.test.ts`, `src/services/__tests__/enrichmentCommit.test.ts`, `src/utils/__tests__/ioredis.test.ts`, `src/utils/__tests__/ioredisErrors.test.ts`, `artistEnrichmentMbidConflict.test.ts`                                                                                                  |
| Health                   | `apiEntrypointRuntime.test.ts` (health routes and their mount order)                                                                                                                                                                                             |
| Listen Together          | `listenTogether*.test.ts`; services: `src/services/__tests__/listenTogether*.test.ts`; real Redis: `tests-integration/listenTogetherRedisScriptsRedis.integration.test.ts`                                                                                                     |
| Mood                     | `moodBucketWorkerReconciliationContract.test.ts`, `src/services/__tests__/moodBucketService.test.ts`                                                                                                                                                                                              |
| Playlists                | `programmaticPlaylistArtistCap.test.ts`                                                                                                                                                                                      |
| Prisma                   | `prismaBinaryTargetContract.test.ts`, `src/utils/__tests__/prismaRetry.test.ts`, `src/services/__tests__/moodBucketService.test.ts`, `src/workers/__tests__/unifiedEnrichmentRuntime.test.ts`, `src/services/__tests__/notificationService.test.ts`, `src/workers/__tests__/organizeSingles.test.ts`                                                                                                                                           |
| Queue                    | `src/jobs/__tests__/queueCleaner.test.ts`                                                                                                                                                                                    |
| Workers                  | `worker*.test.ts`, `src/workers/__tests__/indexRuntime.test.ts`                                                                                                                                                                                                  |

### Enrichment progress and control

- `npm --prefix backend test -- --runInBand unifiedEnrichmentRuntime.test.ts enrichmentQueue.test.ts` covers queue limits, lost admission replies, read recovery, incomplete progress and shutdown during a batch.
- `npm --prefix backend test -- --runInBand enrichmentState.test.ts enrichmentSnapshot.test.ts enrichmentCommit.test.ts` covers transition decisions, parallel updates and lost acknowledgements.
- Use a [disposable Redis database](TESTING.md#backend-postgresql-integration) with a nonzero database number in `INTEGRATION_REDIS_URL`. Run `npm --prefix backend run test:integration -- --runTestsByPath tests-integration/enrichmentCommitRedis.integration.test.ts` for the stored state and the order of notifications on both channels.

### Mood assignments

- `npm --prefix backend test -- --runInBand moodBucketService.test.ts moodBucketWorker.test.ts` covers retry budgets, shutdown and individual and bulk assignments.
- Use the [disposable PostgreSQL procedure](TESTING.md#backend-postgresql-integration) for `tests-integration/moodBucketWritesPostgres.integration.test.ts`. The tests cover competing writes, missing rows, score cleanup and page boundaries.

### Database logging

- `npm --prefix backend test -- --runInBand db.test.ts queryMonitor.test.ts logger.test.ts processRuntime.test.ts` checks startup logging and the development-only timing opt-in.
- `npm --prefix backend test -- --runInBand prismaErrors.test.ts redactSecrets.test.ts errorStack.test.ts ioredisErrors.test.ts podcastErrors.test.ts` checks that error logs keep the cause and mask values, URLs and credentials.
- Run `tests-integration/runtimeDatabaseLoggingPostgres.integration.test.ts` with [disposable PostgreSQL](TESTING.md#backend-postgresql-integration). It checks the Prisma client and the shared logger with a rejected synthetic query.

### Scheduler claims and shutdown

- `npm --prefix backend test -- --runInBand schedulerClaimRecovery.test.ts indexRuntime.test.ts` covers shared connection recovery, lost replies, shutdown and reconciliation writes. The Redis integration suite checks owner changes during acquisition and shutdown.
- `npm --prefix backend test -- --runInBand schedulerClaimConnection.test.ts unifiedEnrichmentRuntime.test.ts moodBucketWorker.test.ts discoverProcessor.test.ts` covers worker ownership, contention and shutdown order.
- Use a [disposable Redis database](TESTING.md#backend-postgresql-integration) with a nonzero database number in `INTEGRATION_REDIS_URL`. Run `npm --prefix backend run test:integration -- --runTestsByPath tests-integration/schedulerClaimRedis.integration.test.ts` for lease ownership, renewal and release.

### Podcast subscriptions, playback and refresh

- `npm --prefix backend test -- --runInBand rssParser.test.ts` covers redirect checks, limits, validators, response disposal and privacy of parser diagnostics.
- `npm --prefix backend test -- --runInBand podcastsCoreRuntime.test.ts podcastsBranchCoverage.test.ts` covers conditional requests, read retries, failure mapping and cancellation.
- Use the [disposable PostgreSQL procedure](TESTING.md#backend-postgresql-integration) for `tests-integration/podcastFeedRefreshPostgres.integration.test.ts`. It checks episode counts, rollback and competing refreshes.
- `npm --prefix backend test -- --runInBand podcastFeedRefreshProcessor.test.ts` covers the scheduled refresh: failed and hanging feeds, the time budget and shutdown. Run `tests-integration/podcastFeedRefreshJobPostgres.integration.test.ts` against disposable PostgreSQL and Redis for due feeds and two workers at once.
- Run `tests-integration/podcastSubscriptionPostgres.integration.test.ts` in the same isolated environment for failed subscription writes, concurrent listeners, duplicate episode IDs and conflicting feed identifiers.
- `npm --prefix backend test -- --runInBand podcastsStreamingRuntime.test.ts` checks range handling, redirect limits, media headers, private diagnostics and disconnect cleanup.
- `npm --prefix backend test -- --runInBand podcastDownloadRuntime.test.ts` checks the cache queue, size limits, redirects, early stream closure, file errors, idle timeout and download log privacy.
- `npm --prefix backend test -- --runInBand podcastBookmarkPolicy.test.ts` checks when a Subsonic bookmark or scrobble saves, reopens, finishes or clears an episode. Run `tests-integration/subsonicPodcastPostgres.integration.test.ts` in the same isolated environment for shared positions between the web player and Subsonic clients.
- `episodePositionNativeEngine.component.test.ts` and `episodePositionHowlerEngine.component.test.ts` run the player with each engine and check that it continues from another device and never overwrites a later position. `episodeListening`, `queuedEpisodeLookup` and `progressWriter` cover the parts.
- Run `tests-integration/podcastPlaybackPostgres.integration.test.ts` against disposable PostgreSQL for listener scope, unsubscribe and exact byte ranges from a temporary file.
- Run `tests-integration/podcastListenerStatePostgres.integration.test.ts` against disposable PostgreSQL to verify rollback, listener isolation, partial saves and removal during an in-flight save.
- Run `tests-integration/podcastDownloadPostgres.integration.test.ts` against disposable PostgreSQL to check cache hits, partial file removal before retry and unsubscribe during a transfer or metadata save. The test uses temporary files and local streams.

### Listening statistics

- Run `npm --prefix backend test -- --runInBand src/services/listeningStatistics playStatistics.test.ts playTrackKey.test.ts` for periods, time zones, copy grouping, ranking ties and request validation.
- Run `tests-integration/listeningStatisticsPostgres.integration.test.ts` against [disposable PostgreSQL](TESTING.md#backend-postgresql-integration) for listener scope, year and daylight-saving boundaries, deleted tracks, discoveries and totals around a partial clear.
- The [scale smoke tier](TESTING.md#scale-smoke-tier) runs `tests-integration/listeningStatistics.scale.integration.test.ts` over 500,000 plays.
- Run the frontend suites `tests/unit/historyViewModels.test.ts` and `tests/component/myHistory.component.test.ts` for the My History views.

### Track recommendations

- Run `npm --prefix backend test -- --runInBand recommendationsRuntime.test.ts` to check library visibility, cached suggestions, match order, tie handling, fallback tracks and numeric sizes.

### Local recording scans

- Run `npm --prefix backend test -- --runInBand audioStreaming.test.ts audioStreamingService.test.ts podcastsStreamingRuntime.test.ts` to check file lengths, seek positions, suffix reads, empty streams and unsupported sizes.
- With [throwaway PostgreSQL](TESTING.md#backend-postgresql-integration), run `npm --prefix backend run test:integration -- --runTestsByPath tests-integration/recordingBytesPostgres.integration.test.ts tests-integration/largeRecordingPostgres.integration.test.ts tests-integration/backupRestorePostgres.integration.test.ts`. These tests check a lock timeout, rollback, Prisma recovery, populated columns, indexes, a sparse stereo WAV, seeking past 2 GiB, rescans and exact values in a backup. The scanner fixture controls tags and hashing. Use a filesystem with sparse file support.
- Use the same PostgreSQL setup for `localTranscodePostgres.integration.test.ts` and `federationCatalogApplyPostgres.integration.test.ts` to check exact cache totals, eviction order and numeric peer sizes.

- `npm --prefix backend test -- --runInBand musicScannerService.scanIdentity.test.ts musicScannerService.processing.test.ts musicScannerService.scanConcurrency.test.ts` covers insert, rescan, size-only changes, concurrent file changes, backfill, moved tracks, bounded queue admission and optional cover lookup.
- `npm --prefix backend test -- --runInBand discoveryDownloads.test.ts dataIntegrity` covers which albums count as Discover Weekly downloads and which ones the data check returns to the library. With throwaway PostgreSQL, `tests-integration/discoveryAlbumLocationPostgres.integration.test.ts` runs the scanner and the data check on real files and checks that songs, likes and locations stay correct.
- `npm --prefix backend test -- --runInBand coverArtExtractor.test.ts` covers cached and embedded artwork.

### Recording sizes in API responses

- Run `npm --prefix backend test -- --runInBand recordingBytes.test.ts federatedTrackPayload.test.ts libraryRuntime.catalog.test.ts libraryRuntime.preferencesMedia.test.ts enrichmentMetadataCompat.test.ts` to check numeric JSON, peer playback fields, bounded shuffle reads and metadata overrides.
- Run `npm --prefix backend test -- --runInBand mixesRuntime.test.ts offlineRuntime.test.ts shareLinksCore.test.ts shareLinksRuntime.test.ts` to check mix order, offline totals, removed recordings and size validation before play counts change.

### Peer playback

- Run `npm --prefix backend test -- --runInBand audioStreamingService.test.ts federationStreamProxy.test.ts` for cache hits, competing publications, Range misses and streaming limits.
- With [throwaway PostgreSQL](TESTING.md#backend-postgresql-integration), run `npm --prefix backend run test:integration -- --runTestsByPath tests-integration/localTranscodePostgres.integration.test.ts`. Verify that interrupted cleanup, peer rebinds and overlapping requests cannot return a previous recording.

### Federation sync

- `npm --prefix backend test -- --runInBand federationSyncProcessor.test.ts federationSyncPersistence.test.ts federationJobs.test.ts` checks peer identity lookups, page results, local deduplication and queue retries.
- Use the [throwaway PostgreSQL setup](TESTING.md#backend-postgresql-integration) before running `npm --prefix backend run test:integration -- --runTestsByPath tests-integration/federationCatalogApplyPostgres.integration.test.ts`. Check one statement per 500-row group on insert and replay, stored IDs on conflicts, concurrent cache fills, candidate paging, rollback and cursor recovery.

### Discover Weekly and Spotify database access

- `npm --prefix backend test -- --runInBand prismaReadRetry.test.ts prismaRetry.test.ts discoverWeeklyPrismaRetryRuntime.test.ts spotifyImportResilienceContract.test.ts` covers retry bounds, receiver binding, observation and write failures.
- Use the [throwaway PostgreSQL setup](TESTING.md#backend-postgresql-integration) before running `npm --prefix backend run test:integration -- --runTestsByPath tests-integration/prismaReadRetryPostgres.integration.test.ts` for lazy reads, batch order and rollback.

### Python Provider Tests

| Provider | Test Path | Targeted Command |
| --- | --- | --- |
| YouTube Music search | `services/ytmusic-streamer/tests/test_search_parsing.py` | `pytest services/ytmusic-streamer/tests/test_search_parsing.py -q` |
| Shared request and stream logs | `services/ytmusic-streamer/tests/test_request_logging.py` | `pytest services/ytmusic-streamer/tests/test_request_logging.py -q` |
| DCLAP ONNX | `services/vibe-provider-dclap/tests/` | `pytest services/vibe-provider-dclap/tests -q` |

### Saved music

| Behavior | Tests |
| --- | --- |
| File versions, parts, digests and reconciliation | `backend/src/services/__tests__/deviceTrackFile.test.ts` |
| Authorization, local tracks only, no recorded play | `backend/tests-integration/deviceTransferPostgres.integration.test.ts` |
| Transfer, queue, offline access, object URLs, outbox | `frontend/tests/unit/deviceLibrary*.test.ts` |
| Offline page and artwork cache in the service worker | `frontend/tests/unit/serviceWorkerDeviceShell.test.ts` |
| Page, save control and sign-out question | `frontend/tests/component/deviceLibraryPage.component.test.ts` |
| Actions that need the server | `frontend/tests/component/offlinePlayerActions.component.test.ts` |
| Worker update during transfers in any tab | `frontend/tests/unit/deviceLibraryUpdateLock.test.ts`, `frontend/tests/component/serviceWorkerPlayback.component.test.ts` |
| Lock screen artwork from the device | `frontend/tests/component/mediaSessionArtwork.component.test.ts` |
| Sign-in state without a server | `frontend/tests/component/offlineAuth.component.test.ts` |
| Player with saved files and without a server | `frontend/tests/component/audioPlaybackOrchestrator.component.test.ts` |
| IndexedDB, service worker and media in Chromium | `frontend/tests/e2e/required/deviceLibrary.journey.ts` |

### Frontend Tests

| Path                                     | Scope                 | Command                                    |
| ---------------------------------------- | --------------------- | ------------------------------------------ |
| `frontend/tests/unit/*.test.ts`          | Unit/logic tests      | `npm --prefix frontend run test:unit`      |
| `frontend/tests/component/*.test.ts`     | Component regressions | `npm --prefix frontend run test:component` |
| `frontend/tests/e2e/required/*.journey.ts` | Required browser tests in CI | `npm --prefix frontend run test:journeys` |
| `frontend/tests/e2e/*.spec.ts`           | Player layout E2E     | `npm --prefix frontend run test:e2e`       |
| `frontend/tests/e2e/predeploy/*.spec.ts` | Release-readiness     | `npm --prefix frontend run test:predeploy` |

## Update Triggers

Update this matrix when:

- A test file is added, renamed, or removed
- A route module is added, renamed, or removed
- A reliable targeted command changes
