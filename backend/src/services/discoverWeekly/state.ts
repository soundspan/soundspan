import { prisma } from "../../utils/db";
import { isRetryablePrismaError } from "../../utils/prismaRetry";
import { createPrismaRetryProxy } from "../../utils/prismaReadRetry";

const discoverWeeklyBasePrisma = prisma;

/** Capture the persisted file identity for a discovery track. */
export function discoveryTrackFileSnapshot(track: {
    title: string;
    filePath: string | null;
}): { fileName: string; filePath: string } {
    const filePath = track.filePath ?? "";
    return {
        fileName: filePath.split("/").pop() || track.title || "",
        filePath,
    };
}

/** Return whether a Prisma failure is transient for discovery work. */
export const isRetryableDiscoverWeeklyPrismaError = isRetryablePrismaError;

/** Shared read-only retry policy retained for the existing module facade. */
export { createPrismaRetryProxy };

/** Retry standalone Discover Weekly reads. Writes and transactions run once. */
export const discoverWeeklyPrisma = createPrismaRetryProxy(
    discoverWeeklyBasePrisma,
    "discoverWeekly",
);
