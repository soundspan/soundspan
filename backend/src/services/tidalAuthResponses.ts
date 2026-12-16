import { z } from "zod";
import { deviceGrant, deviceLink } from "./deviceAuth";

const nonempty = z.string().refine((value) => value.trim().length > 0);
const userId = z.union([
    nonempty,
    z.number().int().positive().transform(String),
]);
const tidalLink = deviceLink("tidal.com");
const account = z.object({ user_id: userId, country_code: nonempty });
const refresh = account.extend({ access_token: nonempty });

/** Retain existing OAuth metadata when replacing a listener's access token. */
export const tidalStoredCredentials = z.looseObject({
    access_token: nonempty,
    refresh_token: z.string(),
    tidal_user_id: userId.or(z.literal("")).nullish(),
    user_id: userId.or(z.literal("")).nullish(),
    country_code: z.string().nullish(),
});

/** Validate sidecar replies before reporting a connection or saving a token. */
export const tidalAuthResponses = {
    active: z.object({
        authenticated: z.literal(true),
        user_id: nonempty,
        tidal_user_id: userId,
    }),
    device: deviceGrant.extend({
        verification_uri: tidalLink,
        verification_uri_complete: tidalLink,
    }),
    token: refresh.extend({
        refresh_token: nonempty,
        token_type: nonempty,
        expires_in: z.number().int().positive(),
        username: z
            .string()
            .nullish()
            .transform((name) => name ?? undefined),
    }),
    refresh,
    restore: z.union([
        refresh.extend({
            success: z.literal(true),
            refreshed: z.literal(true),
        }),
        z.object({
            success: z.literal(true),
            refreshed: z.literal(false).optional(),
            user_id: userId.or(z.literal("")).optional(),
            country_code: nonempty.optional(),
        }),
    ]),
    session: account.extend({ valid: z.literal(true).optional() }),
};
