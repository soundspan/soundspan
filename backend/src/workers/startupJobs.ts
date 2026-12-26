import type Bull from "bull";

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
