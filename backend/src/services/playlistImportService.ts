/**
 * PlaylistImportService — Multi-provider playlist import.
 *
 * Resolves tracks: local library first → Tidal (if user connected)
 * → YT Music (universal fallback). Creates PlaylistItems with appropriate
 * provider FKs.
 */

import {
    buildPlaylistPreview,
    type PlaylistPreview,
    type ResolvedTrack,
} from "./playlistImportPreview";
import { importJobStore, type ImportPreviewRevision } from "./importJobStore";
import { importErrorSummary } from "./playlistImportErrors";
import { chunkArray } from "../utils/async";
import { prisma } from "../utils/db";
import { TRACK_VISIBLE_WHERE } from "../utils/librarySorting";
import { logger } from "../utils/logger";
import { readYtLibrary } from "./youtubeMusicCredentials";
import { spotifyService } from "./spotify";
import { deezerService } from "./deezer";
import { ytMusicService } from "./youtubeMusic";
import { isTidalShared } from "./tidalSharing";
import { tidalStreamingService } from "./tidalStreaming";
import { trackMappingService } from "./trackMappingService";
import { mapWithConcurrency, validateTrackBatch } from "./trackBatch";
import {
    buildM3UMatchIndex,
    buildTrackMatchIndex,
    matchTrackAgainstIndex,
    matchM3UEntryAgainstLibrary,
    matchTrackAgainstLibrary,
    type LocalTrackCandidate,
} from "../utils/trackMatching";
import { parseM3U } from "./m3uParser";
import { remoteProviderAdapters } from "./remoteProviders/adapters";

const log = logger.child("PlaylistImportService");
const MATCH_BATCH_SIZE = 25;
const MATCH_BATCH_CONCURRENCY = 2;
const UPSERT_CONCURRENCY = 6;
const MAPPING_CREATE_CONCURRENCY = 8;
const TIDAL_IMPORT_QUALITY = "HIGH";

function parseProviderUrlCandidate(rawUrl: string): URL | null {
    try {
        return new URL(rawUrl);
    } catch {
        const hasExplicitScheme = /^[a-z][a-z0-9+.-]*:/i.test(rawUrl);
        if (hasExplicitScheme) {
            return null;
        }
        try {
            return new URL(`https://${rawUrl}`);
        } catch {
            return null;
        }
    }
}

/** Playlist entry used to match local and provider recordings. */
export interface ImportTrackMeta {
    artist: string;
    title: string;
    album?: string;
    duration?: number;
    isrc?: string;
    /** YT Music native playlist track videoId */
    videoId?: string;
    /** Tidal native playlist track ID */
    tidalId?: number;
}

/** Position and provider match produced by the import service. */
export type { ResolvedTrack } from "./playlistImportPreview";

type SourceType = "spotify" | "deezer" | "youtube" | "tidal";
type ProviderMatchInput = {
    artist: string;
    title: string;
    albumTitle?: string;
    duration?: number;
    isrc?: string;
};
type YtMatch = { videoId: string; title: string; duration: number };
type TidalMatch = {
    id: number;
    title: string;
    artist: string;
    duration: number;
    isrc?: string;
};
type IndexedImportTrack = { index: number; track: ImportTrackMeta };

function matchLocalTracks(
    tracks: ImportTrackMeta[],
    localCandidates: LocalTrackCandidate[],
) {
    const resolved: ResolvedTrack[] = tracks.map((track, index) => ({
        index,
        artist: track.artist,
        title: track.title,
        album: track.album,
        source: "unresolved",
        confidence: 0,
    }));
    const unresolved: IndexedImportTrack[] = [];
    const matchIndex = buildTrackMatchIndex(localCandidates);
    const seenLocalTrackIds = new Set<string>();
    let duplicateLocalMatches = 0;

    for (let i = 0; i < tracks.length; i++) {
        const track = tracks[i];
        const localMatch = matchTrackAgainstIndex(track, matchIndex);
        if (localMatch && localMatch.matchConfidence >= 70) {
            if (!seenLocalTrackIds.has(localMatch.trackId)) {
                seenLocalTrackIds.add(localMatch.trackId);
                resolved[i] = {
                    ...resolved[i],
                    trackId: localMatch.trackId,
                    source: "local",
                    confidence: localMatch.matchConfidence,
                };
                continue;
            }
            duplicateLocalMatches += 1;
        }

        unresolved.push({ index: i, track });
    }

    return { resolved, unresolved, duplicateLocalMatches };
}

