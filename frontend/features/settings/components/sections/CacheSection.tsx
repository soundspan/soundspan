"use client";

import { useState, useEffect, useRef } from "react";
import { SettingsSection, SettingsRow, SettingsToggle } from "../ui";
import { SystemSettings } from "../../types";
import { api } from "@/lib/api";
import { enrichmentApi } from "@/lib/enrichmentApi";
import { useFeatures } from "@/lib/features-context";
import { createFrontendLogger } from "@/lib/logger";
import {
    useQueryClient,
    useQuery,
    useMutation,
    keepPreviousData,
} from "@tanstack/react-query";
import {
    CheckCircle,
    Loader2,
    User,
    Heart,
    Activity,
    Pause,
    Play,
    StopCircle,
    AlertTriangle,
    Waves,
} from "lucide-react";
import { EnrichmentFailuresModal } from "@/components/EnrichmentFailuresModal";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { queryKeys } from "@/lib/queryKeys";

const logger = createFrontendLogger("Settings.CacheSection");

interface CacheSectionProps {
    settings: SystemSettings;
    onUpdate: (updates: Partial<SystemSettings>) => void;
}

// Progress bar component
function ProgressBar({
    progress,
    color = "bg-brand",
    showPercentage = true,
}: {
    progress: number;
    color?: string;
    showPercentage?: boolean;
}) {
    return (
        <div className="flex items-center gap-2 flex-1">
            <div className="flex-1 h-1.5 bg-white/10 rounded-full overflow-hidden">
                <div
                    className={`h-full ${color} transition-all duration-500 ease-out`}
                    style={{ width: `${Math.min(100, progress)}%` }}
                />
            </div>
            {showPercentage && (
                <span className="text-xs text-white/50 w-10 text-right">
                    {progress}%
                </span>
            )}
        </div>
    );
}

/** Keep unfinished stages from presenting rounded completion as final. */
export function displayProgress(progress: number, isSettled: boolean): number {
    return !isSettled && progress === 100 ? 99 : progress;
}

/** Name the analysis still outstanding so the pill matches reality. */
function backgroundAnalysisLabel(progress: {
    audioAnalysis: { pending: number; processing: number };
    clapEmbeddings: { pending: number; processing: number };
}): string {
    const audioBusy =
        progress.audioAnalysis.pending + progress.audioAnalysis.processing > 0;
    const vibeBusy =
        progress.clapEmbeddings.pending + progress.clapEmbeddings.processing >
        0;
    if (audioBusy && vibeBusy)
        return "Audio analysis & vibe embeddings running";
    if (vibeBusy) return "Vibe embeddings running";
    return "Audio analysis running";
}

// Enrichment stage component
function EnrichmentStage({
    icon: Icon,
    label,
    description,
    completed,
    total,
    progress,
    isBackground = false,
    failed = 0,
    processing = 0,
}: {
    icon: React.ElementType;
    label: string;
    description: string;
    completed: number;
    total: number;
    progress: number;
    isBackground?: boolean;
    failed?: number;
    processing?: number;
}) {
    const unresolved = Math.max(0, total - (completed + failed));
    const hasActivity = processing > 0;
    // Semantic states share the app's status tokens: success when everything
    // resolved cleanly, warning when the stage finished but left failures.
    const isSettled = unresolved === 0 && processing === 0;
    const isComplete = isSettled && failed === 0;
    const settledWithFailures = isSettled && failed > 0;
    const visibleProgress = displayProgress(progress, isSettled);

    return (
        <div className="flex items-start gap-3 py-2">
            <div
                className={`mt-0.5 p-1.5 rounded-lg ${
                    isComplete
                        ? "bg-success/20"
                        : settledWithFailures
                          ? "bg-warning/20"
                          : "bg-white/5"
                }`}
            >
                {isComplete ? (
                    <CheckCircle className="w-4 h-4 text-success" />
                ) : hasActivity ? (
                    <Loader2 className="w-4 h-4 text-brand animate-spin" />
                ) : settledWithFailures ? (
                    <AlertTriangle className="w-4 h-4 text-warning" />
                ) : (
                    <Icon className="w-4 h-4 text-white/40" />
                )}
            </div>
            <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-white">
                        {label}
                    </span>
                    {isBackground && !isComplete && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-white/10 text-white/50">
                            background
                        </span>
                    )}
                </div>
                <p className="text-xs text-white/40 mt-0.5">{description}</p>
                <div className="flex items-center gap-2 mt-2">
                    <ProgressBar
                        progress={visibleProgress}
                        color={
                            isComplete
                                ? "bg-success"
                                : settledWithFailures
                                  ? "bg-warning"
                                  : isBackground
                                    ? "bg-ai"
                                    : "bg-brand"
                        }
                    />
                </div>
                <div className="flex items-center gap-3 mt-1 text-[10px] text-white/30">
                    <span>
                        {completed} / {total}
                    </span>
                    {processing > 0 && (
                        <span className="text-brand">
                            {processing} processing
                        </span>
                    )}
                    {failed > 0 && (
                        <span className="text-error">{failed} failed</span>
                    )}
                </div>
            </div>
        </div>
    );
}

/**
 * Renders the CacheSection component.
 */
