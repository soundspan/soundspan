import { toast } from "sonner";
import { frontendLogger } from "@/lib/logger";

/** Runs a change of saved music and tells the listener when it fails. */
export function runDeviceAction(change: Promise<unknown>): void {
    change.catch(() => {
        frontendLogger
            .child("DeviceLibrary")
            .error("A change of saved music failed");
        toast.error("This device could not store the change. Try again.");
    });
}
