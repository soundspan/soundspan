"use client";

import { usePathname } from "next/navigation";
import { AudioStateProvider } from "@/lib/audio-state-context";
import { AudioPlaybackProvider } from "@/lib/audio-playback-context";
import { AudioControlsProvider } from "@/lib/audio-controls-context";
import { ListenTogetherProvider } from "@/lib/listen-together-context";
import { StationProvider } from "@/lib/station/station-context";
import { StationGroupGuard } from "@/lib/station/StationGroupGuard";
import { useAuth } from "@/lib/auth-context";
import { AudioRuntimeElement } from "@/components/player/AudioRuntimeElement";
import { AudioErrorBoundary } from "@/components/providers/AudioErrorBoundary";

/**
 * Renders the ConditionalAudioProvider component.
 */
export function ConditionalAudioProvider({
    children,
}: {
    children: React.ReactNode;
}) {
    const pathname = usePathname();
    const { isAuthenticated, isOfflineLibrary, user } = useAuth();

    // Don't load audio provider on public pages or when not authenticated
    const publicPages = ["/login", "/register", "/onboarding", "/setup"];
    const isPublicPage = publicPages.includes(pathname);

    if (isPublicPage || !(isAuthenticated || isOfflineLibrary)) {
        return <>{children}</>;
    }

    // Split contexts: State -> Playback -> Controls -> Station -> ListenTogether
    // This prevents re-renders from currentTime updates affecting all consumers
    // ListenTogether wraps Controls since it needs access to all audio contexts
    // Wrapped in error boundary to prevent audio errors from crashing the app
    return (
        <AudioErrorBoundary>
            <AudioStateProvider userId={user?.id}>
                <AudioPlaybackProvider>
                    <AudioControlsProvider>
                        <StationProvider userId={user?.id}>
                            {/* AudioRuntimeElement bridges engine selection with legacy-safe fallback */}
                            <AudioRuntimeElement />
                            <ListenTogetherProvider>
                                <StationGroupGuard />
                                {children}
                            </ListenTogetherProvider>
                        </StationProvider>
                    </AudioControlsProvider>
                </AudioPlaybackProvider>
            </AudioStateProvider>
        </AudioErrorBoundary>
    );
}
