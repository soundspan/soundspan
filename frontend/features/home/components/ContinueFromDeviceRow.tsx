"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, MonitorSmartphone } from "lucide-react";
import { ContinueFromDeviceDialog } from "@/components/player/ContinueFromDevice";
import { api } from "@/lib/api";
import { useAudioState, type Track } from "@/lib/audio-state-context";
import { useListenTogether } from "@/lib/listen-together-context";
import { queryKeys } from "@/lib/queryKeys";

function ContinueRow({ track, onOpen }: { track: Track; onOpen: () => void }) {
    return (
        <button
            type="button"
            onClick={onOpen}
            className="flex min-h-12 w-full items-center gap-3 rounded-md border border-line px-3 py-2 text-left transition-colors hover:bg-white/5 focus-visible:border-brand focus-visible:outline-none"
        >
            <MonitorSmartphone
                className="h-5 w-5 shrink-0 text-gray-400"
                aria-hidden="true"
            />
            <span className="min-w-0 flex-1">
                <span className="block text-sm text-white">
                    Continue from another device
                </span>
                <span className="block truncate text-xs text-gray-400">
                    {track.displayTitle ?? track.title} · {track.artist.name}
                </span>
            </span>
            <ChevronRight
                className="h-4 w-4 shrink-0 text-gray-400"
                aria-hidden="true"
            />
        </button>
    );
}

/** Offer another device's queue on Home while this player is empty. */
export function ContinueFromDeviceRow() {
    const { playbackType, queue } = useAudioState();
    const { isInGroup, isLoading } = useListenTogether();
    const [isOpen, setIsOpen] = useState(false);
    const isEmpty = playbackType === null && queue.length === 0;
    const enabled = isEmpty && !isInGroup && !isLoading;
    const { data } = useQuery({
        queryKey: queryKeys.playbackContinuation(),
        queryFn: ({ signal }) => api.getPlaybackContinuation(signal),
        enabled,
        // The other device can still be playing.
        staleTime: 0,
        refetchOnWindowFocus: true,
        retry: false,
    });
    const snapshot =
        enabled && data?.status === "available" ? data.snapshot : null;
    return (
        <>
            {snapshot && (
                <ContinueRow
                    track={snapshot.items[snapshot.currentIndex].track}
                    onOpen={() => setIsOpen(true)}
                />
            )}
            {isOpen && (
                <ContinueFromDeviceDialog onClose={() => setIsOpen(false)} />
            )}
        </>
    );
}
