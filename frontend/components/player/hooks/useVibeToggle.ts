import { useState } from "react";
import type { AudioControlsContextType } from "@/lib/audio-controls-types";

/** Keep the pending indicator local to the player that started a match. */
export function useVibeToggle(
    active: boolean,
    start: AudioControlsContextType["startVibeMode"],
    stop: AudioControlsContextType["stopVibeMode"],
) {
    const [isVibeLoading, setIsVibeLoading] = useState(false);
    async function handleVibeToggle() {
        if (active) {
            stop();
            return;
        }
        setIsVibeLoading(true);
        try {
            await start();
        } finally {
            setIsVibeLoading(false);
        }
    }
    return { isVibeLoading, handleVibeToggle };
}