async function createImportedPlaylist(
    userId: string,
    name: string,
    tracks: ResolvedTrack[],
    revision?: ImportPreviewRevision,
): Promise<string> {
    return prisma.$transaction(async (tx) => {
        const playlist = await tx.playlist.create({ data: { userId, name } });
        const items = tracks.map((track, sort) => ({
            playlistId: playlist.id,
            trackId: track.trackId || null,
            trackTidalId: track.trackTidalId || null,
            trackYtMusicId: track.trackYtMusicId || null,
            sort,
        }));
        if (items.length > 0) {
            await tx.playlistItem.createMany({
                data: items,
                skipDuplicates: true,
            });
        }
        if (revision) {
            await importJobStore.completePlaylist(
                tx,
                revision,
                userId,
                playlist.id,
            );
        }
        return playlist.id;
    });
}

async function createImportedMapping(track: ResolvedTrack): Promise<void> {
    try {
        await trackMappingService.createMapping({
            trackId: track.trackId,
            trackTidalId: track.trackTidalId,
            trackYtMusicId: track.trackYtMusicId,
            confidence: track.confidence / 100,
            source: "import-match",
        });
    } catch {
        log.warn("Track mapping creation failed after import");
    }
}

class PlaylistImportService {
    /**
     * Parse a playlist URL and detect the source type.
     */
    parseSourceUrl(url: string): { source: SourceType; id: string } | null {
        const normalizedUrl = url.trim();
        const parsedUrl = parseProviderUrlCandidate(normalizedUrl);
        const host =
            parsedUrl?.hostname.toLowerCase().replace(/^www\./, "") ?? "";
        const pathSegments = (parsedUrl?.pathname ?? "")
            .split("/")
            .filter(Boolean);

        // Spotify
        const isSpotifyUri = normalizedUrl.toLowerCase().startsWith("spotify:");
        const spotifyParsed =
            isSpotifyUri ||
            host === "spotify.com" ||
            host === "open.spotify.com" ||
            host === "play.spotify.com"
                ? spotifyService.parseUrl(normalizedUrl)
                : null;
        if (spotifyParsed && spotifyParsed.type === "playlist") {
            return { source: "spotify", id: spotifyParsed.id };
        }

        // Deezer
        if (host === "deezer.com") {
            const playlistIdx = pathSegments.findIndex(
                (segment) => segment.toLowerCase() === "playlist",
            );
            const deezerId =
                playlistIdx >= 0 && playlistIdx < pathSegments.length - 1
                    ? pathSegments[playlistIdx + 1]
                    : null;
            if (deezerId && /^\d+$/.test(deezerId)) {
                return { source: "deezer", id: deezerId };
            }
        }

        // YouTube / YouTube Music — use URL parsing for robust query-param extraction
        if (
            (host === "music.youtube.com" ||
                host === "youtube.com" ||
                host === "m.youtube.com") &&
            parsedUrl?.pathname.replace(/\/+$/, "") === "/playlist"
        ) {
            const listId = parsedUrl.searchParams.get("list");
            if (listId && /^[A-Za-z0-9_-]+$/.test(listId)) {
                return { source: "youtube", id: listId };
            }
        }

        // Tidal
        if (host === "tidal.com" || host === "listen.tidal.com") {
            let tidalId: string | null = null;
            if (
                pathSegments.length === 2 &&
                pathSegments[0].toLowerCase() === "playlist"
            ) {
                tidalId = pathSegments[1];
            } else if (
                pathSegments.length === 3 &&
                pathSegments[0].toLowerCase() === "browse" &&
                pathSegments[1].toLowerCase() === "playlist"
            ) {
                tidalId = pathSegments[2];
            }
            if (tidalId && /^[0-9a-f-]+$/i.test(tidalId)) {
                return { source: "tidal", id: tidalId };
            }
        }

        return null;
    }

