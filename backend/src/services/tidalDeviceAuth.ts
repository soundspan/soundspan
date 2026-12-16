import type { AxiosInstance } from "axios";
import { tidalAuthResponses } from "./tidalAuthResponses";

type TidalAuthClient = Pick<AxiosInstance, "post">;

/** A completed exchange with unusable credentials cannot reuse the code. */
export class InvalidTidalTokenResponse extends Error {
    constructor() {
        super("Invalid TIDAL token response");
        this.name = "InvalidTidalTokenResponse";
    }
}

/** Check the sidecar status without exposing its response body. */
export function hasTidalStatus(error: unknown, status: number): boolean {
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

/** Exchange a device code. Only HTTP 428 means approval is still pending. */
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
        if (hasTidalStatus(err, 428)) return null;
        throw err;
    }
}
