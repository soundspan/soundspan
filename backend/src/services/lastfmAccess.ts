/**
 * Remembers whether the Last.fm key may read data. Last.fm refuses every data
 * call when the owner of the key has no Pro subscription. Scrobbling still
 * works with such a key.
 */
import { logger } from "../utils/logger";

const INVALID_KEY = 10;
const SUSPENDED_KEY = 26;
const PRO_REQUIRED = 33;
const REFUSED_CODES: ReadonlySet<number> = new Set([
    INVALID_KEY,
    SUSPENDED_KEY,
    PRO_REQUIRED,
]);
/** Time after which a refused key is tried again. Its owner can get Pro. */
const RETRY_AFTER_MS = 60 * 60 * 1000;

/** Last.fm data cannot be read: the key is missing or refused. */
export class LastFmAccessError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "LastFmAccessError";
    }
}

function numberAt(value: unknown, key: string): number | null {
    if (typeof value !== "object" || value === null) return null;
    const found = (value as Record<string, unknown>)[key];
    return typeof found === "number" ? found : null;
}

/** Read the Last.fm error code of a failed request or of a normal reply. */
export function lastFmErrorCode(source: unknown): number | null {
    const response = (source as { response?: { data?: unknown } } | null)
        ?.response;
    return numberAt(response ? response.data : source, "error");
}

/** Tell whether Last.fm wants the owner of the key to have Pro. */
export function isProRequired(source: unknown): boolean {
    return lastFmErrorCode(source) === PRO_REQUIRED;
}

/** Tell whether Last.fm does not know the key. */
export function isInvalidKey(source: unknown): boolean {
    return lastFmErrorCode(source) === INVALID_KEY;
}

/** The keys that Last.fm refused, as known to one process. */
export class LastFmAccess {
    /** Time in milliseconds at which a refused key is tried again. */
    private readonly refusedUntil = new Map<string, number>();

    /** Whether a data call with this key is worth sending. */
    isAllowed(apiKey: string): boolean {
        return (
            Boolean(apiKey) &&
            Date.now() >= (this.refusedUntil.get(apiKey) ?? 0)
        );
    }

    /** Throws when a data call with this key would fail. */
    requireAllowed(apiKey: string): void {
        if (!apiKey)
            throw new LastFmAccessError("Last.fm API key not available");
        if (!this.isAllowed(apiKey))
            throw new LastFmAccessError("Last.fm refused the API key");
    }

    /** Throws when a normal reply or a failed request is a refusal of the key. */
    checkRefusal(apiKey: string, source: unknown): void {
        const code = lastFmErrorCode(source);
        if (code === null || !REFUSED_CODES.has(code)) return;
        this.refusedUntil.set(apiKey, Date.now() + RETRY_AFTER_MS);
        logger.warn("Last.fm refused to return data for the API key", {
            code,
            needsPro: code === PRO_REQUIRED,
        });
        throw new LastFmAccessError("Last.fm refused the API key");
    }

    /** Try a key again at the next call, because it was seen to work. */
    forgetRefusal(apiKey: string): void {
        this.refusedUntil.delete(apiKey);
    }
}
