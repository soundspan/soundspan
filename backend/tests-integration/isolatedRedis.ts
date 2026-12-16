import Redis from "ioredis";

/** Connect an integration test only to a specified, nonzero Redis database. */
export function isolatedRedisClient(url: string | undefined): Redis {
    const target = url && URL.canParse(url) ? new URL(url) : null;
    if (
        !url ||
        !target ||
        !target.hostname ||
        target.search ||
        target.hash ||
        !["redis:", "rediss:"].includes(target.protocol) ||
        !/^\/[1-9]\d*$/.test(target.pathname)
    ) {
        throw new Error(
            "Integration tests require an isolated nonzero Redis database",
        );
    }
    return new Redis(url, {
        connectTimeout: 5_000,
        commandTimeout: 2_000,
        maxRetriesPerRequest: 1,
        retryStrategy: () => null,
    });
}
