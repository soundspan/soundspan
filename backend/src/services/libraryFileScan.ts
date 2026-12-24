/** Queue scans that index known files without walking the whole library. */
import { z } from "zod";
import { asPlainObject } from "../utils/plainObject";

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
 * Whether a scan job covers only named files. Such a job never stands in for a
 * requested full scan, which waits behind it on the same queue.
 */
export function isKnownFilesScan(job: { data?: unknown }): boolean {
    return asPlainObject(job.data).paths !== undefined;
}

/**
 * Add files that soundspan just wrote to the library. Paths are relative to the
 * music folder. The job shares the scan queue with full scans, so one worker
 * never runs both at once and library maintenance waits for it. With
 * `intoLibrary` the files belong to the library even when their artist or album
 * is otherwise known from discovery only.
 */
export async function requestLibraryFileScan(
    userId: string | null,
    relativePaths: readonly string[],
    source: string,
    options: { intoLibrary?: boolean } = {},
): Promise<void> {
    const paths = parseScanPaths(relativePaths);
    // Import the queue on first use. Importing it opens Redis connections.
    const { scanQueue } = await import("../workers/queues");
    await scanQueue.add(
        "scan",
        {
            userId,
            source,
            paths,
            ...(options.intoLibrary ? { intoLibrary: true } : {}),
        },
        { attempts: 3, backoff: { type: "exponential", delay: 30_000 } },
    );
}
