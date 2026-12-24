import type { ReactNode } from "react";

interface TopResultAndSongsProps {
    topResult: ReactNode;
    songs: ReactNode;
    sideBySide: boolean;
}

/**
 * Lay out the top result and the songs. An artist can arrive after the songs.
 * The songs then only move, so an open menu and the focus stay.
 */
export function TopResultAndSongs({
    topResult,
    songs,
    sideBySide,
}: TopResultAndSongsProps) {
    if (!topResult && !songs) return null;
    return (
        <div
            className={
                sideBySide
                    ? "grid grid-cols-1 gap-6 lg:grid-cols-2"
                    : "space-y-12"
            }
        >
            {topResult && <div>{topResult}</div>}
            {songs && <section>{songs}</section>}
        </div>
    );
}