    /**
     * Fetch track metadata from the source URL. Pass the TIDAL session of the
     * import so that retrieval and matching use the same account.
     */
    async fetchSourceTracks(
        source: SourceType,
        sourceId: string,
        userId?: string,
        tidalListener?: string | null,
    ): Promise<{ name: string; tracks: ImportTrackMeta[] }> {
        if (source === "spotify") {
            const playlist = await spotifyService.getPlaylist(sourceId);
            if (!playlist) throw new Error("Spotify playlist not found");

            return {
                name: playlist.name,
                tracks: playlist.tracks.map((t) => ({
                    artist: t.artist || "Unknown",
                    title: t.title || "Unknown",
                    album: t.album || undefined,
                    duration: t.durationMs
                        ? Math.round(t.durationMs / 1000)
                        : undefined,
                    isrc: t.isrc || undefined,
                })),
            };
        }

        if (source === "deezer") {
            const playlist = await deezerService.getPlaylist(sourceId);
            if (!playlist) throw new Error("Deezer playlist not found");

            return {
                name: playlist.title,
                tracks: playlist.tracks.map((t) => ({
                    artist: t.artist || "Unknown",
                    title: t.title || "Unknown",
                    album: t.album || undefined,
                    duration: t.durationMs
                        ? Math.round(t.durationMs / 1000)
                        : undefined,
                })),
            };
        }

        if (source === "youtube") {
            return fetchYouTubePlaylist(sourceId, userId);
        }

        if (source === "tidal") {
            const listener =
                tidalListener === undefined && userId
                    ? await this.connectTidal(userId)
                    : (tidalListener ?? null);
            return remoteProviderAdapters.tidal.fetchPlaylist({
                sourceId,
                userId: listener ?? userId,
                authenticated: listener !== null,
                quality: TIDAL_IMPORT_QUALITY,
            });
        }

        throw new Error(`Unsupported source: ${source}`);
    }

    /**
     * Resolve a single track against available providers.
     * Priority: local library → Tidal (if authenticated) → YT Music.
     */
    async resolveTrack(
        trackMeta: ImportTrackMeta,
        localCandidates: LocalTrackCandidate[],
        userId: string,
        hasTidalAuth: boolean,
    ): Promise<Omit<ResolvedTrack, "index">> {
        const base = {
            artist: trackMeta.artist,
            title: trackMeta.title,
            album: trackMeta.album,
        };

        // 1. Try local library match
        const localMatch = matchTrackAgainstLibrary(trackMeta, localCandidates);
        if (localMatch && localMatch.matchConfidence >= 70) {
            return {
                ...base,
                trackId: localMatch.trackId,
                source: "local",
                confidence: localMatch.matchConfidence,
            };
        }

        // 2. Try Tidal (if user has OAuth)
        if (hasTidalAuth) {
            try {
                const providerInput = this.toProviderMatchInput(trackMeta);
                const [tidalMatch] =
                    await tidalStreamingService.findMatchesForAlbum(userId, [
                        providerInput,
                    ]);
                if (tidalMatch) {
                    const tidalRow = await trackMappingService.upsertTrackTidal(
                        {
                            tidalId: tidalMatch.id,
                            title: tidalMatch.title,
                            artist: tidalMatch.artist,
                            album: trackMeta.album || "",
                            duration: tidalMatch.duration,
                            isrc: tidalMatch.isrc,
                        },
                    );
                    return {
                        ...base,
                        trackTidalId: tidalRow.id,
                        source: "tidal",
                        confidence: 85,
                    };
                }
            } catch (error) {
                log.warn(
                    "Tidal match failed during import",
                    importErrorSummary(error),
                );
            }
        }

        // 3. Try YT Music (unauthenticated, universal fallback)
        try {
            const providerInput = this.toProviderMatchInput(trackMeta);
            const [ytMatch] = await ytMusicService.findMatchesForAlbum(
                "__public__",
                [providerInput],
            );
            if (ytMatch) {
                const ytRow = await trackMappingService.upsertTrackYtMusic({
                    videoId: ytMatch.videoId,
                    title: ytMatch.title,
                    artist: trackMeta.artist,
                    album: trackMeta.album || "",
                    duration: ytMatch.duration,
                });
                return {
                    ...base,
                    trackYtMusicId: ytRow.id,
                    source: "youtube",
                    confidence: 85,
                };
            }
        } catch (error) {
            log.warn(
                "YT Music match failed during import",
                importErrorSummary(error),
            );
        }

        return { ...base, source: "unresolved", confidence: 0 };
    }

