"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { History } from "lucide-react";
import { PageHeader } from "@/components/layout/PageHeader";
import { Button } from "@/components/ui/Button";
import { FilterPills } from "@/components/ui/FilterPills";
import type { StatisticsRecording } from "@/lib/api/plays";
import { useAudioControls } from "@/lib/audio-controls-context";
import type { Track } from "@/lib/audio-state-context";
import { useToast } from "@/lib/toast-context";
import {
    historyHref,
    parseHistoryRoute,
    type HistoryRoute,
    type HistoryView,
} from "../historyRoute";
import { playableTracks } from "../playedTracks";
import { RecentPlaysView } from "./RecentPlaysView";
import { StatisticsView } from "./StatisticsView";
import { YearInReviewView } from "./YearInReviewView";

const VIEW_OPTIONS: ReadonlyArray<{ value: HistoryView; label: string }> = [
    { value: "recent", label: "Recent" },
    { value: "statistics", label: "Statistics" },
    { value: "year", label: "Year in review" },
];

/** My History: recent plays, statistics and the year in review. */
export function MyHistoryView() {
    const router = useRouter();
    const { playTracks } = useAudioControls();
    const { toast } = useToast();
    const currentYear = new Date().getFullYear();
    const { view, year } = parseHistoryRoute(useSearchParams(), currentYear);

    const show = (route: HistoryRoute) =>
        router.push(historyHref(route), { scroll: false });
    const play = (tracks: Track[], startIndex = 0) => {
        if (tracks.length === 0) return;
        playTracks(tracks, startIndex);
        toast.success("Playing from history");
    };
    const playRecording = (recording: StatisticsRecording) =>
        play(playableTracks([recording]));

    return (
        <div className="min-h-screen bg-surface">
            <div className="mx-auto max-w-4xl space-y-6 p-4 md:p-8">
                <PageHeader
                    title="My History"
                    subtitle="What you played, visible only to you"
                    icon={History}
                    actions={
                        <Button
                            variant="secondary"
                            onClick={() => router.push("/queue")}
                        >
                            Queue
                        </Button>
                    }
                />
                <FilterPills
                    aria-label="History view"
                    size="segmented"
                    options={VIEW_OPTIONS}
                    value={view}
                    onChange={(next) => show({ view: next, year: null })}
                    className="w-fit [&>button]:min-h-10"
                />
                {view === "recent" && <RecentPlaysView onPlayTracks={play} />}
                {view === "statistics" && (
                    <StatisticsView onPlay={playRecording} />
                )}
                {view === "year" && (
                    <YearInReviewView
                        year={year ?? currentYear}
                        currentYear={currentYear}
                        onYearChange={(next) => show({ view, year: next })}
                        onPlay={playRecording}
                        onPlayAll={play}
                    />
                )}
            </div>
        </div>
    );
}
