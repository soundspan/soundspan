import { Readable } from "node:stream";

/** Extract the sidecar status without forwarding its request or response. */
export function getHttpErrorStatus(error: unknown): number | undefined {
    if (typeof error !== "object" || error === null || !("response" in error)) {
        return undefined;
    }
    const response = error.response;
    if (
        typeof response !== "object" ||
        response === null ||
        !("status" in response)
    ) {
        return undefined;
    }
    return typeof response.status === "number" ? response.status : undefined;
}

/** Axios can reject with a live audio body. Keep only the status needed by
 * the listener session, even for a failure reported after a disconnect. */
export function streamError(
    provider: "TIDAL" | "YouTube Music",
    cause: unknown,
): Error {
    const error = new Error(`${provider} stream unavailable`);
    if (!cause || typeof cause !== "object" || !("response" in cause))
        return error;
    const { response } = cause;
    if (!response || typeof response !== "object") return error;
    if (
        "data" in response &&
        response.data instanceof Readable &&
        !response.data.destroyed
    )
        response.data.destroy();
    const status = getHttpErrorStatus(cause);
    return status === undefined
        ? error
        : Object.assign(error, { response: { status } });
}

/** Release audio that did not reach the response pipeline. */
export function closeStream(stream: { data: Readable }): void {
    if (!stream.data.destroyed) stream.data.destroy();
}