    /**
     * Preview import — resolves all tracks but doesn't create playlist.
     */
    async previewImport(
        userId: string,
        sourceUrl: string,
    ): Promise<PlaylistPreview> {
        const parsed = this.parseSourceUrl(sourceUrl);
        if (!parsed) throw new Error("Unsupported playlist URL");

        const tidalListener = await this.connectTidal(userId);
        const { name, tracks } = await this.fetchSourceTracks(
            parsed.source,
            parsed.id,
            userId,
            tidalListener,
        );

        validateTrackBatch(tracks, MATCH_BATCH_CONCURRENCY);
        // Fetch local library for matching
        const localCandidates = await this.getLocalLibraryCandidates();

        const resolved = await this.resolveTracks(
            tracks,
            localCandidates,
            tidalListener,
        );

        return buildPlaylistPreview(name, resolved);
    }

    /**
     * Preview import for a local M3U or M3U8 playlist file.
     * Resolves only against the local library using deterministic tiered matching.
     */
    async previewM3UImport(
        playlistName: string,
        content: string,
    ): Promise<PlaylistPreview> {
        const entries = parseM3U(content);
        const localCandidates = await this.getLocalLibraryCandidates();
        const matchIndex = buildM3UMatchIndex(localCandidates);

        const resolved = entries.map((entry, index) => {
            const match = matchM3UEntryAgainstLibrary(entry, matchIndex);
            return {
                index,
                artist: entry.artist || "",
                title: entry.title || getFallbackTitleFromPath(entry.filePath),
                ...(match
                    ? {
                          trackId: match.trackId,
                          source: "local" as const,
                          confidence: match.matchConfidence,
                      }
                    : {
                          source: "unresolved" as const,
                          confidence: 0,
                      }),
            };
        });

        return buildPlaylistPreview(playlistName, resolved);
    }

    /**
     * Execute import — creates Playlist + PlaylistItems from preview data.
     * Accepts pre-resolved preview data directly to avoid re-fetching.
     * A queued import commits its job result alongside the playlist and items.
     */
    async importPlaylist(
        userId: string,
        previewData: PlaylistPreview,
        overrideName?: string,
        revision?: ImportPreviewRevision,
    ): Promise<{ playlistId: string; summary: PlaylistPreview["summary"] }> {
        const name = overrideName || previewData.playlistName;
        const { importableTracks, skippedDuplicateLocalTracks } =
            this.buildImportableTracks(previewData.resolved);
        await this.validateResolvedTrackIds(importableTracks);
        const playlistId = await createImportedPlaylist(
            userId,
            name,
            importableTracks,
            revision,
        );
        await mapWithConcurrency(
            importableTracks,
            MAPPING_CREATE_CONCURRENCY,
            createImportedMapping,
        );
        if (skippedDuplicateLocalTracks > 0) {
            log.warn("Skipped duplicate local matches", {
                skippedDuplicateLocalTracks,
            });
        }
        log.info("Imported playlist", { trackCount: importableTracks.length });
        return { playlistId, summary: previewData.summary };
    }

