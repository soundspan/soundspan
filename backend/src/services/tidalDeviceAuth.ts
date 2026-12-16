import type { AxiosInstance } from "axios";
import { tidalAuthResponses } from "./tidalAuthResponses";

type TidalAuthClient = Pick<AxiosInstance, "post">;

/** A rejected code or a completed exchange without usable credentials is terminal. */
export class InvalidTidalTokenResponse extends Error {
    constructor() {
        super("Invalid TIDAL token response");
        this.name = "InvalidTidalTokenResponse";
    }
}

/** Check the sidecar status without exposing its response body. */
export function hasTidalStatus<Status extends number>(
    error: unknown,
    status: Status,
): error is { response: { status: Status; data?: unknown } } {
    if (typeof error !== "object" || !error || !("response" in error))
        return false;
    const { response } = error;
    return (
        typeof response === "object" &&
        response !== null &&
        "status" in response &&
        response.status === status
    );
}

/** Start either device flow with its own authenticated sidecar client. */
export async function startTidalDeviceAuth(client: TidalAuthClient) {
    const res = await client.post<unknown>("/auth/device");
    const parsed = tidalAuthResponses.device.safeParse(res.data);
    if (!parsed.success) throw new Error("Invalid TIDAL device response");
    return parsed.data;
}

function pollFailure(error: unknown): "slow_down" | null {
    if (hasTidalStatus(error, 400)) throw new InvalidTidalTokenResponse();
    if (!hasTidalStatus(error, 428)) throw error;
    // Older sidecars also sent terminal OAuth errors with HTTP 428.
    const { data } = error.response;
    if (data === undefined) return null;
    if (typeof data === "object" && data && "error" in data) {
        if (data.error === "authorization_pending") return null;
        if (data.error === "slow_down") return "slow_down";
    }
    throw new InvalidTidalTokenResponse();
}

/** Project only the retry instruction into either browser response. */
export function tidalPollWait(result: null | "slow_down") {
    return result === "slow_down"
        ? ({ status: "pending", slowDown: true } as const)
        : ({ status: "pending" } as const);
}

/** Exchange a device code and keep explicit backoff separate from ordinary waiting. */
export async function pollTidalDeviceAuth(
    client: TidalAuthClient,
    deviceCode: string,
) {
    try {
        const res = await client.post<unknown>("/auth/token", {
            device_code: deviceCode,
        });
        const parsed = tidalAuthResponses.token.safeParse(res.data);
        if (!parsed.success) throw new InvalidTidalTokenResponse();
        return parsed.data;
    } catch (err) {
        return pollFailure(err);
    }
}
