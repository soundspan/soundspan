"use client";

import type { ReactNode } from "react";
import { Calendar, Clock, Disc, Music2 } from "lucide-react";
import { PageHeader } from "@/components/layout/PageHeader";
import { SectionHeader } from "@/components/layout/SectionHeader";
import { EmptyState } from "@/components/ui/EmptyState";
import { GradientSpinner } from "@/components/ui/GradientSpinner";
import { ReleaseCollection } from "@/features/releases/components/ReleaseCollection";
import { useReleaseRadarQuery } from "@/features/releases/hooks/useReleases";
import type { ReleaseItem, ReleaseRadar } from "@/lib/api/recommendations";

function describeCounts(radar: ReleaseRadar): string {
    const { upcoming, recent, monitoredArtistCount } = radar;
    return [
        ...(monitoredArtistCount > 0
            ? [`${monitoredArtistCount} monitored artists`]
            : []),
        `${upcoming.length} upcoming`,
        `${recent.length} recent releases`,
    ].join(" • ");
}

function RadarBackground() {
    return (
        <div className="absolute inset-0 pointer-events-none">
            <div
                className="absolute inset-0 bg-gradient-to-b from-brand/15 via-blue-900/10 to-transparent"
                style={{ height: "35vh" }}
            />
            <div
                className="absolute inset-0 bg-[radial-gradient(ellipse_at_top_right,var(--tw-gradient-stops))] from-brand/8 via-transparent to-transparent"
                style={{ height: "25vh" }}
            />
        </div>
    );
}

function RadarSection({
    title,
    icon,
    releases,
}: {
    title: string;
    icon: ReactNode;
    releases: ReleaseItem[];
}) {
    if (releases.length === 0) return null;
    return (
        <section>
            <SectionHeader
                title={
                    <span className="flex items-center gap-3">
                        {icon}
                        {title}
                        <span className="text-white/40 text-sm font-normal">
                            ({releases.length})
                        </span>
                    </span>
                }
            />
            <ReleaseCollection
                label={title}
                layout="grid"
                releases={releases}
            />
        </section>
    );
}

function EmptyRadar({ isPending }: { isPending: boolean }) {
    return isPending ? (
        <EmptyState
            icon={<GradientSpinner size="md" />}
            title="Looking for releases"
            description="The first look at your artists takes a moment. This page updates by itself."
        />
    ) : (
        <EmptyState
            icon={<Calendar className="w-16 h-16 text-white/20" />}
            title="No releases found"
            description="New and upcoming releases by the artists you play, like or picked appear here."
        />
    );
}

/** Release Radar: recent and upcoming releases for the listener. */
export default function ReleasesPage() {
    const { data: radar, isError } = useReleaseRadarQuery();
    if (!radar) {
        return (
            <div className="flex items-center justify-center min-h-screen">
                {isError ? (
                    <EmptyState
                        icon={<Music2 className="w-12 h-12 opacity-40" />}
                        title="Failed to load releases"
                        description="Check your connection. This page tries again by itself."
                    />
                ) : (
                    <GradientSpinner size="md" />
                )}
            </div>
        );
    }
    const isEmpty = radar.upcoming.length + radar.recent.length === 0;
    return (
        <div className="relative min-h-screen pb-32">
            <RadarBackground />
            <div className="relative px-4 md:px-8 py-6">
                <PageHeader
                    title="Release Radar"
                    subtitle={describeCounts(radar)}
                    icon={Calendar}
                    className="mb-0"
                />
            </div>
            <div className="relative px-4 md:px-8 space-y-10">
                <RadarSection
                    title="Coming Soon"
                    icon={<Clock className="w-5 h-5 text-amber-400" />}
                    releases={radar.upcoming}
                />
                <RadarSection
                    title="Just Dropped"
                    icon={<Disc className="w-5 h-5 text-emerald-400" />}
                    releases={radar.recent}
                />
                {isEmpty && <EmptyRadar isPending={radar.isPending} />}
            </div>
        </div>
    );
}
