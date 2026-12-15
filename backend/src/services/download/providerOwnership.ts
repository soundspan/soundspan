import { Prisma, type DownloadJob } from "@prisma/client";
import { asPlainObject } from "../../utils/plainObject";
import type { DownloadSource } from "../downloadSourcePolicy";

const processorSources = [
    "youtube",
    "tidal",
    "soulseek",
] as const satisfies readonly DownloadSource[];

/** Confirm that a legacy or interactive job is managed by Lidarr. */
export function hasLidarrReference(job: DownloadJob): boolean {
    const metadata = asPlainObject(job.metadata);
    return Boolean(
        job.lidarrRef ||
        job.lidarrAlbumId ||
        job.correlationId ||
        metadata.downloadId ||
        metadata.lidarrAlbumId ||
        metadata.source === "lidarr-auto-grab" ||
        metadata.interactiveDownload ||
        metadata.currentSource === "lidarr",
    );
}

/** Album processors own progress and completion until they explicitly hand off the job. */
export function hasProviderProcessor(metadata: unknown): boolean {
    const { currentSource } = asPlainObject(metadata);
    return processorSources.some((source) => source === currentSource);
}

/** Inline Soulseek work loses ownership when the album queue takes over. */
export function inlineRetryWhere(): Prisma.DownloadJobWhereInput {
    return {
        status: "processing",
        metadata: { path: ["currentSource"], equals: "soulseek" },
        AND: [{ metadata: { path: ["queuedVia"], equals: Prisma.AnyNull } }],
    };
}

/** Recheck ownership at write time. Legacy jobs may have no metadata or source. */
export function reconcilableSource(): Prisma.DownloadJobWhereInput {
    const path = ["currentSource"];
    return {
        OR: [
            { metadata: { equals: Prisma.DbNull } },
            { metadata: { path, equals: Prisma.AnyNull } },
            {
                NOT: {
                    OR: processorSources.map((equals) => ({
                        metadata: { path, equals },
                    })),
                },
            },
        ],
    };
}
