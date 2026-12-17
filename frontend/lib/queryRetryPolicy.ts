const FINAL_STATUSES = new Set([401, 403, 404, 504]);

/**
 * Decide whether a failed query runs once more.
 *
 * The API client ends a slow request with status 408 and does not repeat it,
 * so a timed-out read is retried here. Mutations never use this policy.
 */
export function shouldRetryQuery(
    failureCount: number,
    error: unknown,
): boolean {
    const status = (error as { status?: unknown } | null)?.status;
    if (typeof status === "number" && FINAL_STATUSES.has(status)) return false;
    return failureCount < 1;
}
