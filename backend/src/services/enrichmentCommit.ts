import type Redis from "ioredis";

/** Commands accepted by both enrichment and analyzer subscribers. */
export type EnrichmentCommand = "pause" | "resume" | "stop";

type Action =
    | {
          command: EnrichmentCommand;
          channels: readonly [string, string];
          next: string;
      }
    | { command?: undefined; channels?: undefined; next: string | null };
/** A command and both notification channels must be supplied together. */
export type EnrichmentChange = Action & {
    key: string;
    expected: string | null;
    startupClaim?: { key: string; token: string };
};

/** The caller's decision relied on an obsolete state. */
export class EnrichmentConflict extends Error {
    constructor() {
        super("Enrichment state changed during update");
    }
}

// Both channels share one state key. Redis runs the comparison, write and
// notifications together. Check both channel permissions before changing data.
// A retried request whose exact payload is already present needs no publication.
const APPLY_CHANGE = `
if KEYS[2] and redis.call('get', KEYS[2]) ~= ARGV[6] then return 0 end
local current = redis.call('get', KEYS[1])
if (current or '') == ARGV[2] then return 2 end
local expected = ARGV[1]
if ARGV[7] == 'missing' then expected = false end
if current ~= expected then return 0 end
if ARGV[2] == '' then return redis.call('del', KEYS[1]) end
if ARGV[3] ~= '' then
    if not redis.acl_check_cmd or not redis.acl_check_cmd('publish', ARGV[4], ARGV[3])
        or not redis.acl_check_cmd('publish', ARGV[5], ARGV[3]) then
        return -1
    end
end
redis.call('set', KEYS[1], ARGV[2])
if ARGV[3] ~= '' then
    redis.call('publish', ARGV[4], ARGV[3])
    redis.call('publish', ARGV[5], ARGV[3])
end
return 1
`;

/**
 * Apply a state snapshot only while the exact observed value is current.
 * The service confirms lost replies with a read. A stale writer must
 * read again before making another decision.
 */
export async function commitEnrichmentChange(
    client: Pick<Redis, "eval">,
    change: EnrichmentChange,
): Promise<void> {
    const { key, expected, next, command, channels, startupClaim } = change;
    if (!key || (expected === "" && !startupClaim) || next === "")
        throw new Error("Invalid enrichment snapshot");
    const keys = startupClaim ? [key, startupClaim.key] : [key];
    const outcome: unknown = await client.eval(
        APPLY_CHANGE,
        keys.length,
        ...keys,
        expected ?? "",
        next ?? "",
        command ?? "",
        channels?.[0] ?? "",
        channels?.[1] ?? "",
        startupClaim?.token ?? "",
        expected === null ? "missing" : "present",
    );
    if (outcome === 1 || outcome === 2) return;
    if (outcome === 0) throw new EnrichmentConflict();
    throw new Error("Could not commit enrichment state");
}
