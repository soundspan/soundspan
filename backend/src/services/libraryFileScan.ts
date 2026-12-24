/** Queue scans that index known files without walking the whole library. */
import { z } from "zod";

/** Most files that one scan job may name. */
export const MAX_SCAN_PATHS = 100;

const scanPathsSchema = z
    .array(z.string().min(1).max(4_096))
    .min(1)
    .max(MAX_SCAN_PATHS);

/** Validate the file list of a scan job. An empty list is an error. */
export function parseScanPaths(paths: unknown): string[] {
    return [...new Set(scanPathsSchema.parse(paths))];
}

/**
 * Add files that soundspan just wrote to the library. Paths are relative to the
 * music folder. The job shares the scan queue with full scans, so one worker
 * never runs both at once and library maintenance waits for it.
 */
export async function requestLibraryFileScan(
    userId: string | null,
    relativePaths: readonly string[],
    source: string,
): Promise<void> {
    const paths = parseScanPaths(relativePaths);
    // Import the queue on first use. Importing it opens Redis connections.
    const { scanQueue } = await import("../workers/queues");
    await scanQueue.add(
        "scan",
        { userId, source, paths },
        { attempts: 3, backoff: { type: "exponential", delay: 30_000 } },
    );
}
