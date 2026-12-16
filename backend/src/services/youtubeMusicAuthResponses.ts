import { z } from "zod";
import { deviceGrant, deviceLink } from "./deviceAuth";

const status = z.object({
    authenticated: z.boolean(),
    reason: z.unknown().optional(),
});
const knownReasons = z.enum([
    "ok",
    "No OAuth credentials found",
    "Stored credentials failed to load",
]);
const device = deviceGrant.extend({
    verification_url: deviceLink("google.com"),
});
const pending = z.object({
    status: z.literal("pending"),
    error: z.enum(["authorization_pending", "slow_down"]).nullish(),
});
const success = z.object({
    status: z.literal("success"),
    oauth_json: z.string(),
    error: z.null().optional(),
});
const token = z.object({
    access_token: z.string().trim().min(1),
    error: z.never().optional(),
});
const updated = z.object({
    status: z.literal("ok"),
    error: z.never().optional(),
});

/** Both restore and clear require an explicit sidecar acknowledgement. */
export function confirmYouTubeCredentialUpdate(value: unknown): void {
    if (!updated.safeParse(value).success)
        throw new Error("YouTube Music credential update failed");
}

/** Keep provider details out of status responses and reject ambiguous connection flags. */
export function readYouTubeAuthStatus(value: unknown) {
    const parsed = status.safeParse(value);
    if (!parsed.success) throw new Error("Invalid YouTube Music status");
    const { authenticated, reason } = parsed.data;
    const message = knownReasons.safeParse(reason);
    return message.success
        ? { authenticated, reason: message.data }
        : { authenticated };
}

/** Preserve the device URL and case-sensitive codes exactly as returned by Google. */
export function readYouTubeDevice(value: unknown) {
    const parsed = device.safeParse(value);
    if (!parsed.success)
        throw new Error("Invalid YouTube Music device response");
    return parsed.data;
}

function hasAccessToken(value: string) {
    try {
        return token.safeParse(JSON.parse(value)).success;
    } catch {
        return false;
    }
}

/** A completed but invalid exchange cannot be repaired by replaying the device code. */
export function readYouTubePoll(value: unknown) {
    const wait = pending.safeParse(value);
    if (wait.success) {
        return wait.data.error === "slow_down"
            ? ({ status: "pending", error: "slow_down" } as const)
            : ({ status: "pending" } as const);
    }
    const result = success.safeParse(value);
    if (!result.success || !hasAccessToken(result.data.oauth_json))
        return { status: "error" } as const;
    return { status: "success", oauth_json: result.data.oauth_json } as const;
}