    /**
     * Validates that all track IDs referenced in resolved tracks exist in the database.
     */
    private async validateResolvedTrackIds(
        tracks: ResolvedTrack[],
    ): Promise<void> {
        const trackIds = [
            ...new Set(tracks.filter((t) => t.trackId).map((t) => t.trackId!)),
        ];
        const ytIds = [
            ...new Set(
                tracks
                    .filter((t) => t.trackYtMusicId)
                    .map((t) => t.trackYtMusicId!),
            ),
        ];
        const tidalIds = [
            ...new Set(
                tracks
                    .filter((t) => t.trackTidalId)
                    .map((t) => t.trackTidalId!),
            ),
        ];

        const missing: string[] = [];

        if (trackIds.length > 0) {
            const found = await prisma.track.findMany({
                where: { ...TRACK_VISIBLE_WHERE, id: { in: trackIds } },
                select: { id: true },
            });
            const foundSet = new Set(found.map((r) => r.id));
            for (const id of trackIds) {
                if (!foundSet.has(id)) missing.push(`trackId:${id}`);
            }
        }

        if (ytIds.length > 0) {
            const found = await prisma.trackYtMusic.findMany({
                where: { id: { in: ytIds } },
                select: { id: true },
            });
            const foundSet = new Set(found.map((r) => r.id));
            for (const id of ytIds) {
                if (!foundSet.has(id)) missing.push(`trackYtMusicId:${id}`);
            }
        }

        if (tidalIds.length > 0) {
            const found = await prisma.trackTidal.findMany({
                where: { id: { in: tidalIds } },
                select: { id: true },
            });
            const foundSet = new Set(found.map((r) => r.id));
            for (const id of tidalIds) {
                if (!foundSet.has(id)) missing.push(`trackTidalId:${id}`);
            }
        }

        if (missing.length > 0) {
            throw new Error(
                `Invalid track reference(s): ${missing.join(", ")}`,
            );
        }
    }

    private toProviderMatchInput(
        trackMeta: ImportTrackMeta,
    ): ProviderMatchInput {
        return {
            artist: trackMeta.artist,
            title: trackMeta.title,
            albumTitle: trackMeta.album,
            duration: trackMeta.duration,
            isrc: trackMeta.isrc,
        };
    }

    private buildImportableTracks(resolvedTracks: ResolvedTrack[]): {
        importableTracks: ResolvedTrack[];
        skippedDuplicateLocalTracks: number;
    } {
        validateTrackBatch(resolvedTracks, MAPPING_CREATE_CONCURRENCY);
        const importableTracks: ResolvedTrack[] = [];
        const seenLocalTrackIds = new Set<string>();
        let skippedDuplicateLocalTracks = 0;

        for (const resolved of resolvedTracks) {
            if (resolved.source === "unresolved") continue;
            if (resolved.trackId && seenLocalTrackIds.has(resolved.trackId)) {
                skippedDuplicateLocalTracks += 1;
                continue;
            }
            if (resolved.trackId) {
                seenLocalTrackIds.add(resolved.trackId);
            }
            importableTracks.push(resolved);
        }

        return { importableTracks, skippedDuplicateLocalTracks };
    }

    private async resolveTracks(
        tracks: ImportTrackMeta[],
        localCandidates: LocalTrackCandidate[],
        tidalListener: string | null,
    ): Promise<ResolvedTrack[]> {
        if (!tracks.length) return [];
        const { resolved, unresolved, duplicateLocalMatches } =
            matchLocalTracks(tracks, localCandidates);

        // Resolve tracks that already have native provider IDs (e.g. from YT/Tidal playlist import)
        await this.resolveNativeProviderTracks(unresolved, resolved);

        // Filter down to tracks still unresolved after native resolution
        const stillUnresolved = unresolved.filter(
            (item) => resolved[item.index].source === "unresolved",
        );

        if (tidalListener) {
            await this.resolveWithTidal(
                tidalListener,
                stillUnresolved,
                resolved,
            );
        }

        const youtubeCandidates = stillUnresolved.filter(
            (item) => resolved[item.index].source === "unresolved",
        );
        await this.resolveWithYouTube(youtubeCandidates, resolved);

        if (duplicateLocalMatches > 0) {
            log.info(
                `Detected ${duplicateLocalMatches} duplicate local matches; ` +
                    "re-routed duplicates through provider matching",
            );
        }

        return resolved;
    }

