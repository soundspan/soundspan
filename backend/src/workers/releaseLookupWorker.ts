/** Worker wiring for the release-lookup queue. */
import { RELEASE_LOOKUP_JOB_NAME } from "../services/listenerDiscovery/releaseLookupJobs";
import { logger } from "../utils/logger";
import { processReleaseLookup } from "./processors/releaseLookupProcessor";
import {
    registerQueueProcessorEvents,
    type QueueProcessorEventHandlers,
} from "./queueEvents";
import { releaseLookupQueue } from "./queues";

const log = logger.child("ReleaseLookupWorker");

/** Register the release-lookup processor and its queue events. */
export function startReleaseLookupWorker(
    record: QueueProcessorEventHandlers["record"],
): void {
    releaseLookupQueue.process(RELEASE_LOOKUP_JOB_NAME, 1, (job) =>
        processReleaseLookup(job),
    );
    registerQueueProcessorEvents(releaseLookupQueue, "release-lookup", {
        record,
        failed: (_job, error) => log.error("Release lookup failed", error),
    });
}

/**
 * Close the queue without waiting for the active job. Each stored batch is
 * complete, and Bull gives an unfinished job to the next worker.
 */
export async function stopReleaseLookupWorker(): Promise<void> {
    await releaseLookupQueue.close(true);
    releaseLookupQueue.removeAllListeners();
}
