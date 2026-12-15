import { frontendLogger } from "./logger";

/** Emit opt-in queue diagnostics without reading playback for any listener. */
export function queueDebugLog(message: string, data?: Record<string, unknown>) {
    try {
        if (
            typeof window === "undefined" ||
            window.localStorage.getItem("soundspanQueueDebug") !== "1"
        )
            return;
    } catch {
        // Storage can be disabled in a restricted browser.
        return;
    }
    frontendLogger.child("QueueDebug").info(message, data ?? {});
}
