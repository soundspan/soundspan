import { transportCode } from "../utils/transportCode";
import { z } from "zod";

const credential = z.string().min(1);

/** Admin connection test inputs. Preserve whitespace and never coerce secret values. */
export const connectionTests = {
    service: z.object({ url: credential, apiKey: credential }),
    openai: z.object({ apiKey: credential, model: z.string().optional() }),
    fanart: z.object({ fanartApiKey: credential }),
    lastfm: z.object({ lastfmApiKey: credential }),
    soulseek: z.object({ username: credential, password: credential }),
    spotify: z.object({ clientId: credential, clientSecret: credential }),
    tidal: z.object({ device_code: credential }),
};

// These checks only need to distinguish lists from provider error bodies.
const providerList = z.custom<unknown[]>(Array.isArray);
const label = z.string().trim().min(1);

/** Read only the fields used to report a successful provider test. */
export const connectionReplies = {
    lidarr: z.object({ version: label }),
    openai: z.object({ model: label }),
    lastfm: z.object({ artist: z.object({}) }),
    audiobookshelf: z.object({ libraries: providerList }),
    fanart: z.union([
        z.object({ mbid: label }),
        z.object({ name: label }),
        z.object({ artistthumb: providerList }),
        z.object({ artistbackground: providerList }),
        z.object({ musicbanner: providerList }),
        z.object({ hdmusiclogo: providerList }),
        z.object({ poster: label }),
    ]),
    spotify: z.object({ access_token: credential }),
};

const failureSchema = z.object({
    code: z.unknown().optional(),
    name: z
        .string()
        .regex(/^[A-Z][A-Za-z0-9]{2,40}$/)
        .optional()
        .catch(undefined),
    response: z
        .object({
            status: z
                .number()
                .int()
                .min(100)
                .max(599)
                .optional()
                .catch(undefined),
            data: z
                .object({ error: z.literal(10) })
                .transform(() => true)
                .catch(false),
        })
        .optional()
        .catch(undefined),
});

/** Keep only transport fields for diagnostics and static connection test messages. */
export function readConnectionFailure(cause: unknown) {
    const parsed = failureSchema.safeParse(cause);
    const response = parsed.data?.response;
    const code = transportCode(parsed.data);
    return {
        code,
        name: code === undefined && !response ? parsed.data?.name : undefined,
        status: response?.status,
        invalidLastFmKey: response?.data === true,
    };
}

/** Map Lidarr transport errors to the existing static operator guidance. */
export function lidarrTestFailureDetails(cause: unknown): string {
    const { status, code } = readConnectionFailure(cause);
    if (code === "ECONNREFUSED") {
        return "Connection refused - check if Lidarr is running and accessible";
    }
    if (code === "ENOTFOUND") return "Host not found - check the URL";
    if (status === 401) return "Invalid API key";
    return "Connection test failed";
}