    private async resolveWithYouTube(
        unresolved: IndexedImportTrack[],
        resolved: ResolvedTrack[],
    ): Promise<void> {
        if (unresolved.length === 0) return;

        const matchedTracks = await this.matchYouTubeInBatches(unresolved);
        if (matchedTracks.length === 0) return;

        const ytRows = await mapWithConcurrency(
            matchedTracks,
            UPSERT_CONCURRENCY,
            async ({ track, match, index }) => {
                try {
                    const row = await trackMappingService.upsertTrackYtMusic({
                        videoId: match.videoId,
                        title: match.title,
                        artist: track.artist,
                        album: track.album || "",
                        duration: match.duration,
                    });
                    return { index, trackYtMusicId: row.id };
                } catch (error) {
                    log.warn(
                        "YT Music upsert failed during import",
                        importErrorSummary(error),
                    );
                    return null;
                }
            },
        );

        for (const ytRow of ytRows) {
            if (!ytRow) continue;
            const current = resolved[ytRow.index];
            resolved[ytRow.index] = {
                ...current,
                trackYtMusicId: ytRow.trackYtMusicId,
                source: "youtube",
                confidence: 85,
            };
        }
    }

    private async resolveWithTidal(
        userId: string,
        unresolved: IndexedImportTrack[],
        resolved: ResolvedTrack[],
    ): Promise<void> {
        if (unresolved.length === 0) return;

        const matchedTracks = await this.matchTidalInBatches(
            userId,
            unresolved,
        );
        if (matchedTracks.length === 0) return;

        const tidalRows = await mapWithConcurrency(
            matchedTracks,
            UPSERT_CONCURRENCY,
            async ({ track, match, index }) => {
                try {
                    const row = await trackMappingService.upsertTrackTidal({
                        tidalId: match.id,
                        title: match.title,
                        artist: match.artist,
                        album: track.album || "",
                        duration: match.duration,
                        isrc: match.isrc,
                    });
                    return { index, trackTidalId: row.id };
                } catch (error) {
                    log.warn(
                        "Tidal upsert failed during import",
                        importErrorSummary(error),
                    );
                    return null;
                }
            },
        );

        for (const tidalRow of tidalRows) {
            if (!tidalRow) continue;
            const current = resolved[tidalRow.index];
            resolved[tidalRow.index] = {
                ...current,
                trackTidalId: tidalRow.trackTidalId,
                source: "tidal",
                confidence: 85,
            };
        }
    }

    /**
     * Resolve tracks that carry native provider IDs (videoId or tidalId)
     * directly, without search. These come from YT Music or Tidal playlist imports.
     */
    private async resolveNativeProviderTracks(
        unresolved: IndexedImportTrack[],
        resolved: ResolvedTrack[],
    ): Promise<void> {
        const nativeTracks = unresolved.filter(
            (item) => !!item.track.videoId || !!item.track.tidalId,
        );
        if (nativeTracks.length === 0) return;

        await mapWithConcurrency(
            nativeTracks,
            UPSERT_CONCURRENCY,
            async ({ index, track }) => {
                try {
                    if (track.videoId) {
                        const ytRow =
                            await trackMappingService.upsertTrackYtMusic({
                                videoId: track.videoId,
                                title: track.title,
                                artist: track.artist,
                                album: track.album || "",
                                duration: track.duration || 0,
                            });
                        resolved[index] = {
                            ...resolved[index],
                            trackYtMusicId: ytRow.id,
                            source: "youtube",
                            confidence: 100,
                        };
                    } else if (track.tidalId) {
                        const tidalRow =
                            await trackMappingService.upsertTrackTidal({
                                tidalId: track.tidalId,
                                title: track.title,
                                artist: track.artist,
                                album: track.album || "",
                                duration: track.duration || 0,
                                isrc: track.isrc,
                            });
                        resolved[index] = {
                            ...resolved[index],
                            trackTidalId: tidalRow.id,
                            source: "tidal",
                            confidence: 100,
                        };
                    }
                } catch (error) {
                    log.warn(
                        "Native provider upsert failed during import",
                        importErrorSummary(error),
                    );
                }
            },
        );
    }

