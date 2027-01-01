import crypto from "node:crypto";
import axios from "axios";
import { z } from "zod";
import { config } from "../../config";
import { BRAND_NAME, BRAND_SLUG } from "../../config/brand";
import { prisma } from "../../utils/db";
import { decrypt, encrypt } from "../../utils/encryption";
import { logger } from "../../utils/logger";
import { invalidateSystemSettingsCache } from "../../utils/systemSettings";
import { withTimeout } from "../../utils/withTimeout";

const log = logger.child("LidarrWebhook");
const REQUEST_TIMEOUT_MS = 10_000;
// The web app gives up on a save after 15 seconds.
const RESPONSE_WAIT_MS = 5_000;
const MAX_SYNC_ROUNDS = 3;
const SECRET_BYTES = 32;
const SECRET_MAX_LENGTH = 1_024;
const SECRET_HEADER = "x-webhook-secret";

// Lidarr leaves out the value of an empty field.
const fieldSchema = z.looseObject({
    name: z.string(),
    value: z.unknown().optional(),
});
const notificationSchema = z.looseObject({
    id: z.number(),
    name: z.string().nullish(),
    implementation: z.string().nullish(),
    fields: z.array(fieldSchema).nullish(),
});
const headersSchema = z
    .array(z.object({ key: z.string(), value: z.string() }))
    .catch([]);

type LidarrNotification = z.infer<typeof notificationSchema>;
type WebhookHeader = z.infer<typeof headersSchema>[number];

/** Where Lidarr answers, and the key that signs soundspan in there. */
interface LidarrConnection {
    url: string;
    apiKey: string;
}

interface WebhookTarget extends LidarrConnection {
    secret: string | null;
}

function readField(notification: LidarrNotification, name: string): unknown {
    return notification.fields?.find((field) => field.name === name)?.value;
}

/** Recognize a webhook that belongs to soundspan by its name or its address. */
function isSoundspanWebhook(notification: LidarrNotification): boolean {
    if (notification.implementation !== "Webhook") return false;
    if (notification.name?.toLowerCase() === BRAND_NAME.toLowerCase())
        return true;
    const url = readField(notification, "url");
    return (
        typeof url === "string" &&
        (url.includes("webhooks/lidarr") || url.includes(BRAND_SLUG))
    );
}

/** Keep headers that the admin added in Lidarr, and set the secret once. */
function buildHeaders(
    existing: LidarrNotification | undefined,
    secret: string | null,
): WebhookHeader[] {
    const headers = headersSchema.parse(
        existing && readField(existing, "headers"),
    );
    if (!secret) return headers;
    return [
        ...headers.filter(({ key }) => key.toLowerCase() !== SECRET_HEADER),
        { key: SECRET_HEADER, value: secret },
    ];
}

function buildWebhook(headers: WebhookHeader[]) {
    return {
        onGrab: true,
        onReleaseImport: true,
        onAlbumDownload: true,
        onDownloadFailure: true,
        onImportFailure: true,
        onAlbumDelete: true,
        onRename: true,
        onHealthIssue: false,
        onApplicationUpdate: false,
        supportsOnGrab: true,
        supportsOnReleaseImport: true,
        supportsOnAlbumDownload: true,
        supportsOnDownloadFailure: true,
        supportsOnImportFailure: true,
        supportsOnAlbumDelete: true,
        supportsOnRename: true,
        supportsOnHealthIssue: true,
        supportsOnApplicationUpdate: true,
        includeHealthWarnings: false,
        name: BRAND_NAME,
        implementation: "Webhook",
        implementationName: "Webhook",
        configContract: "WebhookSettings",
        infoLink: "https://wiki.servarr.com/lidarr/supported#webhook",
        tags: [],
        fields: [
            {
                name: "url",
                value: `${config.soundspanCallbackUrl}/api/webhooks/lidarr`,
            },
            { name: "method", value: 1 }, // 1 = POST
            { name: "username", value: "" },
            { name: "password", value: "" },
            { name: "headers", value: headers },
        ],
    };
}

async function readSettings() {
    return prisma.systemSettings.findUnique({
        where: { id: "default" },
        select: {
            lidarrEnabled: true,
            lidarrUrl: true,
            lidarrApiKey: true,
            lidarrWebhookSecret: true,
        },
    });
}

function decryptStored(stored: string | null | undefined): string | null {
    if (!stored) return null;
    try {
        return decrypt(stored);
    } catch {
        log.warn("A stored Lidarr credential cannot be decrypted");
        return null;
    }
}

/** Check that Lidarr can send a secret unchanged: ASCII, no outer spaces, not too long. */
export function isSendableSecret(secret: string): boolean {
    return (
        secret.length <= SECRET_MAX_LENGTH &&
        secret === secret.trim() &&
        /^[\x20-\x7e]+$/.test(secret)
    );
}

function readSecret(stored: string | null | undefined): string | null {
    const secret = decryptStored(stored);
    return secret && isSendableSecret(secret) ? secret : null;
}

