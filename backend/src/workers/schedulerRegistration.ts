import type Bull from "bull";
import { REQUEST_FULFILLMENT_INTERVAL_MS } from "./requestFulfillmentSchedule";

/** One job as the scheduler hands it to Bull. */
export type SchedulerRegistrationInput = {
    type: string;
    data: Record<string, unknown>;
    opts: Bull.JobOptions;
};

/** Whether a job repeats every five minutes, which older releases did not jitter. */
export function isFiveMinuteRepeat(opts: Bull.JobOptions): boolean {
    return Boolean(
        opts.repeat &&
        "every" in opts.repeat &&
        opts.repeat.every === REQUEST_FULFILLMENT_INTERVAL_MS,
    );
}

/**
 * Bull keeps failed jobs, and it ignores a new job with the id of a kept one.
 * Without this, a startup job that failed once would never run again.
 */
export async function removeFailedStartupJob(
    queue: Pick<Bull.Queue, "getJob">,
    { jobId, repeat }: Bull.JobOptions,
): Promise<void> {
    if (repeat || !jobId) return;
    const previous = await queue.getJob(jobId);
    if (previous && (await previous.isFailed())) await previous.remove();
}
