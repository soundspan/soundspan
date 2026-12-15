import axios from "axios";
import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import { isIP } from "node:net";
import pLimit from "p-limit";
import { logger } from "../utils/logger";
import { withTimeout } from "../utils/withTimeout";
import { isAdminTestAddress } from "./outboundAddressPolicy";
import { normalizeSafeOutboundUrl } from "./outboundUrlSafety";
import { createPinnedLookup } from "./pinnedLookup";

const MAX_ANSWERS = 32;
const MAX_REPLY_BYTES = 4 * 1024 * 1024;
const MAX_TESTS = 8;
const runTest = pLimit(MAX_TESTS);
const log = logger.child("AdminConnectionTest");

const endpoints = {
    lidarr: { path: "api/v1/system/status", timeout: 10_000 },
    audiobookshelf: { path: "api/libraries", timeout: 5_000 },
} as const;
type Provider = keyof typeof endpoints;
interface Destination {
    baseURL: string;
    hostname: string;
    secure: boolean;
    addresses: LookupAddress[];
}

function parseBaseUrl(value: string): URL | null {
    if (
        value.length > 4096 ||
        !/^https?:\/\//i.test(value) ||
        /[\\?#\s]/.test(value)
    )
        return null;
    const normalized = normalizeSafeOutboundUrl(value);
    if (!normalized) return null;
    const url = new URL(normalized);
    if (
        url.username ||
        url.password ||
        url.port === "0" ||
        url.hostname.endsWith(".")
    )
        return null;
    return url;
}

async function resolveDestination(url: URL): Promise<Destination | null> {
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const literalFamily = isIP(hostname);
    const addresses = literalFamily
        ? [{ address: hostname, family: literalFamily }]
        : await lookup(hostname, { all: true, verbatim: true });
    if (addresses.length === 0 || addresses.length > MAX_ANSWERS) return null;
    if (
        !addresses.every(
            ({ address, family }) =>
                isIP(address) === family &&
                isAdminTestAddress(address, !literalFamily),
        )
    )
        return null;
    return {
        baseURL: url.href.replace(/\/+$/, ""),
        hostname,
        secure: url.protocol === "https:",
        addresses,
    };
}

async function requestStatus(
    target: Destination,
    provider: Provider,
    apiKey: string,
    signal: AbortSignal,
): Promise<{ data: unknown }> {
    const { path, timeout } = endpoints[provider];
    const Agent = target.secure ? HttpsAgent : HttpAgent;
    const agent = new Agent({
        keepAlive: false,
        lookup: createPinnedLookup(target.hostname, target.addresses),
    });
    try {
        const { data } = await axios.get<unknown>(path, {
            baseURL: target.baseURL,
            allowAbsoluteUrls: false,
            headers:
                provider === "lidarr"
                    ? { "X-Api-Key": apiKey }
                    : { Authorization: "Bearer " + apiKey },
            timeout,
            signal,
            maxContentLength: MAX_REPLY_BYTES,
            maxRedirects: 0,
            proxy: false,
            ...(target.secure ? { httpsAgent: agent } : { httpAgent: agent }),
        });
        return { data };
    } finally {
        agent.destroy();
    }
}

/** Test an unsaved admin integration directly. A denied destination returns null. */
export async function getAdminConnectionReply(
    provider: Provider,
    url: string,
    apiKey: string,
): Promise<{ data: unknown } | null> {
    const base = parseBaseUrl(url);
    if (!base) return null;
    if (runTest.activeCount >= MAX_TESTS)
        throw new Error("Connection tests busy");
    const controller = new AbortController();
    // The OS lookup cannot be cancelled. Keep its slot until it settles and
    // never start an HTTP request if the shared deadline has expired.
    const operation = runTest(async () => {
        const destination = await resolveDestination(base);
        controller.signal.throwIfAborted();
        if (!destination) return null;
        return requestStatus(destination, provider, apiKey, controller.signal);
    });
    try {
        const result = await withTimeout(
            () => operation,
            endpoints[provider].timeout,
            "Admin connection test",
            log,
        );
        if (result === undefined) throw new Error("Connection test timed out");
        return result;
    } finally {
        controller.abort();
    }
}
