import { toast } from "sonner";
import { frontendLogger } from "@/lib/logger";

/** Reports a sign-out, and what to do when saved music could not be removed. */
export function showSignOutResult(isMusicSettled: boolean): void {
    if (isMusicSettled) {
        toast.success("Logged out successfully");
        return;
    }
    toast.warning("Saved music may still be on this device", {
        description:
            "You are signed out, but the browser did not remove it. Clear the site data of soundspan in your browser settings.",
        // The listener must see it before handing over the device.
        duration: Infinity,
        closeButton: true,
    });
}

/** Runs a change of saved music and tells the listener when it fails. */
export function runDeviceAction(change: Promise<unknown>): void {
    change.catch(() => {
        frontendLogger
            .child("DeviceLibrary")
            .error("A change of saved music failed");
        toast.error("This device could not store the change. Try again.");
    });
}
