import { useCallback, useEffect, useRef, useState } from "react";
import { isReservedPlaybackKey } from "@/lib/playbackKeys";
import {
    OVERLAY_ACTIVE_TAB_STORAGE_KEY,
    readMigratingStorageItem,
    writeMigratingStorageItem,
} from "@/lib/storage-migration";

/** Persistent panel choices in the expanded player. */
export type OverlayTab = "queue" | "lyrics" | "related";

function savedTab(): OverlayTab {
    const saved = readMigratingStorageItem(OVERLAY_ACTIVE_TAB_STORAGE_KEY);
    return saved === "lyrics" || saved === "related" ? saved : "queue";
}

interface Shortcuts {
    present: boolean;
    canSkip: boolean;
    minimize: () => void;
    playPause: () => void;
    previous: () => void;
    next: () => void;
}

function useOverlayShortcuts(
    { present, canSkip, minimize, playPause, previous, next }: Shortcuts,
    select: (tab: OverlayTab) => void,
) {
    useEffect(() => {
        if (!present) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (isReservedPlaybackKey(event)) return;
            const key = event.key.toLowerCase();
            if (key === "escape") minimize();
            else if (key === " ") playPause();
            else if (!canSkip) return;
            else if (key === "arrowleft") previous();
            else if (key === "arrowright") next();
            else if (key === "q") select("queue");
            else if (key === "l") select("lyrics");
            else if (key === "r") select("related");
            else return;
            event.preventDefault();
        };
        // Focused controls handle the event first. Overlay keys then take
        // precedence over the window-level playback shortcuts.
        document.addEventListener("keydown", onKeyDown);
        return () => document.removeEventListener("keydown", onKeyDown);
    }, [present, canSkip, minimize, next, playPause, previous, select]);
}

function useDrawerFocus(open: boolean) {
    const back = useRef<HTMLButtonElement>(null);
    const selected = useRef<HTMLButtonElement>(null);
    const wasOpen = useRef(false);
    useEffect(() => {
        if (open) back.current?.focus();
        else if (wasOpen.current) selected.current?.focus();
        wasOpen.current = open;
    }, [open]);
    return { back, selected };
}

/** Keep the desktop panels visible and restore focus when a mobile panel closes. */
export function useOverlayDrawer(mobile: boolean, shortcuts: Shortcuts) {
    const [activeTab, setActiveTab] = useState(savedTab);
    const [open, setOpen] = useState(shortcuts.canSkip && !mobile);
    const isDrawerOpen = shortcuts.canSkip && (!mobile || open);
    // Keep the drawer state across a resize. An empty queue closes it.
    if (open !== isDrawerOpen) setOpen(isDrawerOpen);
    const { back: backRef, selected: selectedRef } = useDrawerFocus(
        isDrawerOpen && mobile,
    );
    const selectTab = useCallback((tab: OverlayTab) => {
        setActiveTab(tab);
        setOpen(true);
    }, []);
    useOverlayShortcuts(shortcuts, selectTab);
    useEffect(() => {
        writeMigratingStorageItem(OVERLAY_ACTIVE_TAB_STORAGE_KEY, activeTab);
    }, [activeTab]);
    return {
        activeTab,
        isDrawerOpen,
        backRef,
        selectedRef,
        closeDrawer: () => setOpen(false),
        selectTab,
    };
}
