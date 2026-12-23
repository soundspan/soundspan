"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/Button";
import { useAuth } from "@/lib/auth-context";
import { useStation, type StationStatus } from "@/lib/station/station-context";
import { StationTuning } from "./StationTuning";

const STATUS_TEXT: Record<StationStatus, string> = {
    off: "A mix of songs you know and songs you have not played, and it keeps going.",
    starting: "Finding songs…",
    playing: "On. New songs join the queue as you listen.",
    exhausted: "On, but there are no more songs to add.",
    failed: "On, but the last songs could not load. It tries again when the next song starts.",
};

function StationPanel({ children }: { children?: ReactNode }) {
    const { status, start, stop } = useStation();
    const isRunning = status !== "off" && status !== "starting";
    return (
        <section
            aria-labelledby="my-station-title"
            className="space-y-6 rounded-lg border border-white/10 bg-white/5 p-4"
        >
            <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="min-w-0">
                    <h2
                        id="my-station-title"
                        className="text-lg font-semibold text-white"
                    >
                        My station
                    </h2>
                    <p role="status" className="mt-1 text-sm text-white/60">
                        {STATUS_TEXT[status]}
                    </p>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                    {isRunning ? (
                        <Button className="min-h-10" onClick={stop}>
                            Turn off my station
                        </Button>
                    ) : (
                        <Button
                            variant="primary"
                            className="min-h-10"
                            isLoading={status === "starting"}
                            onClick={() => void start()}
                        >
                            Play my station
                        </Button>
                    )}
                    {children ? null : (
                        <Link
                            href="/radio"
                            className="inline-flex min-h-10 items-center px-2 text-sm font-semibold text-gray-400 transition-colors hover:text-white"
                        >
                            Tune my station
                        </Link>
                    )}
                </div>
            </div>
            {children}
        </section>
    );
}

/** Start and stop the personal station. The Radio page also shows its tuning. */
export function StationCard({ showTuning = false }: { showTuning?: boolean }) {
    const { user } = useAuth();
    if (!user) return null;
    return (
        <StationPanel>
            {showTuning && <StationTuning key={user.id} userId={user.id} />}
        </StationPanel>
    );
}
