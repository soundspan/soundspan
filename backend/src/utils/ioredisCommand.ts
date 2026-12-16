import type { RedisOptions } from "ioredis";
import { redisConnectionFailure } from "./ioredisErrors";

/** Flush pending commands on disconnect and let the owner decide whether replay is safe. */
export const REDIS_COMMAND_OPTIONS = {
    autoResendUnfulfilledCommands: false,
    maxRetriesPerRequest: 0,
    commandTimeout: 10_000,
} as const satisfies RedisOptions;

/** A transport error can hide a successful command. It never proves non-delivery. */
export function redisCommandFailure(error: unknown) {
    if (error instanceof Error && error.name === "MaxRetriesPerRequestError")
        return "closed";
    if (
        error instanceof Error &&
        error.name === "Error" &&
        error.message === "Command timed out"
    )
        return "timeout";
    return redisConnectionFailure(error);
}
