"use client";

import type { MouseEvent } from "react";
import { WifiOff } from "lucide-react";
import { toast } from "sonner";
import { MediaControlsHandler } from "@/components/player/MediaControlsHandler";
import { PlayerModeWrapper } from "@/components/player/PlayerModeWrapper";
import { UniversalPlayer } from "@/components/player/UniversalPlayer";
import { EmptyState } from "@/components/ui/EmptyState";
import { DEVICE_LIBRARY_PATH } from "@/lib/deviceLibrary/accountKey";
import { DeviceLibraryView } from "./DeviceLibraryView";

/** Opening any other page would reload the app and stop the music. */
function keepOfflinePage(event: MouseEvent<HTMLElement>): void {
    const target = event.target instanceof Element ? event.target : null;
    const link = target?.closest("a[href]");
    if (!link || link.getAttribute("href")?.startsWith("#")) return;
    if (link.getAttribute("href") === DEVICE_LIBRARY_PATH) return;
    event.preventDefault();
    event.stopPropagation();
    toast.info("This page needs a connection to the server");
}

/** The app without a server: saved music and the player. */
export function OfflineLibraryLayout() {
    return (
        <PlayerModeWrapper>
            <div
                className="flex h-screen flex-col overflow-hidden bg-black"
                onClickCapture={keepOfflinePage}
                style={{
                    paddingTop:
                        "max(env(safe-area-inset-top, 0px), var(--titlebar-height))",
                }}
            >
                <MediaControlsHandler />
                <main
                    id="main-content"
                    tabIndex={-1}
                    data-app-scroll-container
                    className="flex-1 overflow-y-auto pb-28 focus:outline-none"
                >
                    <DeviceLibraryView />
                </main>
                <UniversalPlayer />
            </div>
        </PlayerModeWrapper>
    );
}

/** Shown when the server is unreachable and nothing may be opened. */
export function OfflineLockedNotice() {
    return (
        <main className="flex min-h-screen items-center justify-center bg-black">
            <EmptyState
                icon={<WifiOff className="h-10 w-10" />}
                title="soundspan cannot reach its server"
                description="Connect to your server and sign in. Saved music opens offline for 30 days after the last connection."
                action={{
                    label: "Try again",
                    onClick: () => window.location.reload(),
                }}
            />
        </main>
    );
}
