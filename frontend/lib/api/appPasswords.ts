/** Safe metadata for an active OpenSubsonic app password. */
export interface AppPasswordMetadata {
    id: string;
    displayName: string;
    createdAt: string;
    lastUsedAt: string | null;
}

/** A newly created app password whose secret is returned only once. */
export interface CreatedAppPassword extends AppPasswordMetadata {
    secret: string;
}

// Matches the active limit in backend/src/utils/appPasswords.ts.
const MAX_ACTIVE_APP_PASSWORDS = 20;

function record(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function timestamp(value: unknown): value is string {
    if (typeof value !== "string" || value.length !== 24) return false;
    const time = Date.parse(value);
    return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function readMetadata(value: unknown): AppPasswordMetadata | null {
    if (!record(value)) return null;
    const { id, displayName, createdAt, lastUsedAt } = value;
    if (
        typeof id !== "string" ||
        // The backend revocation route only accepts lowercase alphanumeric IDs.
        !/^[a-z0-9]{1,64}$/.test(id) ||
        typeof displayName !== "string" ||
        !displayName.trim() ||
        displayName.length > 64 ||
        !timestamp(createdAt) ||
        !(lastUsedAt === null || timestamp(lastUsedAt))
    )
        return null;
    return { id, displayName, createdAt, lastUsedAt };
}

/** Keep the active list limited to unique, revocable entries with public metadata. */
export function readAppPasswordList(value: unknown) {
    const rows = record(value) ? value.appPasswords : null;
    if (!Array.isArray(rows) || rows.length > MAX_ACTIVE_APP_PASSWORDS)
        throw new Error("Invalid app password list");
    const passwords = new Map<string, AppPasswordMetadata>();
    for (let i = 0; i < MAX_ACTIVE_APP_PASSWORDS && i < rows.length; i++) {
        const item = readMetadata(rows[i]);
        if (!item || passwords.has(item.id))
            throw new Error("Invalid app password list");
        passwords.set(item.id, item);
    }
    return { appPasswords: Array.from(passwords.values()) };
}

/** Accept the one-time value only from a complete creation response. */
export function readCreatedPassword(value: unknown) {
    const item = record(value) ? value.appPassword : null;
    const metadata = readMetadata(item);
    const secret = record(item) ? item.secret : null;
    // The backend encodes 24 random bytes as 32 base64url characters.
    if (
        !metadata ||
        typeof secret !== "string" ||
        !/^ssap_[A-Za-z0-9_-]{32}$/.test(secret)
    )
        throw new Error("Invalid app password response");
    return { appPassword: { ...metadata, secret } };
}

/** Retain the local credential until the server confirms its revocation. */
export function readAppPasswordRevocation(value: unknown) {
    if (!record(value) || value.message !== "App password revoked")
        throw new Error("Invalid app password response");
    return { message: value.message };
}
