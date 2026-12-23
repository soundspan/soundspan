"use client";

import Link from "next/link";
import { CircleCheck, Loader2, MonitorDown } from "lucide-react";
import type { Track } from "@/lib/audio-state-context";
import { DEVICE_LIBRARY_PATH } from "@/lib/deviceLibrary/accountKey";
import { summarizeSaveProgress } from "../deviceLibraryModel";
import { useDeviceLibrary } from "../hooks/useDeviceLibrary";
import { useSaveToDevice } from "../hooks/useSaveToDevice";

const CONTROL_CLASS =
    "flex h-10 min-w-10 items-center justify-center gap-2 rounded-full px-2.5 text-sm text-white/60 transition-colors hover:bg-white/10 hover:text-white";

/** Saves an album to this device, or shows how much of it is saved. */
export function SaveToDeviceButton({
    tracks,
    albumOrder,
}: {
    tracks: Track[];
    albumOrder: ReadonlyMap<string, number>;
}) {
    const { files, transfers } = useDeviceLibrary();
    const save = useSaveToDevice();
    const progress = summarizeSaveProgress(tracks, files, transfers);
    if (progress.status === "unavailable") return null;
    if (progress.status === "saving" || progress.status === "saved") {
        const isSaved = progress.status === "saved";
        return (
            <Link href={DEVICE_LIBRARY_PATH} className={CONTROL_CLASS}>
                {isSaved ? (
                    <CircleCheck aria-hidden className="h-5 w-5" />
                ) : (
                    <Loader2
                        aria-hidden
                        className="h-5 w-5 motion-safe:animate-spin"
                    />
                )}
                <span>
                    {isSaved
                        ? "On this device"
                        : `Saving ${progress.saved} of ${progress.total}`}
                </span>
            </Link>
        );
    }
    const label =
        progress.status === "partial"
            ? `Save to this device, ${progress.saved} of ${progress.total} saved`
            : "Save to this device";
    return (
        <button
            type="button"
            onClick={() => void save(tracks, { albumOrder })}
            className={CONTROL_CLASS}
            aria-label={label}
            title={label}
        >
            <MonitorDown aria-hidden className="h-5 w-5" />
        </button>
    );
}
