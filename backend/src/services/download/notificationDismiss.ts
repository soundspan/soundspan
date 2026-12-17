import type { Prisma } from "@prisma/client";
import { TERMINAL_DOWNLOAD_JOB_STATUSES } from "../downloadJobStatus";

/** Limit dismissal to the owner's finished or started downloads. */
export function dismissibleDownloadWhere(
    id: string,
    userId: string,
): Prisma.DownloadJobWhereInput {
    return {
        id,
        userId,
        OR: [
            {
                status: {
                    in: [...TERMINAL_DOWNLOAD_JOB_STATUSES, "processing"],
                },
            },
            { status: "pending", startedAt: { not: null } },
        ],
    };
}
