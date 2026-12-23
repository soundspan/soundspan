"use client";

import { useId } from "react";
import { X } from "lucide-react";
import { useAudioState } from "@/lib/audio-state-context";
import { usePlaybackStatus } from "@/lib/audio-playback-context";
import { usePlayerPopover } from "./hooks/usePlayerPopover";
import {
    useStreamBitrate,
    friendlyCodecName,
    formatSampleRateKHz,
    isLikelyLosslessTidal,
    estimateTidalLossyBitrateKbps,
    type PlaybackQualityBadge as PlaybackQualityBadgeValue,
} from "@/hooks/useStreamBitrate";
import { PlaybackQualityBadge } from "./PlaybackQualityBadge";

type BadgeSize = "mini" | "full";

type Reading = ReturnType<typeof useStreamBitrate>;

interface InfoProps {
    badge: PlaybackQualityBadgeValue;
    reading: Reading;
}

const VARIANT_ACCENT: Record<PlaybackQualityBadgeValue["variant"], string> = {
    tidal: "text-[#00BFFF]",
    youtube: "text-red-400",
    local: "text-emerald-400",
};

const SERVICE_LABELS: Record<PlaybackQualityBadgeValue["variant"], string> = {
    tidal: "TIDAL",
    youtube: "YouTube Music",
    local: "Local Library",
};

/**
 * Resolves the Service row label, preferring the peer library name for
 * federated tracks over the generic "Local Library" label.
 */
export function resolveServiceLabel(
    variant: PlaybackQualityBadgeValue["variant"],
    track: { source?: string; peer?: { name?: string } | null } | null,
): string {
    if (variant === "local" && track?.source === "federated") {
        return track.peer?.name || "Peer Library";
    }
    return SERVICE_LABELS[variant];
}

function StatRow({
    label,
    value,
}: {
    label: string;
    value: string | number | null | undefined | boolean;
}) {
    if (value === null || value === undefined) return null;
    const display =
        typeof value === "boolean" ? (value ? "Yes" : "No") : String(value);
    return (
        <div className="flex items-baseline justify-between gap-3">
            <span className="text-gray-400 text-xs whitespace-nowrap">
                {label}
            </span>
            <span className="text-white text-xs font-medium text-right truncate">
                {display}
            </span>
        </div>
    );
}

function AudioStats({ badge, reading }: InfoProps) {
    const { tidalQuality, localQuality, bitrate, codec } = reading;
    if (badge.variant === "youtube") {
        return <FormatRows codec={codec} bitrate={bitrate} />;
    }
    const tidal = badge.variant === "tidal";
    const quality = tidal ? tidalQuality : localQuality;
    if (!quality) return null;
    const lossless =
        "lossless" in quality
            ? quality.lossless
            : isLikelyLosslessTidal(quality);
    const rate =
        "bitrate" in quality
            ? quality.bitrate
            : lossless
              ? null
              : estimateTidalLossyBitrateKbps(quality.quality);
    return (
        <>
            <FormatRows
                codec={quality.codec}
                bitrate={rate}
                tier={tidal ? tidalQuality?.quality : undefined}
            />
            <StatRow
                label="Bit Depth"
                value={quality.bitDepth ? `${quality.bitDepth}-bit` : null}
            />
            <StatRow
                label="Sample Rate"
                value={formatSampleRateKHz(quality.sampleRate)}
            />
            <StatRow label="Lossless" value={lossless} />
        </>
    );
}

function FormatRows({
    codec,
    bitrate,
    tier,
}: Pick<Reading, "codec" | "bitrate"> & { tier?: string }) {
    return (
        <>
            <StatRow
                label="Codec"
                value={codec ? friendlyCodecName(codec).toUpperCase() : null}
            />
            <StatRow label="Quality" value={tier} />
            <StatRow
                label="Bitrate"
                value={bitrate && bitrate > 0 ? `${bitrate} kbps` : null}
            />
        </>
    );
}

