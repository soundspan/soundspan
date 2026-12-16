import type Redis from "ioredis";
import type { logger } from "./logger";
import { withTimeout } from "./withTimeout";

type Log = Pick<typeof logger, "warn">;
// Give QUIT the same time as the shared ioredis connection attempt.
const QUIT_TIMEOUT_MS = 10_000;

/** Discard an unusable worker client without logging socket or command data. */
export function discardIORedis(
    client: Pick<Redis, "disconnect">,
    log: Log,
): void {
    try {
        client.disconnect();
    } catch {
        log.warn("Could not disconnect the retired Redis client");
    }
}

/** Drain a worker's dedicated client or force-close it if QUIT fails or stalls. */
export async function quitIORedis(
    client: Pick<Redis, "quit" | "disconnect">,
    log: Log,
): Promise<void> {
    try {
        const closed = await withTimeout(
            async () => {
                await client.quit();
                return true;
            },
            QUIT_TIMEOUT_MS,
            "Redis shutdown",
            log,
        );
        if (closed) return;
    } catch {
        // The caller receives a stable error after the transport is closed.
    }
    discardIORedis(client, log);
    throw new Error("Redis shutdown failed");
}
