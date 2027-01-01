import { config } from "../config";
import { logger } from "../utils/logger";
import { getSystemSettings } from "../utils/systemSettings";

/** An Audiobookshelf server and the API key that belongs to it. */
export interface AudiobookshelfCredentials {
    /** Server URL without a trailing slash. */
    baseUrl: string;
    apiKey: string;
    source: "database" | "environment";
}

/** Either a usable URL and key pair, or the reason why there is none. */
export type AudiobookshelfCredentialsResult =
    | { ok: true; credentials: AudiobookshelfCredentials }
    | { ok: false; reason: string };

/** The decrypted system settings. */
export type SystemSettings = Awaited<ReturnType<typeof getSystemSettings>>;

/**
 * Removes the characters that no HTTP header can carry, such as a line break
 * from a wrapped paste. axios drops them too, but `fetch` throws an error that
 * repeats the whole key, and callers log that error.
 */
function cleanApiKey(apiKey: string): string {
    return apiKey.replace(/[^\t\x20-\x7e\x80-\xff]+/g, "").trim();
}

function toCredentials(
    source: AudiobookshelfCredentials["source"],
    url: string,
    apiKey: string,
): AudiobookshelfCredentialsResult {
    return {
        ok: true,
        credentials: {
            baseUrl: url.replace(/\/$/, ""),
            apiKey: cleanApiKey(apiKey),
            source,
        },
    };
}

function resolveFromSettings(
    settings: SystemSettings,
): AudiobookshelfCredentialsResult | null {
    if (settings?.audiobookshelfEnabled === false) {
        return { ok: false, reason: "Audiobookshelf is disabled in settings" };
    }
    if (
        settings?.audiobookshelfEnabled &&
        settings.audiobookshelfUrl &&
        settings.audiobookshelfApiKey
    ) {
        return toCredentials(
            "database",
            settings.audiobookshelfUrl,
            settings.audiobookshelfApiKey,
        );
    }
    return null;
}

/**
 * Selects the Audiobookshelf server and key as one pair, so a key is never
 * sent to a server from another source. A complete pair in the system settings
 * wins. An incomplete pair falls back to the complete environment pair, except
 * under SECRETS_DB_ONLY. The saved URL alone proves nothing: its column has a
 * localhost default. Pass settings that you already read to get the key that
 * belongs to them.
 */
export async function resolveAudiobookshelfCredentials(
    settings?: SystemSettings,
): Promise<AudiobookshelfCredentialsResult> {
    try {
        const saved = resolveFromSettings(
            settings ?? (await getSystemSettings()),
        );
        if (saved) return saved;
    } catch {
        if (config.secretsDbOnly) {
            return {
                ok: false,
                reason: "SECRETS_DB_ONLY: system settings unreadable; Audiobookshelf credentials unavailable (no .env fallback)",
            };
        }
        logger.debug(
            "  Could not load Audiobookshelf from database, checking .env",
        );
    }

    if (config.secretsDbOnly) {
        return {
            ok: false,
            reason: "SECRETS_DB_ONLY requires Audiobookshelf credentials in system settings",
        };
    }

    const envConfig = config.audiobookshelf;
    return envConfig
        ? toCredentials("environment", envConfig.url, envConfig.apiKey)
        : { ok: false, reason: "Audiobookshelf not configured" };
}
