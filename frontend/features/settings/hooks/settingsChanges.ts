import type { SystemSettings } from "../types";
import {
    getConfiguredSources,
    pickAutoSource,
} from "../components/sections/downloadSourceConfig";

/** Name of a setting on the admin page. */
export type SettingKey = keyof SystemSettings;

interface LinkedSettings {
    keys: readonly SettingKey[];
    /** Without this secret in the form, only the edited settings are sent. */
    secret?: SettingKey;
}

/**
 * Settings that only work together. An edit of one sends all of them, so that a
 * server never gets the key of another one.
 */
const LINKED_SETTINGS: readonly LinkedSettings[] = [
    { keys: ["lidarrUrl", "lidarrApiKey"], secret: "lidarrApiKey" },
    {
        keys: [
            "audiobookshelfUrl",
            "audiobookshelfApiKey",
            "audiobookshelfProgressUserId",
        ],
        secret: "audiobookshelfApiKey",
    },
    {
        keys: ["soulseekUsername", "soulseekPassword"],
        secret: "soulseekPassword",
    },
    {
        keys: ["ytMusicClientId", "ytMusicClientSecret"],
        secret: "ytMusicClientSecret",
    },
    { keys: ["downloadSource", "primaryFailureFallback"] },
];

/** Settings for which the server takes an empty text as "no change". */
const SECRET_KEYS: ReadonlySet<SettingKey> = new Set([
    "lidarrApiKey",
    "openaiApiKey",
    "fanartApiKey",
    "lastfmApiKey",
    "audiobookshelfApiKey",
    "soulseekPassword",
    "ytMusicClientSecret",
]);

/** Settings that decide which download services can be used. */
const DOWNLOAD_SERVICE_KEYS: readonly SettingKey[] = [
    "lidarrEnabled",
    "lidarrUrl",
    "lidarrApiKey",
    "soulseekUsername",
    "soulseekPassword",
    "tidalEnabled",
    "tidalConnected",
    "ytMusicEnabled",
];

/** Check whether one of these settings differs from the loaded value. */
export function differs(
    keys: readonly SettingKey[],
    saved: SystemSettings,
    form: SystemSettings,
): boolean {
    return keys.some((key) => form[key] !== saved[key]);
}

/**
 * Combine the loaded settings with the edits. When an edit leaves one usable
 * download service, that service becomes the download source, and it cannot be
 * its own fallback.
 */
export function buildForm(
    saved: SystemSettings,
    edits: Partial<SystemSettings>,
): SystemSettings {
    const form = { ...saved, ...edits };
    if (!differs(DOWNLOAD_SERVICE_KEYS, saved, form)) return form;
    const source = pickAutoSource(getConfiguredSources(form));
    if (!source) return form;
    const fallback = form.primaryFailureFallback;
    return {
        ...form,
        downloadSource: source,
        primaryFailureFallback: fallback === source ? "none" : fallback,
    };
}

/**
 * The credentials can come from the environment alone. The form then shows a
 * default server, which must not replace the one in a synchronized .env file.
 */
function addLinkedSettings(edited: Set<SettingKey>, form: SystemSettings) {
    for (const { keys, secret } of LINKED_SETTINGS) {
        if (secret && !form[secret]) continue;
        if (!keys.some((key) => edited.has(key))) continue;
        for (const key of keys) edited.add(key);
    }
}

/**
 * Select the settings of a save: each one that differs from its stored value,
 * each unclear one, and the settings linked to them. A missing setting keeps
 * its stored value. A setting is unclear when a failed request can have stored
 * it, so the save repeats it also after the admin restored it.
 */
export function settingsToSend(
    saved: SystemSettings,
    form: SystemSettings,
    unclear: ReadonlySet<SettingKey>,
): Partial<SystemSettings> {
    const isSent = (key: SettingKey) => {
        // The server alone decides whether TIDAL is connected.
        if (key === "tidalConnected") return false;
        if (form[key] !== saved[key]) return true;
        // An empty secret cannot undo the stored one. It would only remove a
        // key that comes from the .env file.
        return unclear.has(key) && !(SECRET_KEYS.has(key) && !form[key]);
    };
    const keys = Object.keys(form) as SettingKey[];
    const sent = new Set(keys.filter(isSent));
    addLinkedSettings(sent, form);
    return Object.fromEntries(
        keys.filter((key) => sent.has(key)).map((key) => [key, form[key]]),
    );
}

/** Drop the edits that a save stored. An edit made during the save stays. */
export function editsAfterSave(
    edits: Partial<SystemSettings>,
    before: Partial<SystemSettings>,
): Partial<SystemSettings> {
    return Object.fromEntries(
        Object.entries(edits).filter(
            ([key, value]) => value !== before[key as SettingKey],
        ),
    );
}

/**
 * Read what the server stored on its own. Only the TIDAL sign-in reports a
 * connection, and the server has saved its account and country by then.
 */
export function storedBySignIn({
    tidalConnected,
    tidalUserId,
    tidalCountryCode,
}: Partial<SystemSettings>): Partial<SystemSettings> {
    if (!tidalConnected) return {};
    return {
        ...(tidalUserId && { tidalUserId }),
        ...(tidalCountryCode && { tidalCountryCode }),
    };
}
