"use client";

import type { ReactNode } from "react";
import { SectionHeader } from "@/components/layout/SectionHeader";
import type { ListeningStatistics, StatisticsRecording } from "@/lib/api/plays";
import { countLabel, sourceData, trendData } from "../statisticsViewModel";
import { BreakdownChart, TrendChart } from "./PlaysChart";
import { AlbumList, ArtistList, RecordingList } from "./RankedLists";

interface PanelProps {
    title: string;
    description?: string;
    children: ReactNode;
}

/** One titled block of the page. */
export function Panel({ title, description, children }: PanelProps) {
    return (
        <section className="rounded-lg bg-surface-raised p-4 md:p-6">
            <SectionHeader title={title} description={description} size="sm" />
            {children}
        </section>
    );
}

/** The headline counts of a period. */
export function StatisticsTotals({
    totals,
}: Pick<ListeningStatistics, "totals">) {
    const tiles = [
        ["Plays", totals.plays],
        ["Recordings", totals.recordings],
        ["Artists", totals.artists],
        ["Albums", totals.albums],
        ["Days with music", totals.listeningDays],
    ] as const;
    return (
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-5">
            {tiles.map(([label, value]) => (
                <div key={label} className="rounded-lg bg-surface-raised p-4">
                    <dt className="text-xs text-gray-400">{label}</dt>
                    <dd className="mt-1 text-2xl font-semibold text-white">
                        {value.toLocaleString()}
                    </dd>
                </div>
            ))}
        </dl>
    );
}

/** Plays over the period, per day or per month. */
export function TrendPanel({ trend }: Pick<ListeningStatistics, "trend">) {
    return (
        <Panel title="Listening over time">
            <TrendChart
                title={
                    trend.unit === "day" ? "Plays per day" : "Plays per month"
                }
                unit={trend.unit}
                data={trendData(trend)}
            />
        </Panel>
    );
}

interface PlayableProps {
    statistics: ListeningStatistics;
    onPlay: (recording: StatisticsRecording) => void;
}

/** The most played recordings, artists and albums. */
export function RankingPanels({ statistics, onPlay }: PlayableProps) {
    const { recordings, artists, albums } = statistics.top;
    return (
        <>
            <Panel title="Top recordings">
                <RecordingList
                    label="Top recordings"
                    recordings={recordings}
                    onPlay={onPlay}
                />
            </Panel>
            {artists.length > 0 && (
                <Panel title="Top artists">
                    <ArtistList artists={artists} />
                </Panel>
            )}
            {albums.length > 0 && (
                <Panel title="Top albums">
                    <AlbumList albums={albums} />
                </Panel>
            )}
        </>
    );
}

/** Recordings first heard in the period. */
export function DiscoveriesPanel({ statistics, onPlay }: PlayableProps) {
    const { count, recordings } = statistics.discoveries;
    if (count === 0) return null;
    return (
        <Panel
            title="Discoveries"
            description={`${countLabel(count, "recording")} you first played in this period, going by the history you kept.`}
        >
            <RecordingList
                label="Discoveries"
                recordings={recordings}
                onPlay={onPlay}
            />
        </Panel>
    );
}

/** Plays by source. */
export function SourcesPanel({
    sources,
}: Pick<ListeningStatistics, "sources">) {
    return (
        <Panel title="Where you listened from">
            <BreakdownChart
                title="Plays by source"
                data={sourceData(sources)}
            />
        </Panel>
    );
}

/** What the numbers cannot tell. */
export function StatisticsNotes({
    dataQuality,
}: Pick<ListeningStatistics, "dataQuality">) {
    const { playsWithoutRecording, playsNamedBySnapshot } = dataQuality;
    return (
        <div className="space-y-1 text-xs text-gray-400">
            <p>
                These numbers count plays. Minutes are not reported, because
                soundspan does not store how long you listened.
            </p>
            {playsWithoutRecording > 0 && (
                <p>
                    {countLabel(playsWithoutRecording, "play")} in this period
                    belong to tracks that are no longer stored.{" "}
                    {playsNamedBySnapshot.toLocaleString()} of them still have
                    the title saved with the play.
                </p>
            )}
            <p>Only you can see this page.</p>
        </div>
    );
}
