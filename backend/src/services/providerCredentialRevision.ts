import { scrypt } from "node:crypto";
import pLimit from "p-limit";
import { isV2Envelope } from "../utils/encryptedColumns";
import { BrowseCacheBusy } from "./browseResultCache";
import { buildSha256CacheKey } from "./cacheHelpers";

type Provider = "tidal" | "ytmusic";

// Share the process budget. A legacy row can contain plaintext. Use the
// OWASP 16 MiB scrypt profile with two running and at most six waiting.
const derive = pLimit(2);
const MAX_DERIVATIONS = 8;

function legacyRevision(
    provider: Provider,
    userId: string,
    observed: string,
): Promise<string> {
    return new Promise((resolve, reject) => {
        scrypt(
            observed,
            `soundspan:${provider}:legacy:${userId}`,
            32,
            { N: 2 ** 14, r: 8, p: 5 },
            (error, key) => {
                if (error) reject(error);
                else resolve(key.toString("hex"));
            },
        );
    });
}

/** Bind the listener to the public metadata of a previously authenticated v2 envelope. */
export function encryptedGrantRevision(
    provider: Provider,
    userId: string,
    observed: string,
) {
    if (!userId || !isV2Envelope(observed)) return null;
    const [, salt, iv] = observed.split(":", 3);
    if (!/^[0-9a-f]{32}$/.test(salt) || !/^[0-9a-f]{24}$/.test(iv)) return null;
    return buildSha256CacheKey({
        identity: JSON.stringify([`${provider}:envelope:v2`, userId, salt, iv]),
        length: 64,
    });
}

/** Derive a legacy identifier within the shared budget. Check the original row again after this wait. */
export async function legacyGrantRevision(
    provider: Provider,
    userId: string,
    observed: string,
) {
    if (!userId || !observed) throw new Error("Missing stored credential");
    if (derive.activeCount + derive.pendingCount >= MAX_DERIVATIONS)
        throw new BrowseCacheBusy();
    return derive(() => legacyRevision(provider, userId, observed));
}
