/** Create a download job, or reuse the active job that already owns its target. */
import type { DownloadJob, Prisma } from "@prisma/client";
import { prisma } from "../../utils/db";
import { ACTIVE_DOWNLOAD_JOB_STATUSES } from "../downloadJobStatus";

/** Database surface needed to admit one active job, for example a transaction. */
export type ActiveDownloadJobDatabase = Pick<
    Prisma.TransactionClient,
    "$queryRaw" | "downloadJob"
>;

/** A newly created job or the active job that already owns the target. */
export interface ActiveDownloadJobResult {
    job: DownloadJob;
    duplicate: boolean;
    duplicateSource?: "locked" | "unique";
}

function isP2002(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "P2002"
    );
}

async function findActiveJob(targetMbid: string): Promise<DownloadJob | null> {
    return prisma.downloadJob.findFirst({
        where: {
            targetMbid,
            status: { in: [...ACTIVE_DOWNLOAD_JOB_STATUSES] },
        },
        orderBy: { createdAt: "asc" },
    });
}

async function createWithDatabase(
    database: ActiveDownloadJobDatabase,
    data: Prisma.DownloadJobUncheckedCreateInput,
): Promise<ActiveDownloadJobResult> {
    // The active target is unique. A concurrent approval or cancellation
    // must settle before we decide whether to link this row or create one.
    const existingJobs = await database.$queryRaw<DownloadJob[]>`
        SELECT *
        FROM "DownloadJob"
        WHERE "targetMbid" = ${data.targetMbid}
        AND status IN ('pending', 'processing')
        FOR UPDATE
    `;
    if (existingJobs.length > 0) {
        return {
            job: existingJobs[0],
            duplicate: true,
            duplicateSource: "locked",
        };
    }
    const job = await database.downloadJob.create({ data });
    return { job, duplicate: false };
}

/**
 * Admit one job per active target. Without a database this resolves a
 * concurrent creation to the winning row. Inside a caller's transaction that
 * race raises P2002 and aborts the transaction, so the caller must run its
 * whole transaction again.
 */
export async function createOrReuseActiveJob(
    data: Prisma.DownloadJobUncheckedCreateInput,
    database?: ActiveDownloadJobDatabase,
): Promise<ActiveDownloadJobResult> {
    if (database) return createWithDatabase(database, data);
    try {
        return await prisma.$transaction((transaction) =>
            createWithDatabase(transaction, data),
        );
    } catch (error) {
        if (!isP2002(error)) throw error;
        const job = await findActiveJob(data.targetMbid);
        if (!job) throw error;
        return { job, duplicate: true, duplicateSource: "unique" };
    }
}
