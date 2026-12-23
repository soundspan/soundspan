/** Listener-facing station notices. */
import { toast } from "sonner";
import { hasApiErrorStatus } from "@/lib/api/core";

// One id, so a later notice replaces the earlier one.
const NOTICE = { id: "personal-station" };

/** Why a running station has nothing to add. */
export type StationNotice = "exhausted" | "failed";

/** Tell the listener once that the station cannot continue for now. */
export function showStationNotice(notice: StationNotice): void {
    if (notice === "exhausted") {
        toast.info("Your station has no more songs to add", {
            ...NOTICE,
            description: "Add music or change the station settings on Radio.",
        });
        return;
    }
    toast.info("Your station could not load more songs", {
        ...NOTICE,
        description: "It tries again when the next song starts.",
    });
}

/** Explain why the station cannot run in a group. */
export function showGroupRefusal(): void {
    toast.error("Your station does not play in Listen Together", {
        ...NOTICE,
        description: "Leave the group to start it.",
    });
}

/** Explain that songs come from the server. */
export function showConnectionNeeded(): void {
    toast.error("Your station needs a connection to the server", NOTICE);
}

/** Explain a failed start. An older server does not know the endpoint. */
export function showStartFailure(error: unknown): void {
    if (hasApiErrorStatus(error, 404)) {
        toast.error("This server does not support stations yet", NOTICE);
        return;
    }
    toast.error("Could not start your station. Try again.", NOTICE);
}
