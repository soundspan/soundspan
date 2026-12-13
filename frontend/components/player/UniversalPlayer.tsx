"use client";

import { useAudioState } from "@/lib/audio-state-context";
import { useAudioVolumeMode } from "@/lib/audio-volume-mode-context";
import { useIsMobile, useIsTablet } from "@/hooks/useMediaQuery";
import { MiniPlayer } from "./MiniPlayer";
import { FullPlayer } from "./FullPlayer";
import { OverlayPlayer } from "./OverlayPlayer";
import { AnimatePresence, LayoutGroup, motion } from "framer-motion";

// A transform here would anchor the fixed players to a zero-height wrapper.
// OverlayPlayer owns the slide and drag transforms on its fixed element.
const playerFade = {
    initial: { opacity: 0 },
    animate: { opacity: 1 },
    exit: { opacity: 0 },
};

/**
 * UniversalPlayer - Manages player UI rendering based on mode and device
 * NOTE: The AudioElement is rendered by ConditionalAudioProvider, NOT here
 * This component only handles the UI (MiniPlayer, FullPlayer, OverlayPlayer)
 *
 * Mobile/Tablet behavior:
 * - Mini player by default
 * - Overlay opens only via explicit user action
 * - No full-width player on mobile
 */
export function UniversalPlayer() {
    // Subscribe to the granular state context only: this component needs
    // playerMode + the three "what's loaded" fields, none of which tick. Using
    // the compat useAudio() here would re-subscribe to the 250ms currentTime
    // clock and re-render this AnimatePresence/LayoutGroup render root — and the
    // OverlayPlayer/MiniPlayer/FullPlayer subtree it mounts — 4x/second during
    // playback (roadmap F12, item A).
    const { currentTrack, currentAudiobook, currentPodcast } = useAudioState();
    const { playerMode } = useAudioVolumeMode();
    const isMobile = useIsMobile();
    const isTablet = useIsTablet();
    const isMobileOrTablet = isMobile || isTablet;

    const hasMedia = !!(currentTrack || currentAudiobook || currentPodcast);

    return (
        <>
            {/* Conditional UI rendering based on mode and device */}
            {/* Note: AudioElement is rendered by ConditionalAudioProvider */}
            {/* Always show player UI (like Spotify), even when no media is playing */}
            {isMobileOrTablet ? (
                <LayoutGroup id="mobile-player-artwork-transition">
                    <AnimatePresence initial={false} mode="sync">
                        {playerMode === "overlay" && hasMedia ? (
                            <motion.div
                                key="overlay-player"
                                className="relative z-[9999]"
                                {...playerFade}
                                transition={{
                                    duration: 0.2,
                                    ease: [0.22, 1, 0.36, 1],
                                }}
                            >
                                <OverlayPlayer />
                            </motion.div>
                        ) : (
                            /* On mobile/tablet: only mini player (no full player) */
                            <motion.div
                                key="mini-player"
                                className="relative z-50"
                                {...playerFade}
                                transition={{
                                    duration: 0.2,
                                    ease: [0.22, 1, 0.36, 1],
                                }}
                            >
                                <MiniPlayer />
                            </motion.div>
                        )}
                    </AnimatePresence>
                </LayoutGroup>
            ) : (
                /* Desktop: FullPlayer always visible, overlay layers on top */
                <>
                    <FullPlayer />
                    <AnimatePresence initial={false}>
                        {playerMode === "overlay" && hasMedia && (
                            <motion.div
                                key="desktop-overlay-player"
                                className="relative z-[9999]"
                                {...playerFade}
                                transition={{
                                    duration: 0.18,
                                    ease: [0.22, 1, 0.36, 1],
                                }}
                            >
                                <OverlayPlayer />
                            </motion.div>
                        )}
                    </AnimatePresence>
                </>
            )}
        </>
    );
}
