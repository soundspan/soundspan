import { prismaErrorSummary } from "../utils/prismaErrors";
import { getHttpErrorStatus } from "./remoteProviders/response";

/** Keep import failures diagnosable without recording provider, playlist or query data. */
export function importErrorSummary(error: unknown) {
    const status = getHttpErrorStatus(error);
    if (status !== undefined) return { status };
    return prismaErrorSummary(error) ?? { name: "unknown" };
}