/**
 * Store a random secret if none is usable. Installs that accept calls without a
 * secret keep doing so: their Lidarr may be too old to send one.
 */
async function createMissingSecret(): Promise<void> {
    const settings = await readSettings();
    if (!settings?.lidarrEnabled) return;
    const stored = settings.lidarrWebhookSecret;
    if (readSecret(stored) || config.webhooks.lidarrAllowUnauthenticated)
        return;

    const created = crypto.randomBytes(SECRET_BYTES).toString("hex");
    // Never replace a secret that another save stored in the meantime.
    await prisma.systemSettings.updateMany({
        where: { id: "default", lidarrWebhookSecret: stored },
        data: { lidarrWebhookSecret: encrypt(created) },
    });
    invalidateSystemSettingsCache();
}

async function findWebhook({
    url,
    apiKey,
}: LidarrConnection): Promise<LidarrNotification | undefined> {
    const response = await axios.get(`${url}/api/v1/notification`, {
        headers: { "X-Api-Key": apiKey },
        timeout: REQUEST_TIMEOUT_MS,
    });
    return z
        .array(notificationSchema)
        .parse(response.data)
        .find(isSoundspanWebhook);
}

/**
 * Create or replace the webhook. `forceSave` skips Lidarr's test call for an
 * update only. A new webhook is refused unless soundspan accepts that call, so
 * the secret must be stored before this runs.
 */
async function saveWebhook(
    { url, apiKey }: LidarrConnection,
    existing: LidarrNotification | undefined,
    secret: string | null,
): Promise<unknown> {
    const webhook = buildWebhook(buildHeaders(existing, secret));
    const request = {
        headers: { "X-Api-Key": apiKey },
        timeout: REQUEST_TIMEOUT_MS,
    };
    const endpoint = `${url}/api/v1/notification`;
    const response = existing
        ? await axios.put(
              `${endpoint}/${existing.id}?forceSave=true`,
              { ...existing, ...webhook },
              request,
          )
        : await axios.post(`${endpoint}?forceSave=true`, webhook, request);
    return response.data;
}

/** Lidarr versions before 2.9.4 drop the headers of an update without an error. */
function dropsHeaders(saved: unknown): boolean {
    const parsed = notificationSchema.safeParse(saved);
    const fields = parsed.data?.fields;
    return !!fields && !fields.some(({ name }) => name === "headers");
}

/** Describe a failure without Lidarr's reply, which can repeat the secret. */
function failureDetails(cause: unknown) {
    const { name, code, response } = (cause ?? {}) as {
        name?: string;
        code?: string;
        response?: { status?: number };
    };
    return { name, code, status: response?.status };
}

/** Read address, key and secret at once: a secret must not go to an earlier address. */
async function readTarget(): Promise<WebhookTarget | null> {
    const settings = await readSettings();
    const apiKey = decryptStored(settings?.lidarrApiKey);
    if (!settings?.lidarrEnabled || !settings.lidarrUrl || !apiKey) return null;
    return {
        url: settings.lidarrUrl,
        apiKey,
        secret: readSecret(settings.lidarrWebhookSecret),
    };
}

async function sendWebhook(target: WebhookTarget): Promise<void> {
    const existing = await findWebhook(target);
    const saved = await saveWebhook(target, existing, target.secret);
    log.debug(existing ? "Webhook updated" : "Webhook created");
    if (target.secret && dropsHeaders(saved)) {
        log.warn(
            "This Lidarr version cannot send the webhook secret, so its calls are rejected. Update Lidarr to 2.9.4 or later, then save the admin settings without other changes.",
        );
    }
}

/**
 * Send the webhook until it matches the saved settings. Another replica can save
 * and finish while this one waits for Lidarr, and this write would then put back
 * the old secret.
 */
async function syncWebhook(): Promise<void> {
    await createMissingSecret();
    let target = await readTarget();
    for (let round = 0; target && round < MAX_SYNC_ROUNDS; round += 1) {
        await sendWebhook(target);
        const latest = await readTarget();
        if (latest?.url === target.url && latest.secret === target.secret)
            return;
        target = latest;
    }
    if (target) throw new Error("The Lidarr settings kept changing");
}

let lastSetup: Promise<void> = Promise.resolve();

/**
 * Create or update the soundspan webhook in Lidarr from the saved settings, so
 * that its calls pass the secret check of `POST /api/webhooks/lidarr`. Setups
 * run one after the other: the last one sends the newest settings. A failure is
 * logged and never thrown, because the settings are saved and the next save
 * tries again. A slow Lidarr finishes after the admin gets the reply.
 */
export async function setUpLidarrWebhook(): Promise<void> {
    lastSetup = lastSetup.then(syncWebhook).catch((error: unknown) => {
        log.error(
            "Webhook setup failed. Check that Lidarr is 2.9.4 or later and can reach SOUNDSPAN_CALLBACK_URL, then save the admin settings without other changes.",
            failureDetails(error),
        );
    });
    await withTimeout(
        () => lastSetup,
        RESPONSE_WAIT_MS,
        "Lidarr webhook setup",
        log,
    );
}
