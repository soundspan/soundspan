/** Runs the check of stored song links and remembers its position. */
import { recheckTrackLinks } from "../services/trackLinkRecheck";
import { runSchedulerRedisCommand } from "../utils/schedulerClaim";

const CURSOR_KEY = "scheduler:cursor:track-link-recheck";
const MAX_CURSOR_LENGTH = 128;

async function loadCursor(): Promise<string | undefined> {
    const stored = await runSchedulerRedisCommand(
        "track link recheck cursor load",
        "retry-safe",
        (client) => client.get(CURSOR_KEY),
    );
    return stored && stored.length <= MAX_CURSOR_LENGTH ? stored : undefined;
}

async function saveCursor(cursor: string | null): Promise<void> {
    await runSchedulerRedisCommand(
        "track link recheck cursor save",
        "once",
        async (client) => {
            if (cursor) await client.set(CURSOR_KEY, cursor);
            else await client.del(CURSOR_KEY);
        },
    );
}

/** Check the next window of song links, and start over after the last one. */
export async function runTrackLinkRecheck(): Promise<void> {
    const { nextCursor } = await recheckTrackLinks({
        startAfter: await loadCursor(),
    });
    await saveCursor(nextCursor);
}
