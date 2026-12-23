"use client";

import { useState, type ReactNode, type SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import { MonitorSmartphone } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { GradientSpinner } from "@/components/ui/GradientSpinner";
import { Modal } from "@/components/ui/Modal";
import { PeerBadge } from "@/components/ui/PeerBadge";
import { RemoteSourceBadges } from "@/components/ui/RemoteSourceBadges";
import {
    useContinueFromDevice,
    type ContinueView,
} from "@/hooks/useContinueFromDevice";
import { useServerUnreachable } from "@/hooks/useServerUnreachable";
import { useAudioState, type Track } from "@/lib/audio-state-context";
import {
    formatPlayedAgo,
    type ContinuePreview,
    type SkipReason,
} from "@/lib/audio/continuePlan";
import { cn } from "@/utils/cn";
import { formatTime } from "@/utils/formatTime";

const LABEL = "Continue from another device";

const SKIP_LABELS: Record<SkipReason, string> = {
    removed: "no longer in the library",
    peer_offline: "from a peer that is offline",
    provider_unavailable: "from a streaming service that is not connected",
};

const MESSAGES: Record<
    Exclude<ContinueView["kind"], "ready" | "loading">,
    string
> = {
    none: "No recent music queue was found on your other devices. Music you play on another device can continue here for 24 hours.",
    stale: "The last music queue on your other devices is more than 24 hours old, so it is not offered.",
    unsupported:
        "The latest queue on another device mixes music with podcast episodes or is incomplete. Only complete music queues can continue here.",
    error: "Your other devices could not be checked.",
    group: "You are in a Listen Together group. Leave the group before you continue a queue from another device.",
};

const plural = (count: number, noun: string) =>
    `${count} ${noun}${count === 1 ? "" : "s"}`;

function SourceBadge({ track }: { track: Track }) {
    if (track.peer)
        return (
            <PeerBadge peerName={track.peer.name} online={track.peer.online} />
        );
    if (track.source === "tidal" || track.source === "youtube")
        return <RemoteSourceBadges sources={[track.source]} />;
    return null;
}

function SkippedEntries({ skipped }: Pick<ContinuePreview, "skipped">) {
    if (skipped.length === 0) return null;
    return (
        <div>
            <p>These entries will be skipped:</p>
            <ul className="list-disc pl-5">
                {skipped.map(({ reason, count }) => (
                    <li key={reason}>
                        {plural(count, "track")} {SKIP_LABELS[reason]}
                    </li>
                ))}
            </ul>
        </div>
    );
}

function StartNotice({ current, start }: ContinuePreview) {
    if (!start) return <p>Nothing in this queue can play here.</p>;
    if (current.availability === "available") return null;
    return (
        <p>
            This track is {SKIP_LABELS[current.availability]}. You can start
            with “{start.track.title}” from the beginning instead.
        </p>
    );
}

function QueuePreview({ preview }: { preview: ContinuePreview }) {
    const hasLocalQueue = useAudioState().queue.length > 0;
    const [openedAt] = useState(() => Date.now());
    const { current, position, start } = preview;
    const { track } = current;
    return (
        <div className="space-y-3 text-sm text-gray-300">
            <div>
                <p className="flex items-center gap-2 text-base font-medium text-white">
                    <span className="min-w-0 break-words">
                        {track.displayTitle ?? track.title}
                    </span>
                    <SourceBadge track={track} />
                </p>
                <p>{track.artist.name}</p>
                <p className="tabular-nums text-gray-400">
                    {formatTime(position)} of {formatTime(track.duration)}
                </p>
                <p className="text-gray-400">
                    Last played{" "}
                    {formatPlayedAgo(preview.lastPlayedAt, openedAt)}
                </p>
            </div>
            <StartNotice {...preview} />
            <SkippedEntries skipped={preview.skipped} />
            {start && (
                <p>
                    {plural(start.remaining, "track")} will follow.
                    {hasLocalQueue &&
                        " This replaces the queue on this device."}
                </p>
            )}
        </div>
    );
}

function DialogBody({ view }: { view: ContinueView }) {
    if (view.kind === "ready") return <QueuePreview preview={view.preview} />;
    return (
        <div role="status" className="text-sm text-gray-300">
            {view.kind === "loading" ? (
                <span className="flex items-center gap-3">
                    <GradientSpinner size="sm" />
                    Checking your other devices…
                </span>
            ) : (
                MESSAGES[view.kind]
            )}
        </div>
    );
}

interface DialogActionsProps {
    view: ContinueView;
    onClose: () => void;
    onConfirm: () => void;
    onRetry: () => void;
}

function DialogActions({
    view,
    onClose,
    onConfirm,
    onRetry,
}: DialogActionsProps) {
    const start = view.kind === "ready" ? view.preview.start : null;
    return (
        <>
            <Button className="min-h-10" onClick={onClose}>
                Cancel
            </Button>
            {view.kind === "error" && (
                <Button
                    variant="primary"
                    className="min-h-10"
                    onClick={onRetry}
                >
                    Try again
                </Button>
            )}
            {start && (
                <Button
                    variant="primary"
                    className="min-h-10 min-w-0"
                    onClick={onConfirm}
                >
                    <span className="truncate">
                        {start.isSavedTrack
                            ? "Continue here"
                            : `Start with ${start.track.title}`}
                    </span>
                </Button>
            )}
        </>
    );
}

const stopPropagation = (event: SyntheticEvent) => event.stopPropagation();

/** Keep the dialog above the full-screen player and its swipe gestures away from it. */
function DialogLayer({ children }: { children: ReactNode }) {
    return createPortal(
        <div
            onTouchStart={stopPropagation}
            onTouchMove={stopPropagation}
            onTouchEnd={stopPropagation}
        >
            {children}
        </div>,
        document.body,
    );
}

/** Show another device's queue and replace the local one only after confirmation. */
export function ContinueFromDeviceDialog({ onClose }: { onClose: () => void }) {
    const { view, retry, confirm } = useContinueFromDevice(onClose);
    return (
        <DialogLayer>
            <Modal
                isOpen
                onClose={onClose}
                title={LABEL}
                footer={
                    <DialogActions
                        view={view}
                        onClose={onClose}
                        onConfirm={confirm}
                        onRetry={retry}
                    />
                }
            >
                <DialogBody view={view} />
            </Modal>
        </DialogLayer>
    );
}

/** Open the continue dialog from a queue. The compact form shows only its icon. */
export function ContinueFromDeviceButton({ compact }: { compact?: boolean }) {
    const [isOpen, setIsOpen] = useState(false);
    const isUnreachable = useServerUnreachable();
    return (
        <>
            <Button
                variant={compact ? "ghost" : "secondary"}
                disabled={isUnreachable}
                onClick={() => setIsOpen(true)}
                className={cn("min-h-10", compact && "min-w-10 p-0")}
                aria-label={compact ? LABEL : undefined}
                title={compact ? LABEL : undefined}
            >
                <MonitorSmartphone
                    className={cn("h-4 w-4", !compact && "mr-2")}
                    aria-hidden="true"
                />
                {!compact && LABEL}
            </Button>
            {isOpen && (
                <ContinueFromDeviceDialog onClose={() => setIsOpen(false)} />
            )}
        </>
    );
}
