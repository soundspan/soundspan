import { useCallback, useRef } from "react";
import { toast } from "sonner";
import type { Track } from "@/lib/audio-state-context";
import { api } from "@/lib/api";
import type { SaveOptions } from "@/lib/deviceLibrary/library";
import {
    deviceLibrary,
    getUnsupportedReason,
} from "@/lib/deviceLibrary/runtime";
import { frontendLogger } from "@/lib/logger";
import {
    describeSaveOutcome,
    UNSUPPORTED_MESSAGES,
} from "../deviceLibraryModel";

/** Saves tracks to this device and tells the listener what happens. */
export function useSaveToDevice() {
    const isWaiting = useRef(false);
    return useCallback(async (tracks: Track[], options?: SaveOptions) => {
        // A second press adds nothing while the first one waits.
        if (isWaiting.current) return;
        const reason = getUnsupportedReason();
        if (reason) {
            toast.error(UNSUPPORTED_MESSAGES[reason]);
            return;
        }
        const isCurrent = api.captureSession();
        isWaiting.current = true;
        await deviceLibrary.whenOpen();
        isWaiting.current = false;
        try {
            // The wait can outlast the account that asked.
            if (!isCurrent()) return;
            const outcome = await deviceLibrary.save(tracks, options);
            const { kind, message } = describeSaveOutcome(outcome);
            toast[kind](message);
        } catch {
            frontendLogger
                .child("DeviceLibrary")
                .error("Music could not be queued for saving");
            toast.error("This music could not be saved to this device");
        }
    }, []);
}
