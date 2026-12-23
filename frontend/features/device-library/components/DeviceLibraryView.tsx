"use client";

import { useMemo, useSyncExternalStore } from "react";
import { AlertTriangle, MonitorDown, WifiOff } from "lucide-react";
import { PageHeader } from "@/components/layout/PageHeader";
import { EmptyState } from "@/components/ui/EmptyState";
import { GradientSpinner } from "@/components/ui/GradientSpinner";
import { useAuth } from "@/lib/auth-context";
import { useServerUnreachable } from "@/hooks/useServerUnreachable";
import {
    getUnsupportedReason,
    offlineOpening,
} from "@/lib/deviceLibrary/runtime";
import { groupSavedAlbums, UNSUPPORTED_MESSAGES } from "../deviceLibraryModel";
import { useDeviceLibrary } from "../hooks/useDeviceLibrary";
import { DeviceSettingsPanel } from "./DeviceSettingsPanel";
import { SavedAlbumList } from "./SavedAlbumList";
import { TransferList } from "./TransferList";

const neverChanges = () => () => undefined;

function OfflineNotice() {
    return (
        <p
            role="status"
            className="mb-6 flex items-center gap-2 rounded-lg border border-white/10 bg-white/5 p-3 text-sm text-gray-300"
        >
            <WifiOff aria-hidden className="h-4 w-4 shrink-0" />
            The server cannot be reached. You can play the music on this device.
        </p>
    );
}

/** Saved music is of little use when the app itself does not open. */
function OfflineOpeningNotice() {
    const isReady = useSyncExternalStore(
        offlineOpening.subscribe,
        offlineOpening.getReadiness,
        () => null,
    );
    // Without a server nothing can be prepared, and this page did open.
    const isUnreachable = useServerUnreachable();
    if (isReady || isUnreachable) return null;
    if (isReady === null) {
        return (
            <p
                role="status"
                className="mb-6 flex items-center gap-3 rounded-lg border border-white/10 bg-white/5 p-3 text-sm text-gray-300"
            >
                <GradientSpinner size="sm" />
                Getting ready for offline use. Keep this page open until this
                message disappears.
            </p>
        );
    }
    return (
        <p
            role="status"
            className="mb-6 flex items-center gap-2 rounded-lg border border-white/10 bg-white/5 p-3 text-sm text-yellow-500"
        >
            <AlertTriangle aria-hidden className="h-4 w-4 shrink-0" />
            soundspan cannot open without a connection yet. Keep this page open
            until this message disappears. If it stays, reload the page.
        </p>
    );
}

function DeviceLibraryContent({ canReachServer }: { canReachServer: boolean }) {
    const state = useDeviceLibrary();
    const albums = useMemo(() => groupSavedAlbums(state.files), [state.files]);
    if (state.phase === "failed") {
        return (
            <EmptyState
                icon={<MonitorDown className="h-10 w-10" />}
                title="Saved music could not be opened"
                description="The browser refused access to its storage. Close other soundspan tabs and reload the page."
            />
        );
    }
    if (state.phase !== "ready") {
        return (
            <div className="flex justify-center py-16">
                <GradientSpinner size="md" />
            </div>
        );
    }
    return (
        <>
            {albums.length > 0 && <OfflineOpeningNotice />}
            <TransferList state={state} />
            {albums.length > 0 ? (
                <SavedAlbumList
                    albums={albums}
                    canReachServer={canReachServer}
                />
            ) : (
                <EmptyState
                    icon={<MonitorDown className="h-10 w-10" />}
                    title="No music on this device"
                    description="Open an album in your library and choose Save to this device. You can then play it without a connection."
                />
            )}
            <div className="mt-8">
                <DeviceSettingsPanel state={state} />
            </div>
        </>
    );
}

/** Page for the music that this device keeps. It also works offline. */
export function DeviceLibraryView() {
    const { isOfflineLibrary } = useAuth();
    // The server cannot know the browser, so it renders the supported page.
    const reason = useSyncExternalStore(
        neverChanges,
        getUnsupportedReason,
        () => null,
    );
    return (
        <div className="relative px-4 py-6 md:px-8">
            <PageHeader
                title="On this device"
                subtitle="Music from your library that plays without a connection"
                icon={MonitorDown}
            />
            {isOfflineLibrary && <OfflineNotice />}
            {reason ? (
                <EmptyState
                    icon={<MonitorDown className="h-10 w-10" />}
                    title="This browser cannot save music"
                    description={UNSUPPORTED_MESSAGES[reason]}
                />
            ) : (
                <DeviceLibraryContent canReachServer={!isOfflineLibrary} />
            )}
        </div>
    );
}