    private async matchYouTubeInBatches(
        unresolved: IndexedImportTrack[],
    ): Promise<Array<IndexedImportTrack & { match: YtMatch }>> {
        const batches = chunkArray(unresolved, MATCH_BATCH_SIZE);
        const batchResults = await mapWithConcurrency(
            batches,
            MATCH_BATCH_CONCURRENCY,
            async (batch) => {
                try {
                    const matches = await ytMusicService.findMatchesForAlbum(
                        "__public__",
                        batch.map(({ track }) =>
                            this.toProviderMatchInput(track),
                        ),
                    );

                    return batch.flatMap((item, index) => {
                        const match = matches[index];
                        return match ? [{ ...item, match }] : [];
                    });
                } catch (error) {
                    log.warn(
                        "YT Music batch match failed during import",
                        importErrorSummary(error),
                    );
                    return [];
                }
            },
        );

        return batchResults.flat();
    }

    private async matchTidalInBatches(
        userId: string,
        unresolved: IndexedImportTrack[],
    ): Promise<Array<IndexedImportTrack & { match: TidalMatch }>> {
        const batches = chunkArray(unresolved, MATCH_BATCH_SIZE);
        const batchResults = await mapWithConcurrency(
            batches,
            MATCH_BATCH_CONCURRENCY,
            async (batch) => {
                try {
                    const matches =
                        await tidalStreamingService.findMatchesForAlbum(
                            userId,
                            batch.map(({ track }) =>
                                this.toProviderMatchInput(track),
                            ),
                        );

                    return batch.flatMap((item, index) => {
                        const match = matches[index];
                        return match ? [{ ...item, match }] : [];
                    });
                } catch (error) {
                    log.warn(
                        "Tidal batch match failed during import",
                        importErrorSummary(error),
                    );
                    return [];
                }
            },
        );

        return batchResults.flat();
    }

    private async getLocalLibraryCandidates(): Promise<LocalTrackCandidate[]> {
        const tracks = await prisma.track.findMany({
            where: {
                ...TRACK_VISIBLE_WHERE,
                filePath: { not: null },
                origin: "LOCAL",
            },
            select: {
                id: true,
                title: true,
                duration: true,
                isrc: true,
                filePath: true,
                album: {
                    select: {
                        title: true,
                        artist: { select: { name: true } },
                    },
                },
            },
        });

        return tracks.flatMap((track) =>
            track.filePath === null
                ? []
                : [
                      {
                          id: track.id,
                          title: track.title,
                          duration: track.duration,
                          isrc: track.isrc,
                          albumTitle: track.album.title,
                          artistName: track.album.artist.name,
                          filePath: track.filePath,
                      },
                  ],
        );
    }

    /** Open the session that serves this listener. Return its key, or null without TIDAL. */
    private async connectTidal(userId: string): Promise<string | null> {
        try {
            if (await isTidalShared()) {
                const { openSharedTidalSession } =
                    await import("./tidalCredentials");
                return await openSharedTidalSession();
            }
            const settings = await prisma.userSettings.findUnique({
                where: { userId },
                select: { tidalOAuthJson: true },
            });
            if (!settings?.tidalOAuthJson) {
                return null;
            }

            const restored = await tidalStreamingService.restoreOAuth(
                userId,
                settings.tidalOAuthJson,
            );
            if (!restored) {
                log.warn(
                    "TIDAL credential restore failed, skipping TIDAL matching",
                );
            }
            return restored ? userId : null;
        } catch {
            return null;
        }
    }
}

async function fetchYouTubePlaylist(sourceId: string, userId?: string) {
    const fetchFor = (id: string) =>
        remoteProviderAdapters.youtube.fetchPlaylist({
            sourceId,
            userId: id,
            authenticated: id !== "__public__",
            quality: TIDAL_IMPORT_QUALITY,
        });
    const linked = userId
        ? await readYtLibrary(userId, () => fetchFor(userId))
        : null;
    return linked ?? fetchFor("__public__");
}

function getFallbackTitleFromPath(filePath: string): string {
    const normalizedPath = filePath.replace(/\\/g, "/");
    const filename = normalizedPath.split("/").pop() || filePath;
    return filename.replace(/\.[^.]+$/, "");
}

/** Match playlist entries and persist the selected recordings. */
export const playlistImportService = new PlaylistImportService();
