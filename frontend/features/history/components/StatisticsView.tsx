"use client";

import { useState } from "react";
import { BarChart3 } from "lucide-react";
import { EmptyState } from "@/components/ui/EmptyState";
import { FilterPills } from "@/components/ui/FilterPills";
import type {
    ListeningStatistics,
    RollingStatisticsPeriod,
    StatisticsRecording,
} from "@/lib/api/plays";
import { useListeningStatistics } from "../hooks/usePlayHistory";
import { PERIOD_OPTIONS, shareLabel } from "../statisticsViewModel";
import {
    LoadError,
    RefreshError,
    StatisticsSkeleton,
    statisticsErrorMessage,
} from "./HistoryStates";
import {
    DiscoveriesPanel,
    Panel,
    RankingPanels,
    SourcesPanel,
    StatisticsNotes,
    StatisticsTotals,
    TrendPanel,
} from "./StatisticsSections";

function CoveragePanel({ coverage }: Pick<ListeningStatistics, "coverage">) {
    const { played, total } = coverage;
    if (total === 0) return null;
    return (
        <Panel
            title="Library explored"
            description="Counts your whole history, whatever period is selected."
        >
            <p className="text-sm text-gray-300">
                You have played {played.toLocaleString()} of{" "}
                {total.toLocaleString()} library recordings (
                {shareLabel(played, total)}).
            </p>
            <div
                aria-hidden="true"
                className="mt-3 h-2 overflow-hidden rounded bg-brand/20"
            >
                <div
                    className="h-full rounded-r bg-brand"
                    style={{ width: `${(played / total) * 100}%` }}
                />
            </div>
        </Panel>
    );
}

interface StatisticsBodyProps {
    statistics: ListeningStatistics;
    onPlay: (recording: StatisticsRecording) => void;
}

function StatisticsBody({ statistics, onPlay }: StatisticsBodyProps) {
    if (statistics.totals.plays === 0) {
        return (
            <EmptyState
                icon={<BarChart3 />}
                title="No plays in this period"
                description="Play something, or select a longer period."
            />
        );
    }
    return (
        <>
            <StatisticsTotals totals={statistics.totals} />
            <TrendPanel trend={statistics.trend} />
            <RankingPanels statistics={statistics} onPlay={onPlay} />
            {/* For all time, every recording is a discovery. */}
            {statistics.period.kind !== "all" && (
                <DiscoveriesPanel statistics={statistics} onPlay={onPlay} />
            )}
            <SourcesPanel sources={statistics.sources} />
            <CoveragePanel coverage={statistics.coverage} />
            <StatisticsNotes dataQuality={statistics.dataQuality} />
        </>
    );
}

interface StatisticsViewProps {
    onPlay: (recording: StatisticsRecording) => void;
}

/** Listening statistics for a rolling period. */
export function StatisticsView({ onPlay }: StatisticsViewProps) {
    const [period, setPeriod] = useState<RollingStatisticsPeriod>("30d");
    const { data, error, isFetching, refetch } = useListeningStatistics({
        period,
    });
    return (
        <div className="space-y-6">
            <FilterPills
                aria-label="Statistics period"
                options={PERIOD_OPTIONS}
                value={period}
                onChange={setPeriod}
                className="[&>button]:min-h-10"
            />
            {data && (
                <RefreshError
                    error={error}
                    isRetrying={isFetching}
                    onRetry={() => void refetch()}
                />
            )}
            {data ? (
                <StatisticsBody statistics={data} onPlay={onPlay} />
            ) : error ? (
                <LoadError
                    message={statisticsErrorMessage(error)}
                    isRetrying={isFetching}
                    onRetry={() => void refetch()}
                />
            ) : (
                <StatisticsSkeleton />
            )}
        </div>
    );
}
