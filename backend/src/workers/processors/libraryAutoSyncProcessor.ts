/** Scans the music folder on a schedule, so that files added by hand show up. */
import { requestCoalescedLibraryScan } from "../../services/coalescedLibraryScan";
import {
    admitLibraryMaintenance,
    releaseLibraryMaintenanceAdmission,
} from "../../services/libraryMaintenance";
import { logger } from "../../utils/logger";
import { getSystemSettings } from "../../utils/systemSettings";

const log = logger.child("LibraryAutoSync");
/** Names the schedule where library maintenance expects a user. */
const REQUESTER = "library-auto-sync";
/** Queueing is quick. A claim that Redis fails to release expires soon. */
const CLAIM_TTL_SECONDS = 5 * 60;

/**
 * Queue one full scan when "Auto sync library" is on. The admission makes this
 * turn give way to a full scan that is queued or running, so that a scan longer
 * than the interval never causes the next one, and to files being organized.
 * Returns false when the job had nothing to do.
 */
export async function processLibraryAutoSync(): Promise<boolean> {
    // An admin can change the setting in another process.
    const settings = await getSystemSettings(true);
    if (!settings?.autoSync) return false;
    const admission = await admitLibraryMaintenance(
        REQUESTER,
        "scan",
        CLAIM_TTL_SECONDS,
    );
    if (!admission.admitted) {
        log.debug("Library maintenance is busy; skipped this scan", {
            reason: admission.reason,
        });
        return false;
    }
    try {
        await requestCoalescedLibraryScan(null, REQUESTER);
        return true;
    } finally {
        await releaseLibraryMaintenanceAdmission(admission, false);
    }
}
