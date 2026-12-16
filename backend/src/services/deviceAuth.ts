import { z } from "zod";

const code = z.string().refine((value) => value.trim().length > 0);
// Browser timers use signed 32-bit milliseconds. Provider replies use seconds.
const seconds = z
    .number()
    .int()
    .positive()
    .max(Math.floor(2_147_483_647 / 1000));

/** Verify device codes and polling times without changing opaque values. */
export const deviceGrant = z.object({
    device_code: code,
    user_code: code,
    expires_in: seconds,
    interval: seconds,
});

/** Allow provider HTTPS links. Only TIDAL can omit the scheme. */
export function deviceLink(domain: "google.com" | "tidal.com") {
    return code.refine((value) => {
        if (domain === "google.com" && !/^https:\/\/[^\s\\]+$/i.test(value))
            return false;
        const link =
            domain === "tidal.com" && !value.startsWith("https://")
                ? "https://" + value
                : value;
        if (!URL.canParse(link)) return false;
        const url = new URL(link);
        return (
            url.protocol === "https:" &&
            !url.username &&
            !url.password &&
            !url.port &&
            (url.hostname === domain || url.hostname.endsWith("." + domain))
        );
    });
}

/** Project only the RFC 8628 retry instruction into the browser response. */
export function devicePollWait(result: null | "slow_down") {
    return result === "slow_down"
        ? ({ status: "pending", slowDown: true } as const)
        : ({ status: "pending" } as const);
}
