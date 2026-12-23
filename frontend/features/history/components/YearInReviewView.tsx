"use client";

import { CalendarDays, Play } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { ControlSelect } from "@/components/ui/ControlSelect";
import { EmptyState } from "@/components/ui/EmptyState";
import type { ListeningStatistics, StatisticsRecording } from "@/lib/api/plays";
import type { Track } from "@/lib/audio-state-context";
import { reviewYears } from "../historyRoute";
import { useListeningStatistics } from "../hooks/usePlayHistory";
import { playableTracks } from "../playedTracks";
import { countLabel, peakDatum, trendData } from "../statisticsViewModel";
import {
    LoadError,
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

interface RecapProps {
    year: number;
    statistics: ListeningStatistics;
    onPlay: (recording: StatisticsRecording) => void;
    onPlayAll: (tracks: Track[]) => void;
}

function RecapSummary({ year, statistics, onPlayAll }: RecapProps) {
    const { totals, top, trend } = statistics;
    const [artist] = top.artists;
    const busiest = peakDatum(trendData(trend));
    const highlights = playableTracks(top.recordings);
    return (
        <Panel title={`Your ${year}`}>
            <ul className="space-y-2 text-sm text-gray-300">
                <li>
                    You played music on{" "}
                    {countLabel(totals.listeningDays, "day")}.
                </li>
                {artist && (
                    <li>
                        Your most played artist was {artist.name}, with{" "}
                        {countLabel(artist.plays, "play")}.
                    </li>
                )}
                {busiest && (
                    <li>
                        Your busiest {trend.unit} was {busiest.label}, with{" "}
                        {countLabel(busiest.value, "play")}.
                    </li>
                )}
            </ul>
            {highlights.length > 0 && (
                <Button
                    variant="primary"
                    className="mt-4 min-h-10"
                    onClick={() => onPlayAll(highlights)}
                >
                    <Play className="mr-2 h-4 w-4 fill-current" />
                    Play highlights
                </Button>
            )}
        </Panel>
    );
}

function Recap(props: RecapProps) {
    const { year, statistics, onPlay } = props;
    if (statistics.totals.plays === 0) {
        return (
            <EmptyState
                icon={<CalendarDays />}
                title={`No plays in ${year}`}
                description="Your history has no plays in this year. Select another year."
            />
        );
    }
    return (
        <>
            <RecapSummary {...props} />
            <StatisticsTotals totals={statistics.totals} />
            <RankingPanels statistics={statistics} onPlay={onPlay} />
            <DiscoveriesPanel statistics={statistics} onPlay={onPlay} />
            <TrendPanel trend={statistics.trend} />
            <SourcesPanel sources={statistics.sources} />
            <StatisticsNotes dataQuality={statistics.dataQuality} />
        </>
    );
}

interface YearInReviewViewProps extends Pick<
    RecapProps,
    "year" | "onPlay" | "onPlayAll"
> {
    currentYear: number;
    onYearChange: (year: number) => void;
}

/** One calendar year as a plain page of lists. */
export function YearInReviewView(props: YearInReviewViewProps) {
    const { year, currentYear, onYearChange, onPlay, onPlayAll } = props;
    const { data, error, isFetching, refetch } = useListeningStatistics({
        period: "year",
        year,
    });
    const years = reviewYears(data?.history.firstDay, year, currentYear);
    return (
        <div className="space-y-6">
            <ControlSelect
                aria-label="Year"
                className="min-h-10"
                value={year}
                onChange={(event) => onYearChange(Number(event.target.value))}
            >
                {years.map((option) => (
                    <option key={option} value={option}>
                        {option}
                    </option>
                ))}
            </ControlSelect>
            {data ? (
                <Recap
                    year={year}
                    statistics={data}
                    onPlay={onPlay}
                    onPlayAll={onPlayAll}
                />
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