function SourceStats({ badge, reading }: InfoProps) {
    const { currentTrack } = useAudioState();
    const { streamProfile } = usePlaybackStatus();
    const local = badge.variant === "local";
    const isCopy = streamProfile?.sourceType === "device";
    // The name belongs to the file on the server, not to the copy.
    const file =
        local && !isCopy ? currentTrack?.filePath?.split(/[/\\]/).at(-1) : null;
    const direct =
        local && streamProfile?.sourceType === "local" && streamProfile.mode;
    return (
        <div className="space-y-1.5 [@media(max-height:360px)]:space-y-px">
            <StatRow
                label="Service"
                value={resolveServiceLabel(badge.variant, currentTrack)}
            />
            <StatRow label="File" value={file} />
            <AudioStats badge={badge} reading={reading} />
            {direct && <StatRow label="Delivery" value="Direct" />}
            {isCopy && <StatRow label="Delivery" value="On this device" />}
        </div>
    );
}

function StreamDetails({
    badge,
    reading,
    close,
    id,
    size,
}: InfoProps & {
    close: () => void;
    id: string;
    size: BadgeSize;
}) {
    // The transformed mini-player bar contains the fixed panel at every width.
    const placement =
        size === "mini"
            ? "fixed inset-x-0 mx-auto max-h-[calc(100dvh-9rem-env(safe-area-inset-bottom,0px))]"
            : "absolute left-1/2 -translate-x-1/2 max-h-[calc(100dvh-7rem)]";
    return (
        <section
            id={id}
            aria-labelledby={id + "-heading"}
            className={`${placement} bottom-full mb-2 w-64 max-w-[calc(100vw-1rem)] overflow-y-auto cursor-auto bg-surface-hover border border-white/10 rounded-lg shadow-2xl shadow-black/50 p-3 [@media(max-height:360px)]:py-1.5 backdrop-blur-xl z-[10002]`}
        >
            <div className="flex items-center justify-between mb-2 [@media(max-height:360px)]:mb-0.5">
                <h3
                    id={id + "-heading"}
                    className={`font-bold text-xs ${VARIANT_ACCENT[badge.variant]}`}
                >
                    Stream Info
                </h3>
                <button
                    type="button"
                    onClick={close}
                    className="inline-flex size-6 items-center justify-center rounded text-gray-400 hover:text-white transition-colors focus-visible:outline-2 focus-visible:outline-white"
                    aria-label="Close stream info"
                >
                    <X className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
            </div>
            <SourceStats badge={badge} reading={reading} />
        </section>
    );
}

function StreamDisclosure({
    badge,
    reading,
    size,
}: InfoProps & { size: BadgeSize }) {
    const id = useId();
    const { root, trigger, open, enter, leave, toggle, close } =
        usePlayerPopover();
    return (
        <div
            ref={root}
            data-player-popover
            className="relative inline-flex min-w-0 max-w-full"
            onPointerEnter={enter}
            onPointerLeave={leave}
        >
            <button
                type="button"
                ref={trigger}
                onClick={toggle}
                className="inline-flex items-center justify-center min-w-6 min-h-6 max-w-full rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
                aria-expanded={open}
                aria-controls={open ? id : undefined}
                aria-label={`Stream info, ${badge.label}`}
            >
                <PlaybackQualityBadge
                    badge={badge}
                    size={size}
                    showTitle={false}
                    className="min-w-0 shrink"
                />
            </button>
            {open && (
                <StreamDetails
                    id={id}
                    size={size}
                    badge={badge}
                    reading={reading}
                    close={close}
                />
            )}
        </div>
    );
}

/** Share a single quality reading between the visible badge and its stream details. */
export function PlaybackQualityBadgeWithStats({ size }: { size: BadgeSize }) {
    const reading = useStreamBitrate();
    const badge = reading.qualityBadge;
    if (!badge) return null;
    return <StreamDisclosure badge={badge} reading={reading} size={size} />;
}