export function CacheSection({ settings, onUpdate }: CacheSectionProps) {
    const {
        musicCNN,
        vibeEmbeddings,
        vibe,
        loading: featuresLoading,
    } = useFeatures();
    const [syncing, setSyncing] = useState(false);
    const [clearingCaches, setClearingCaches] = useState(false);
    const [reEnriching, setReEnriching] = useState(false);
    const [cleaningStaleJobs, setCleaningStaleJobs] = useState(false);
    const [resettingArtists, setResettingArtists] = useState(false);
    const [resettingMoodTags, setResettingMoodTags] = useState(false);
    const [resettingAudio, setResettingAudio] = useState(false);
    const [resettingVibe, setResettingVibe] = useState(false);
    const [forceVibeRebuildOnFullEnrich, setForceVibeRebuildOnFullEnrich] =
        useState(false);
    const [
        forceMoodBucketBackfillOnFullEnrich,
        setForceMoodBucketBackfillOnFullEnrich,
    ] = useState(true);
    const [backfillingMoodBuckets, setBackfillingMoodBuckets] = useState(false);
    const [moodBucketBackfillResult, setMoodBucketBackfillResult] = useState<{
        processed: number;
        assigned: number;
    } | null>(null);
    const [retryingFailed, setRetryingFailed] = useState(false);
    const [showReEnrichConfirm, setShowReEnrichConfirm] = useState(false);
    const [retryResult, setRetryResult] = useState<{ reset: number } | null>(
        null,
    );
    const [cleanupResult, setCleanupResult] = useState<{
        totalCleaned: number;
        cleaned: {
            discoveryBatches: { cleaned: number };
            downloadJobs: { cleaned: number };
            spotifyImportJobs: { cleaned: number };
            bullQueues: { cleaned: number };
        };
    } | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [showFailuresModal, setShowFailuresModal] = useState(false);
    const queryClient = useQueryClient();
    const syncStartTimeRef = useRef<number>(0);

    // Check URL hash for auto-opening failures modal
    useEffect(() => {
        if (window.location.hash === "#enrichment-failures") {
            setShowFailuresModal(true);
        }
    }, []);

    // Fetch enrichment progress
    const {
        data: enrichmentProgress,
        refetch: refetchProgress,
        isPending: isProgressPending,
        isError: isProgressError,
    } = useQuery({
        queryKey: queryKeys.enrichmentProgress(),
        queryFn: () => api.getEnrichmentProgress(),
        refetchInterval: 5000,
        staleTime: 2000,
        placeholderData: keepPreviousData,
        retry: 3,
    });
    const failedAnalysisCount = enrichmentProgress?.audioAnalysis?.failed ?? 0;

    // Fetch enrichment state
    const { data: enrichmentState } = useQuery({
        queryKey: queryKeys.enrichmentStatus(),
        queryFn: () => enrichmentApi.getStatus(),
        refetchInterval: 3000,
        staleTime: 1000,
    });

    // Fetch failure counts
    const { data: failureCounts } = useQuery({
        queryKey: queryKeys.enrichmentFailureCounts(),
        queryFn: () => enrichmentApi.getFailureCounts(),
        refetchInterval: 10000,
    });

    // Fetch concurrency config
    const { data: concurrencyConfig, isLoading: isConcurrencyLoading } =
        useQuery({
            queryKey: queryKeys.enrichmentConcurrency(),
            queryFn: () => enrichmentApi.getConcurrency(),
            staleTime: 0,
        });

    // Fetch audio analyzer workers config
    const { data: workersConfig, isLoading: isWorkersLoading } = useQuery({
        queryKey: queryKeys.analysisWorkers(),
        queryFn: () => enrichmentApi.getAnalysisWorkers(),
        staleTime: 0,
    });

    // Update concurrency mutation with optimistic updates
    // Note: We do NOT invalidate on onSettled because the optimistic update
    // already provides the correct UI state. Invalidating causes a race condition
    // where the refetch returns stale data before the server update completes,
    // causing the slider to "bounce" between values.
    const setConcurrencyMutation = useMutation({
        mutationFn: (concurrency: number) =>
            enrichmentApi.setConcurrency(concurrency),
        onMutate: async (newConcurrency) => {
            // Cancel outgoing refetches
            await queryClient.cancelQueries({
                queryKey: queryKeys.enrichmentConcurrency(),
            });

            // Snapshot previous value
            const previousConcurrency = queryClient.getQueryData([
                "enrichment-concurrency",
            ]);

            // Optimistically update to new value
            queryClient.setQueryData(["enrichment-concurrency"], {
                concurrency: newConcurrency,
                artistsPerMin: newConcurrency * 6, // Approximate estimate
            });

            return { previousConcurrency };
        },
        onError: (err, newConcurrency, context) => {
            // Rollback on error
            queryClient.setQueryData(
                ["enrichment-concurrency"],
                context?.previousConcurrency,
            );
        },
        // Removed onSettled invalidation - optimistic update handles UI,
        // and the query will refetch naturally based on staleTime
    });

    // Update audio analyzer workers mutation with optimistic updates
    const setAnalysisWorkersMutation = useMutation({
        mutationFn: (workers: number) =>
            enrichmentApi.setAnalysisWorkers(workers),
        onMutate: async (newWorkers) => {
            await queryClient.cancelQueries({
                queryKey: queryKeys.analysisWorkers(),
            });

            const previousWorkers = queryClient.getQueryData([
                "analysis-workers",
            ]);

            queryClient.setQueryData(["analysis-workers"], {
                workers: newWorkers,
                cpuCores: workersConfig?.cpuCores || 4,
                recommended: workersConfig?.recommended || 2,
                description: `Using ${newWorkers} of ${
                    workersConfig?.cpuCores || 4
                } available CPU cores`,
            });

            return { previousWorkers };
        },
        onError: (err, newWorkers, context) => {
            queryClient.setQueryData(
                ["analysis-workers"],
                context?.previousWorkers,
            );
        },
    });

    // Use query data directly instead of local state
    const enrichmentSpeed = concurrencyConfig?.concurrency ?? 1;

    // Poll enrichment status when syncing to detect completion
    useEffect(() => {
        if (!syncing) return;

        const maxPollDuration = 5 * 60 * 1000; // 5 minutes max
        const pollInterval = 2000; // Check every 2 seconds

        const startTime = syncStartTimeRef.current;

        const checkStatus = async () => {
            try {
                const status = await enrichmentApi.getStatus();
                const elapsed = Date.now() - startTime;

                // Stop polling if idle or max duration exceeded
                if (status?.status === "idle" || elapsed > maxPollDuration) {
                    setSyncing(false);
                    refetchProgress();
                }
            } catch (err) {
                logger.error("Failed to check enrichment status", {
                    error: err,
                });
            }
        };

        const intervalId = setInterval(checkStatus, pollInterval);

        return () => clearInterval(intervalId);
    }, [syncing, refetchProgress]);

    const refreshNotifications = () => {
        queryClient.invalidateQueries({ queryKey: queryKeys.notifications() });
        queryClient.invalidateQueries({
            queryKey: queryKeys.unreadNotificationCount(),
        });
        window.dispatchEvent(new CustomEvent("notifications-changed"));
    };

    const handleSyncAndEnrich = async () => {
        setSyncing(true);
        syncStartTimeRef.current = Date.now();
        setError(null);
        try {
            // Always sync audiobooks if Audiobookshelf is enabled (independent of enrichment setting)
            if (settings.audiobookshelfEnabled) {
                await api.post("/audiobooks/sync", {});
            }
            await api.post("/podcasts/sync-covers", {});
            // Use the new fast incremental sync endpoint
            await api.syncLibraryEnrichment();
            refreshNotifications();
            refetchProgress();
            // Don't set syncing to false here - let the polling effect handle it
        } catch (err) {
            logger.error("Library sync and enrichment start failed", {
                error: err,
            });
            setError("Failed to sync");
            setSyncing(false); // Only stop on error
        }
    };

    const handleFullEnrichment = async () => {
        setReEnriching(true);
        setError(null);
        try {
            await api.triggerFullEnrichment({
                forceVibeRebuild: forceVibeRebuildOnFullEnrich,
                forceMoodBucketBackfill: forceMoodBucketBackfillOnFullEnrich,
            });
            refreshNotifications();
            refetchProgress();
        } catch (err) {
            logger.error("Failed to start full enrichment", { error: err });
            setError("Failed to start full enrichment");
        } finally {
            setReEnriching(false);
        }
    };

    const handleBackfillMoodBuckets = async () => {
        setBackfillingMoodBuckets(true);
        setMoodBucketBackfillResult(null);
        setError(null);
        try {
            const result = await api.backfillMoodBuckets();
            setMoodBucketBackfillResult({
                processed: result.processed,
                assigned: result.assigned,
            });
            refreshNotifications();
            queryClient.invalidateQueries({
                queryKey: queryKeys.mixes(),
            });
        } catch (err) {
            logger.error("Failed to backfill mood buckets", { error: err });
            setError("Failed to backfill mood buckets");
        } finally {
            setBackfillingMoodBuckets(false);
        }
    };

    const handleResetArtists = async () => {
        setResettingArtists(true);
        setError(null);
        try {
            await api.resetArtistsOnly();
            refreshNotifications();
            refetchProgress();
        } catch (err) {
            logger.error("Failed to reset artist enrichment", { error: err });
            setError("Failed to reset artist enrichment");
        } finally {
            setResettingArtists(false);
        }
    };

    const handleResetMoodTags = async () => {
        setResettingMoodTags(true);
        setError(null);
        try {
            await api.resetMoodTagsOnly();
            refreshNotifications();
            refetchProgress();
        } catch (err) {
            logger.error("Failed to reset mood tags", { error: err });
            setError(
                err instanceof Error
                    ? err.message
                    : "Failed to reset mood tags",
            );
        } finally {
            setResettingMoodTags(false);
        }
    };

    const handleResetAudioAnalysis = async () => {
        setResettingAudio(true);
        setError(null);
        try {
            await api.resetAudioAnalysisOnly();
            refreshNotifications();
            refetchProgress();
        } catch (err) {
            logger.error("Failed to reset audio analysis", { error: err });
            setError("Failed to reset audio analysis");
        } finally {
            setResettingAudio(false);
        }
    };

    const handleResetVibeEmbeddings = async () => {
        setResettingVibe(true);
        setError(null);
        try {
            await enrichmentApi.resetVibeEmbeddings();
            refreshNotifications();
            refetchProgress();
        } catch (err) {
            logger.error("Failed to reset vibe embeddings", { error: err });
            setError("Failed to reset vibe embeddings");
        } finally {
            setResettingVibe(false);
        }
    };

    const handleClearCaches = async () => {
        setClearingCaches(true);
        setError(null);
        try {
            await api.clearAllCaches();
            refreshNotifications();
        } catch {
            setError("Failed to clear caches");
        } finally {
            setClearingCaches(false);
        }
    };

    const handleCleanupStaleJobs = async () => {
        setCleaningStaleJobs(true);
        setCleanupResult(null);
        setError(null);
        try {
            const result = await api.cleanupStaleJobs();
            setCleanupResult(result);
            refreshNotifications();
        } catch (err) {
            logger.error("Failed to clean up stale jobs", { error: err });
            setError("Failed to cleanup stale jobs");
        } finally {
            setCleaningStaleJobs(false);
        }
    };

    const handleRetryFailedAnalysis = async () => {
        setRetryingFailed(true);
        setRetryResult(null);
        setError(null);
        try {
            const result = await api.retryFailedAnalysis();
            setRetryResult({ reset: result.reset });
            refetchProgress();
        } catch (err) {
            logger.error("Failed to retry analysis", { error: err });
            setError("Failed to retry analysis");
        } finally {
            setRetryingFailed(false);
        }
    };

    const handlePause = async () => {
        try {
            await enrichmentApi.pause();
            queryClient.invalidateQueries({
                queryKey: queryKeys.enrichmentStatus(),
            });
        } catch (err) {
            logger.error("Failed to pause enrichment", { error: err });
            setError("Failed to pause enrichment");
        }
    };

    const handleResume = async () => {
        try {
            await enrichmentApi.resume();
            queryClient.invalidateQueries({
                queryKey: queryKeys.enrichmentStatus(),
            });
        } catch (err) {
            logger.error("Failed to resume enrichment", { error: err });
            setError("Failed to resume enrichment");
        }
    };

    const handleStop = async () => {
        try {
            await enrichmentApi.stop();
            queryClient.invalidateQueries({
                queryKey: queryKeys.enrichmentStatus(),
            });
            queryClient.invalidateQueries({
                queryKey: queryKeys.enrichmentProgress(),
            });
        } catch (err) {
            logger.error("Failed to stop enrichment", { error: err });
            setError("Failed to stop enrichment");
        }
    };

    const isEnrichmentActive =
        enrichmentState?.status === "running" ||
        enrichmentState?.status === "paused";
    const totalFailures = failureCounts?.total || 0;
    const migrationCoverage = vibe.migration?.coverage;
    const migrationActionable = migrationCoverage
        ? migrationCoverage.embedded + migrationCoverage.pending
        : 0;
    const migrationPercent =
        migrationCoverage && migrationActionable > 0
            ? Math.round(
                  (migrationCoverage.embedded / migrationActionable) * 100,
              )
            : 0;

    return (
        <>
            <SettingsSection id="cache" title="Cache & Automation">
                {/* Enrichment Progress */}
                {isProgressPending ? (
                    <div className="mb-6 p-4 bg-white/5 rounded-lg border border-white/10 flex items-center gap-2">
                        <Loader2 className="w-4 h-4 animate-spin text-white/40" />
                        <span className="text-sm text-white/40">
                            Loading enrichment status...
                        </span>
                    </div>
                ) : isProgressError && !enrichmentProgress ? (
                    <div className="mb-6 p-4 bg-white/5 rounded-lg border border-red-500/20 flex items-center justify-between">
                        <span className="text-sm text-error">
                            Failed to load enrichment status
                        </span>
                        <button
                            onClick={() => refetchProgress()}
                            className="px-3 py-1 text-xs bg-white/10 text-white/70 rounded-full hover:bg-white/15 transition-colors"
                        >
                            Retry
                        </button>
                    </div>
                ) : enrichmentProgress ? (
                    <div className="mb-6 p-4 bg-white/5 rounded-lg border border-white/10">
                        <div className="flex items-center justify-between mb-4">
                            <h3 className="text-sm font-medium text-white">
                                Library Enrichment
                            </h3>
                            {enrichmentProgress.coreComplete &&
                                !enrichmentProgress.isFullyComplete && (
                                    <span className="text-xs text-brand flex items-center gap-1">
                                        <Loader2 className="w-3 h-3 animate-spin" />
                                        {backgroundAnalysisLabel(
                                            enrichmentProgress,
                                        )}
                                    </span>
                                )}
                            {enrichmentProgress.isFullyComplete && (
                                <span className="text-xs text-success flex items-center gap-1">
                                    <CheckCircle className="w-3 h-3" />
                                    Complete
                                </span>
                            )}
                        </div>

                        <div className="space-y-1">
                            {/* Artist Metadata with Re-run button */}
                            <div className="flex items-start gap-2">
                                <div className="flex-1">
                                    <EnrichmentStage
                                        icon={User}
                                        label="Artist Metadata"
                                        description="Bios, images, genres, and similar artists"
                                        completed={
                                            enrichmentProgress.artists.completed
                                        }
                                        total={enrichmentProgress.artists.total}
                                        progress={
                                            enrichmentProgress.artists.progress
                                        }
                                        failed={
                                            enrichmentProgress.artists.failed
                                        }
                                    />
                                </div>
                                <button
                                    onClick={handleResetArtists}
                                    title="Reset artist metadata for the whole library and fetch it again in the background."
                                    disabled={
                                        resettingArtists ||
                                        syncing ||
                                        reEnriching ||
                                        isEnrichmentActive
                                    }
                                    className="mt-1 px-2 py-1 text-[10px] bg-white/5 text-white/60 rounded-full
                                        hover:bg-white/10 hover:text-white/80 disabled:opacity-30 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
                                >
                                    {resettingArtists
                                        ? "Resetting..."
                                        : "Re-run"}
                                </button>
                            </div>

                            {/* Mood Tags with Re-run button */}
                            <div className="flex items-start gap-2">
                                <div className="flex-1">
                                    <EnrichmentStage
                                        icon={Heart}
                                        label="Mood Tags"
                                        description="Vibes and mood data from Last.fm. Needs a key with Pro"
                                        completed={
                                            enrichmentProgress.trackTags
                                                .enriched
                                        }
                                        total={
                                            enrichmentProgress.trackTags.total
                                        }
                                        progress={
                                            enrichmentProgress.trackTags
                                                .progress
                                        }
                                    />
                                </div>
                                <button
                                    onClick={handleResetMoodTags}
                                    title="Clear all mood tags and fetch them again in the background."
                                    disabled={
                                        resettingMoodTags ||
                                        syncing ||
                                        reEnriching ||
                                        isEnrichmentActive
                                    }
                                    className="mt-1 px-2 py-1 text-[10px] bg-white/5 text-white/60 rounded-full
                                        hover:bg-white/10 hover:text-white/80 disabled:opacity-30 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
                                >
                                    {resettingMoodTags
                                        ? "Resetting..."
                                        : "Re-run"}
                                </button>
                            </div>

                            {/* Audio Analysis with Re-run button */}
                            {!featuresLoading && musicCNN ? (
                                <div className="flex items-start gap-2">
                                    <div className="flex-1">
                                        <EnrichmentStage
                                            icon={Activity}
                                            label="Audio Analysis"
                                            description="BPM, key, energy, and danceability from audio files"
                                            completed={
                                                enrichmentProgress.audioAnalysis
                                                    .completed
                                            }
                                            total={
                                                enrichmentProgress.audioAnalysis
                                                    .total
                                            }
                                            progress={
                                                enrichmentProgress.audioAnalysis
                                                    .progress
                                            }
                                            processing={
                                                enrichmentProgress.audioAnalysis
                                                    .processing
                                            }
                                            failed={
                                                enrichmentProgress.audioAnalysis
                                                    .failed
                                            }
                                            isBackground={true}
                                        />
                                    </div>
                                    <button
                                        onClick={handleResetAudioAnalysis}
                                        title="Reset audio analysis for every track and re-run it in the background. Can take a long time on large libraries."
                                        disabled={
                                            resettingAudio ||
                                            syncing ||
                                            reEnriching ||
                                            isEnrichmentActive
                                        }
                                        className="mt-1 px-2 py-1 text-[10px] bg-white/5 text-white/60 rounded-full
                                            hover:bg-white/10 hover:text-white/80 disabled:opacity-30 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
                                    >
                                        {resettingAudio
                                            ? "Resetting..."
                                            : "Re-run"}
                                    </button>
                                </div>
                            ) : !featuresLoading ? (
                                <div className="opacity-50 py-2">
                                    <h4 className="text-sm font-medium text-gray-300">
                                        Audio Analysis
                                    </h4>
                                    <p className="text-sm text-gray-400">
                                        Analyzer not detected right now
                                    </p>
                                    <p className="text-xs text-gray-400 mt-1">
                                        If services just started, wait about 60
                                        seconds and refresh. In lite mode, this
                                        is expected.
                                    </p>
                                </div>
                            ) : null}

                            {/* CLAP Embeddings (Vibe Similarity) with Re-run button */}
                            {!featuresLoading && vibeEmbeddings ? (
                                <div className="flex items-start gap-2">
                                    <div className="flex-1">
                                        {enrichmentProgress.clapEmbeddings && (
                                            <EnrichmentStage
                                                icon={Waves}
                                                label="Vibe Embeddings"
                                                description="CLAP audio embeddings for similarity search"
                                                completed={
                                                    enrichmentProgress
                                                        .clapEmbeddings
                                                        .completed
                                                }
                                                total={
                                                    enrichmentProgress
                                                        .clapEmbeddings.total
                                                }
                                                progress={
                                                    enrichmentProgress
                                                        .clapEmbeddings.progress
                                                }
                                                processing={
                                                    enrichmentProgress
                                                        .clapEmbeddings
                                                        .processing
                                                }
                                                failed={
                                                    enrichmentProgress
                                                        .clapEmbeddings.failed
                                                }
                                                isBackground={true}
                                            />
                                        )}
                                        <p
                                            role="status"
                                            className="mt-1 text-xs text-white/50"
                                        >
                                            Provider{" "}
                                            {!vibe.provider.fresh
                                                ? "status stale"
                                                : vibe.provider.reachable
                                                  ? "reachable"
                                                  : "unreachable"}
                                        </p>
                                        {vibe.migration && (
                                            <div
                                                role="status"
                                                aria-label="Vibe embedding migration"
                                                className="mt-2 rounded-lg border border-white/10 bg-white/5 p-3"
                                            >
                                                <p className="text-xs font-medium text-white/80">
                                                    Embedding migration
                                                </p>
                                                <p className="mt-1 text-[11px] text-white/50">
                                                    Target space family:{" "}
                                                    {vibe.migration.family}
                                                </p>
                                                {migrationCoverage ? (
                                                    <>
                                                        <div className="mt-2">
                                                            <ProgressBar
                                                                progress={
                                                                    migrationPercent
                                                                }
                                                                color="bg-ai"
                                                            />
                                                        </div>
                                                        <p className="mt-1 text-[10px] text-white/40">
                                                            {
                                                                migrationCoverage.embedded
                                                            }{" "}
                                                            embedded ·{" "}
                                                            {
                                                                migrationCoverage.pending
                                                            }{" "}
                                                            pending ·{" "}
                                                            <span
                                                                className={
                                                                    migrationCoverage.failed >
                                                                    0
                                                                        ? "text-error"
                                                                        : undefined
                                                                }
                                                            >
                                                                {
                                                                    migrationCoverage.failed
                                                                }{" "}
                                                                failed
                                                            </span>
                                                        </p>
                                                    </>
                                                ) : (
                                                    <p className="mt-2 text-[11px] text-white/40">
                                                        Awaiting coverage sample
                                                    </p>
                                                )}
                                                <p className="mt-1 text-[10px] text-white/40">
                                                    Cutover threshold:{" "}
                                                    {Math.round(
                                                        vibe.migration
                                                            .cutoverThreshold *
                                                            100,
                                                    )}
                                                    %
                                                </p>
                                            </div>
                                        )}
                                    </div>
                                    <button
                                        onClick={handleResetVibeEmbeddings}
                                        title="Rebuild vibe embeddings for every track in the background. Can take hours on large libraries."
                                        disabled={
                                            resettingVibe ||
                                            syncing ||
                                            reEnriching ||
                                            isEnrichmentActive
                                        }
                                        className="mt-1 px-2 py-1 text-[10px] bg-white/5 text-white/60 rounded-full
                                                hover:bg-white/10 hover:text-white/80 disabled:opacity-30 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
                                    >
                                        {resettingVibe
                                            ? "Resetting..."
                                            : "Re-run"}
                                    </button>
                                </div>
                            ) : !featuresLoading ? (
                                <div className="opacity-50 py-2">
                                    <h4 className="text-sm font-medium text-gray-300">
                                        Vibe Similarity
                                    </h4>
                                    <p className="text-sm text-gray-400">
                                        Analyzer not detected right now
                                    </p>
                                    <p className="text-xs text-gray-400 mt-1">
                                        If services just started, wait about 60
                                        seconds and refresh. In lite mode, this
                                        is expected.
                                    </p>
                                </div>
                            ) : null}
                        </div>

                        {/* Control Buttons */}
                        <div className="mt-4 pt-3 border-t border-white/10 space-y-2">
                            <div className="flex flex-wrap gap-2">
                                {/* Main Actions */}
                                <button
                                    onClick={handleSyncAndEnrich}
                                    disabled={
                                        syncing ||
                                        reEnriching ||
                                        isEnrichmentActive
                                    }
                                    title="Enrich only items that are new or missing data. Safe to run any time; usually finishes quickly."
                                    className="px-3 py-1.5 text-xs bg-white text-black font-medium rounded-full
                                    hover:scale-105 disabled:opacity-50 disabled:cursor-not-allowed transition-transform"
                                >
                                    {syncing ? "Syncing..." : "Sync New"}
                                </button>
                                <button
                                    onClick={() => setShowReEnrichConfirm(true)}
                                    disabled={
                                        syncing ||
                                        reEnriching ||
                                        isEnrichmentActive
                                    }
                                    title="Re-run metadata enrichment for the entire library in the background. Can take hours on large libraries."
                                    className="px-3 py-1.5 text-xs bg-white text-black font-medium rounded-full
                                    hover:scale-105 disabled:opacity-50 disabled:cursor-not-allowed transition-transform"
                                >
                                    {reEnriching
                                        ? "Starting..."
                                        : "Re-enrich All"}
                                </button>

                                {/* Control Actions */}
                                {isEnrichmentActive && (
                                    <>
                                        {enrichmentState?.status ===
                                        "running" ? (
                                            <button
                                                onClick={handlePause}
                                                className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-warning text-black rounded-full
                                                hover:opacity-85 transition-opacity"
                                            >
                                                <Pause className="w-3 h-3" />
                                                Pause
                                            </button>
                                        ) : (
                                            <button
                                                onClick={handleResume}
                                                className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-success text-black rounded-full
                                                hover:opacity-85 transition-opacity"
                                            >
                                                <Play className="w-3 h-3" />
                                                Resume
                                            </button>
                                        )}
                                        <button
                                            onClick={handleStop}
                                            className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-error text-white rounded-full
                                            hover:opacity-85 transition-opacity"
                                        >
                                            <StopCircle className="w-3 h-3" />
                                            Stop
                                        </button>
                                    </>
                                )}

                                {/* Failures Button */}
                                {totalFailures > 0 && (
                                    <button
                                        onClick={() =>
                                            setShowFailuresModal(true)
                                        }
                                        className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-error/20 text-error border border-error/30 rounded-full
                                        hover:bg-error/30 transition-colors ml-auto"
                                    >
                                        <AlertTriangle className="w-3 h-3" />
                                        View Failures ({totalFailures})
                                    </button>
                                )}
                            </div>

                            <div className="flex flex-col items-start gap-2">
                                <label className="inline-flex items-center gap-2 px-3 py-1.5 text-xs text-white/70 bg-white/5 rounded-full border border-white/10">
                                    <input
                                        type="checkbox"
                                        checked={
                                            forceMoodBucketBackfillOnFullEnrich
                                        }
                                        onChange={(e) =>
                                            setForceMoodBucketBackfillOnFullEnrich(
                                                e.target.checked,
                                            )
                                        }
                                        disabled={
                                            syncing ||
                                            reEnriching ||
                                            isEnrichmentActive
                                        }
                                        className="h-3.5 w-3.5 rounded border-white/30 bg-transparent accent-brand disabled:opacity-50 disabled:cursor-not-allowed"
                                    />
                                    Backfill mood buckets after full enrich
                                </label>
                                {!featuresLoading && vibeEmbeddings && (
                                    <label className="inline-flex items-center gap-2 px-3 py-1.5 text-xs text-white/70 bg-white/5 rounded-full border border-white/10">
                                        <input
                                            type="checkbox"
                                            checked={
                                                forceVibeRebuildOnFullEnrich
                                            }
                                            onChange={(e) =>
                                                setForceVibeRebuildOnFullEnrich(
                                                    e.target.checked,
                                                )
                                            }
                                            disabled={
                                                syncing ||
                                                reEnriching ||
                                                isEnrichmentActive
                                            }
                                            className="h-3.5 w-3.5 rounded border-white/30 bg-transparent accent-brand disabled:opacity-50 disabled:cursor-not-allowed"
                                        />
                                        Rebuild CLAP embeddings
                                    </label>
                                )}
                            </div>
                        </div>

                        {/* Status Message */}
                        {enrichmentState &&
                            enrichmentState.status !== "idle" && (
                                <div className="mt-3 p-2 bg-white/5 rounded text-xs">
                                    <div className="flex items-center gap-2">
                                        {enrichmentState.status ===
                                            "running" && (
                                            <Loader2 className="w-3 h-3 animate-spin text-brand" />
                                        )}
                                        {enrichmentState.status ===
                                            "paused" && (
                                            <Pause className="w-3 h-3 text-yellow-400" />
                                        )}
                                        {enrichmentState.status ===
                                            "stopping" && (
                                            <StopCircle className="w-3 h-3 text-error animate-pulse" />
                                        )}
                                        <span className="text-white/70">
                                            {enrichmentState.status ===
                                                "running" &&
                                                `Processing ${enrichmentState.currentPhase}...`}
                                            {enrichmentState.status ===
                                                "paused" && "Enrichment paused"}
                                            {enrichmentState.status ===
                                                "stopping" &&
                                                `Stopping... finishing ${
                                                    enrichmentState.stoppingInfo
                                                        ?.currentItem ||
                                                    "current item"
                                                }`}
                                        </span>
                                    </div>
                                    {enrichmentState.status === "running" &&
                                        enrichmentState.currentPhase ===
                                            "artists" &&
                                        enrichmentState.artists?.current && (
                                            <div className="mt-1 text-white/50 truncate">
                                                Current:{" "}
                                                {
                                                    enrichmentState.artists
                                                        .current
                                                }
                                            </div>
                                        )}
                                    {enrichmentState.status === "running" &&
                                        enrichmentState.currentPhase ===
                                            "tracks" &&
                                        enrichmentState.tracks?.current && (
                                            <div className="mt-1 text-white/50 truncate">
                                                Current:{" "}
                                                {enrichmentState.tracks.current}
                                            </div>
                                        )}
                                </div>
                            )}
                    </div>
                ) : null}

                {/* Cache Sizes */}
                <SettingsRow
                    label="User cache size"
                    description="Maximum storage for offline content"
                >
                    <div className="flex items-center gap-3">
                        <input
                            type="range"
                            min={512}
                            max={20480}
                            step={512}
                            value={settings.maxCacheSizeMb}
                            onChange={(e) =>
                                onUpdate({
                                    maxCacheSizeMb: parseInt(e.target.value),
                                })
                            }
                            className="w-32 h-1 bg-line-muted rounded-lg appearance-none cursor-pointer
                            [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:w-3 [&::-webkit-slider-thumb]:h-3
                            [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-white"
                        />
                        <span className="text-sm text-white w-16 text-right">
                            {(settings.maxCacheSizeMb / 1024).toFixed(1)} GB
                        </span>
                    </div>
                </SettingsRow>

                <SettingsRow
                    label="Transcode cache size"
                    description="Server restart required for changes"
                >
                    <div className="flex items-center gap-3">
                        <input
                            type="range"
                            min={1}
                            max={50}
                            value={settings.transcodeCacheMaxGb}
                            onChange={(e) =>
                                onUpdate({
                                    transcodeCacheMaxGb: parseInt(
                                        e.target.value,
                                    ),
                                })
                            }
                            className="w-32 h-1 bg-line-muted rounded-lg appearance-none cursor-pointer
                            [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:w-3 [&::-webkit-slider-thumb]:h-3
                            [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-white"
                        />
                        <span className="text-sm text-white w-16 text-right">
                            {settings.transcodeCacheMaxGb} GB
                        </span>
                    </div>
                </SettingsRow>

                {/* Automation */}
                <SettingsRow
                    label="Auto sync library"
                    description="Check the music folder every hour for new, changed and removed files"
                    htmlFor="auto-sync"
                >
                    <SettingsToggle
                        id="auto-sync"
                        checked={settings.autoSync}
                        onChange={(checked) => onUpdate({ autoSync: checked })}
                    />
                </SettingsRow>

                <SettingsRow
                    label="Auto enrich metadata"
                    description="Automatically enrich metadata for new content"
                    htmlFor="auto-enrich"
                >
                    <SettingsToggle
                        id="auto-enrich"
                        checked={settings.autoEnrichMetadata}
                        onChange={(checked) =>
                            onUpdate({ autoEnrichMetadata: checked })
                        }
                    />
                </SettingsRow>

                {/* Enrichment Speed Control */}
                {settings.autoEnrichMetadata && (
                    <SettingsRow
                        label="Metadata Fetch Speed"
                        description="Parallel requests for artist details and mood tags. Higher = faster but may trigger rate limits."
                    >
                        <div className="flex items-center gap-3">
                            <input
                                type="range"
                                min={1}
                                max={5}
                                value={enrichmentSpeed}
                                disabled={isConcurrencyLoading}
                                onChange={(e) => {
                                    const newSpeed = parseInt(e.target.value);
                                    setConcurrencyMutation.mutate(newSpeed);
                                }}
                                className="w-32 h-1 bg-line-muted rounded-lg appearance-none cursor-pointer
                                disabled:opacity-50 disabled:cursor-not-allowed
                                [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:w-3 [&::-webkit-slider-thumb]:h-3
                                [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-white"
                            />
                            <div className="flex flex-col items-end gap-0.5">
                                {isConcurrencyLoading ? (
                                    <span className="text-sm text-white/50 w-24 text-right">
                                        Loading...
                                    </span>
                                ) : (
                                    <>
                                        <span className="text-sm text-white w-24 text-right">
                                            {enrichmentSpeed === 1
                                                ? "Conservative"
                                                : enrichmentSpeed === 2
                                                  ? "Moderate"
                                                  : enrichmentSpeed === 3
                                                    ? "Balanced"
                                                    : enrichmentSpeed === 4
                                                      ? "Fast"
                                                      : "Maximum"}
                                        </span>
                                        {concurrencyConfig && (
                                            <span className="text-xs text-white/50 w-24 text-right">
                                                ~
                                                {
                                                    concurrencyConfig.artistsPerMin
                                                }{" "}
                                                artists/min
                                            </span>
                                        )}
                                    </>
                                )}
                            </div>
                        </div>
                    </SettingsRow>
                )}

                {/* Audio Analyzer Workers Control */}
                {settings.autoEnrichMetadata &&
                    !featuresLoading &&
                    musicCNN && (
                        <SettingsRow
                            label="Audio Analysis Workers"
                            description="CPU workers for Essentia ML analysis (BPM, key, mood, energy). Lower values reduce CPU usage on older systems."
                        >
                            <div className="flex items-center gap-3">
                                <input
                                    type="range"
                                    min={1}
                                    max={8}
                                    value={workersConfig?.workers ?? 2}
                                    disabled={isWorkersLoading}
                                    onChange={(e) => {
                                        const newWorkers = parseInt(
                                            e.target.value,
                                        );
                                        setAnalysisWorkersMutation.mutate(
                                            newWorkers,
                                        );
                                    }}
                                    className="w-32 h-1 bg-line-muted rounded-lg appearance-none cursor-pointer
                                disabled:opacity-50 disabled:cursor-not-allowed
                                [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:w-3 [&::-webkit-slider-thumb]:h-3
                                [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-white"
                                />
                                <div className="flex flex-col items-end gap-0.5">
                                    {isWorkersLoading ? (
                                        <span className="text-sm text-white/50 w-24 text-right">
                                            Loading...
                                        </span>
                                    ) : (
                                        <>
                                            <span className="text-sm text-white w-24 text-right">
                                                {workersConfig?.workers ?? 2}{" "}
                                                workers
                                            </span>
                                            {workersConfig && (
                                                <span className="text-xs text-white/50 w-24 text-right">
                                                    {workersConfig.cpuCores}{" "}
                                                    cores available
                                                </span>
                                            )}
                                        </>
                                    )}
                                </div>
                            </div>
                        </SettingsRow>
                    )}

                {/* Cache Actions */}
                <div className="flex flex-col gap-3 pt-4">
                    <button
                        onClick={handleClearCaches}
                        disabled={clearingCaches}
                        className="px-4 py-1.5 text-sm bg-white text-black font-medium rounded-full w-fit
                        hover:scale-105 disabled:opacity-50 disabled:cursor-not-allowed transition-transform"
                    >
                        {clearingCaches ? "Clearing..." : "Clear All Caches"}
                    </button>
                    <button
                        onClick={handleCleanupStaleJobs}
                        disabled={cleaningStaleJobs}
                        className="px-4 py-1.5 text-sm bg-white text-black font-medium rounded-full w-fit
                        hover:scale-105 disabled:opacity-50 disabled:cursor-not-allowed transition-transform"
                    >
                        {cleaningStaleJobs
                            ? "Cleaning..."
                            : "Cleanup Stale Jobs"}
                    </button>
                    {failedAnalysisCount > 0 && (
                        <button
                            onClick={handleRetryFailedAnalysis}
                            disabled={retryingFailed || isEnrichmentActive}
                            className="px-4 py-1.5 text-sm bg-white text-black font-medium rounded-full w-fit
                            hover:scale-105 disabled:opacity-50 disabled:cursor-not-allowed transition-transform"
                        >
                            {retryingFailed
                                ? "Retrying..."
                                : `Retry Failed Analysis (${failedAnalysisCount})`}
                        </button>
                    )}
                    <button
                        onClick={handleBackfillMoodBuckets}
                        disabled={backfillingMoodBuckets || isEnrichmentActive}
                        className="px-4 py-1.5 text-sm bg-white text-black font-medium rounded-full w-fit
                        hover:scale-105 disabled:opacity-50 disabled:cursor-not-allowed transition-transform"
                    >
                        {backfillingMoodBuckets
                            ? "Backfilling..."
                            : "Backfill Mood Buckets"}
                    </button>
                    {retryResult && (
                        <p className="text-sm text-success">
                            Reset {retryResult.reset} failed tracks to pending
                        </p>
                    )}
                    {moodBucketBackfillResult && (
                        <p className="text-sm text-success">
                            Mood bucket backfill complete: processed{" "}
                            {moodBucketBackfillResult.processed}, assigned{" "}
                            {moodBucketBackfillResult.assigned}
                        </p>
                    )}
                    {cleanupResult && cleanupResult.totalCleaned > 0 && (
                        <p className="text-sm text-success">
                            Cleaned:{" "}
                            {cleanupResult.cleaned.discoveryBatches.cleaned}{" "}
                            batches,{" "}
                            {cleanupResult.cleaned.downloadJobs.cleaned}{" "}
                            downloads,{" "}
                            {cleanupResult.cleaned.spotifyImportJobs.cleaned}{" "}
                            imports, {cleanupResult.cleaned.bullQueues.cleaned}{" "}
                            queue jobs
                        </p>
                    )}
                    {cleanupResult && cleanupResult.totalCleaned === 0 && (
                        <p className="text-sm text-white/50">
                            No stale jobs found
                        </p>
                    )}
                    {error && <p className="text-sm text-error">{error}</p>}
                </div>
            </SettingsSection>

            <EnrichmentFailuresModal
                isOpen={showFailuresModal}
                onClose={() => setShowFailuresModal(false)}
            />

            <ConfirmDialog
                isOpen={showReEnrichConfirm}
                onClose={() => setShowReEnrichConfirm(false)}
                onConfirm={() => void handleFullEnrichment()}
                title="Re-enrich the entire library?"
                message="This re-runs metadata enrichment for every artist and track in the background, plus vibe embeddings and mood buckets if their checkboxes are enabled below. On large libraries this can take hours. Playback keeps working while it runs."
                confirmText="Re-enrich All"
                variant="warning"
            />
        </>
    );
}
