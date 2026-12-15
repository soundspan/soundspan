/** Node timers clamp delays over 2^31 - 1 milliseconds to one millisecond. */
export const MAX_POOL_TIMEOUT_SECONDS = Math.floor(2_147_483_647 / 1000);

/** Read the resolved URL at client construction. CLI scripts can load dotenv after importing the factory. */
export function readDatabaseUrl(): string | undefined {
    return process.env.DATABASE_URL;
}
