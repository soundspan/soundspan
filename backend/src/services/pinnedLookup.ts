import type { LookupAddress, LookupOptions } from "node:dns";
import type { LookupFunction } from "node:net";

function lookupFamily(options: LookupOptions): number | undefined {
    if (options.family === 4 || options.family === "IPv4") return 4;
    if (options.family === 6 || options.family === "IPv6") return 6;
    return undefined;
}

function lookupError(code: string): NodeJS.ErrnoException {
    const error = new Error(
        "Pinned address lookup failed",
    ) as NodeJS.ErrnoException;
    error.code = code;
    return error;
}

/** Bind a single host to a snapshot of the addresses approved by its caller. */
export function createPinnedLookup(
    expectedHostname: string,
    addresses: readonly LookupAddress[],
): LookupFunction {
    const pinned = addresses.map(({ address, family }) => ({
        address,
        family,
    }));
    return (hostname, options, callback) => {
        if (hostname.toLowerCase() !== expectedHostname.toLowerCase()) {
            callback(lookupError("EOUTBOUNDBLOCKED"), "", 0);
            return;
        }
        const family = lookupFamily(options);
        const eligible = pinned.filter(
            (address) => family === undefined || address.family === family,
        );
        if (eligible.length === 0) {
            callback(lookupError("EAFNOSUPPORT"), "", 0);
            return;
        }
        if (options.all) {
            callback(
                null,
                eligible.map((entry) => ({ ...entry })),
            );
            return;
        }
        callback(null, eligible[0].address, eligible[0].family);
    };
}
