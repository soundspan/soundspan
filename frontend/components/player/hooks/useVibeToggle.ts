import { useState } from "react";
import { useServerUnreachable } from "@/hooks/useServerUnreachable";
import type { AudioControlsContextType } from "@/lib/audio-controls-types";

/** Keep the pending indicator local to the player that started a match. */
export function useVibeToggle(
    active: boolean,
    start: AudioControlsContextType["startVibeMode"],
    stop: AudioControlsContextType["stopVibeMode"],
) {
    const [isVibeLoading, setIsVibeLoading] = useState(false);
    const isUnreachable = useServerUnreachable();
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
    // A running match can end without the server. A new one cannot start.
    const isVibeDisabled = isVibeLoading || (isUnreachable && !active);
    return { isVibeLoading, isVibeDisabled, handleVibeToggle };
}
