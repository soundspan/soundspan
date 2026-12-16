"use client";

import { memo, useId } from "react";
import Link from "next/link";
import { Crown, Users, Wifi, WifiOff, X } from "lucide-react";
import { useListenTogether } from "@/lib/listen-together-context";
import type { GroupSnapshot } from "@/lib/listen-together-socket";
import { usePlayerPopover } from "./hooks/usePlayerPopover";
import { cn } from "@/utils/cn";

interface SyncBadgeProps {
    /** Use compact styling for the mini/overlay player. */
    compact?: boolean;
}

/**
 * Small indicator badge shown in the player when the user is in a
 * Listen Together group.
 *
 * - **compact** (MiniPlayer / OverlayPlayer): plain link to `/listen-together`.
 * - **full** (FullPlayer): hover or activation opens a popup listing group members,
 *   styled like the playback quality stats popup.
 *
 * Renders nothing when not in a group.
 */
const SyncBadge = memo(function SyncBadge({ compact = false }: SyncBadgeProps) {
    const { isInGroup, activeGroup, isConnected } = useListenTogether();
    if (!isInGroup || !activeGroup) return null;

    const memberCount = activeGroup.members.length;
    const label = `Listen Together, ${memberCount} listener${memberCount === 1 ? "" : "s"}`;
    const accentClass = isConnected
        ? "bg-ai/20 text-ai-hover hover:bg-ai/30"
        : "bg-yellow-500/20 text-yellow-400 hover:bg-yellow-500/30";

    // Compact mode: simple link, no popup
    if (compact) {
        return (
            <Link
                href="/listen-together"
                prefetch={false}
                className={cn(
                    "inline-flex items-center gap-1 font-bold rounded transition-colors",
                    accentClass,
                    "text-[9px] px-1 py-0.5 leading-none",
                )}
                title={label}
                aria-label={label}
            >
                <Users className="w-2.5 h-2.5" />
            </Link>
        );
    }

    return (
        <GroupDetails
            key={activeGroup.id}
            group={activeGroup}
            label={label}
            accentClass={accentClass}
        />
    );
});

function GroupDetails({
    group,
    label,
    accentClass,
}: {
    group: GroupSnapshot;
    label: string;
    accentClass: string;
}) {
    const id = useId();
    const { root, trigger, open, enter, leave, toggle, close } =
        usePlayerPopover();
    const sortedMembers = [...group.members].sort((a, b) => {
        // Host first, then alphabetical
        if (a.isHost !== b.isHost) return a.isHost ? -1 : 1;
        return a.username.localeCompare(b.username);
    });

    return (
        <div
            ref={root}
            data-player-popover
            className="relative inline-flex"
            onPointerEnter={enter}
            onPointerLeave={leave}
        >
            <button
                type="button"
                ref={trigger}
                aria-label={label}
                aria-expanded={open}
                aria-controls={open ? id : undefined}
                onClick={toggle}
                className={cn(
                    "inline-flex items-center gap-1 font-bold rounded transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white min-w-6 min-h-6",
                    accentClass,
                    "text-[10px] px-1.5 py-0.5",
                )}
            >
                <Users className="w-3 h-3" />
                {group.members.length}
            </button>

            {open && (
                <div
                    id={id}
                    className="absolute bottom-full left-0 mb-2 w-64 bg-surface-hover border border-white/10 rounded-lg shadow-2xl shadow-black/50 p-3 backdrop-blur-xl z-[10002]"
                >
                    {/* Pointer arrow */}
                    <div className="absolute -bottom-1 left-4 w-2 h-2 bg-surface-hover border-r border-b border-white/10 rotate-45" />

                    {/* Title */}
                    <div className="flex items-center justify-between mb-2">
                        <h3 className="font-bold text-xs text-ai-hover">
                            {group.name || "Listen Together"}
                        </h3>

                        <button
                            type="button"
                            onClick={close}
                            className="text-gray-400 hover:text-white transition-colors p-1.5"
                            aria-label="Close group info"
                        >
                            <X className="w-3.5 h-3.5" />
                        </button>
                    </div>

                    {/* Member list */}
                    <div className="space-y-1.5">
                        {sortedMembers.map((member) => (
                            <div
                                key={member.userId}
                                className="flex items-center justify-between gap-2"
                            >
                                <div className="flex items-center gap-1.5 min-w-0">
                                    {member.isHost && (
                                        <Crown className="w-3 h-3 text-amber-400 shrink-0" />
                                    )}
                                    <span className="text-sm text-white truncate">
                                        {member.username}
                                    </span>
                                </div>
                                {member.isConnected ? (
                                    <Wifi className="w-3 h-3 text-emerald-400 shrink-0" />
                                ) : (
                                    <WifiOff className="w-3 h-3 text-gray-400 shrink-0" />
                                )}
                            </div>
                        ))}
                    </div>

                    {/* Footer link */}
                    <Link
                        href="/listen-together"
                        prefetch={false}
                        className="block mt-3 pt-2 border-t border-white/10 text-[11px] text-gray-400 hover:text-ai-hover transition-colors text-center"
                    >
                        Go to Listen Together
                    </Link>
                </div>
            )}
        </div>
    );
}

export { SyncBadge };
