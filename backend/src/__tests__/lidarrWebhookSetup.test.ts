/**
 * Contract between the Lidarr webhook that a settings save creates and the
 * endpoint that receives its calls: Lidarr must be able to sign in with what
 * soundspan gave it.
 */

export {};

type StoredSettings = Record<string, unknown>;
type LidarrField = { name: string; value: unknown };
type LidarrWebhook = Record<string, unknown> & { fields: LidarrField[] };

let mockStored: StoredSettings | null = null;
const mockAxios = { get: jest.fn(), post: jest.fn(), put: jest.fn() };
const mockPass = (_req: unknown, _res: unknown, next: () => void) => next();

jest.mock("axios", () => ({ __esModule: true, default: mockAxios }));
jest.mock("../middleware/auth", () => ({
    requireAuth: (req: { user?: unknown }, _res: unknown, next: () => void) => {
        req.user = { id: "admin-1", role: "admin" };
        next();
    },
    requireAdmin: mockPass,
}));
jest.mock("../middleware/rateLimiter", () => ({ webhookLimiter: mockPass }));
jest.mock("../utils/db", () => ({
    prisma: {
        systemSettings: {
            findUnique: jest.fn(async () => mockStored),
            updateMany: jest.fn(
                async ({ where, data }: Record<string, StoredSettings>) => {
                    const matches =
                        (mockStored?.lidarrWebhookSecret ?? null) ===
                        where.lidarrWebhookSecret;
                    if (matches) mockStored = { ...mockStored, ...data };
                    return { count: matches ? 1 : 0 };
                },
            ),
            upsert: jest.fn(
                async ({ create, update }: Record<string, StoredSettings>) => {
                    mockStored = mockStored
                        ? { ...mockStored, ...update }
                        : { lidarrWebhookSecret: null, ...create };
                    return mockStored;
                },
            ),
        },
    },
}));
jest.mock("../utils/envWriter", () => ({
    EnvFileSyncSkippedError: class extends Error {},
    writeEnvFile: jest.fn(),
}));
jest.mock("../utils/encryption", () => ({
    encrypt: (value: string) => `enc:${value}`,
    encryptField: (value: string) => `enc:${value}`,
    decrypt: (value: string) => {
        if (!value.startsWith("enc:")) throw new Error("wrong key");
        return value.slice(4);
    },
}));
jest.mock("../services/listenTogetherResolution", () => ({
    invalidateUserProviderProfileCache: jest.fn(),
}));
jest.mock("../services/lastfm", () => ({
    lastFmService: { refreshApiKey: jest.fn(), forgetRefusal: jest.fn() },
}));
jest.mock("../services/tidal", () => ({ tidalService: {} }));
jest.mock("../services/tidalCredentials", () => ({
    resetSharedTidalSession: jest.fn(),
}));
jest.mock("../services/tidalStreaming", () => ({
    tidalStreamingService: { clearAccessCache: jest.fn() },
}));
jest.mock("../services/soulseek/slskSession", () => ({
    testSoulseekCredentials: jest.fn(),
}));
jest.mock("../services/notificationService", () => ({
    notificationService: { notifySystem: jest.fn() },
}));
jest.mock("../utils/redis", () => ({ redisClient: {} }));
jest.mock("../workers/queues", () => ({
    scanQueue: { add: jest.fn() },
    schedulerQueue: { add: jest.fn(), getJob: jest.fn() },
}));
jest.mock("../services/simpleDownloadManager", () => ({
    simpleDownloadManager: {},
}));
jest.mock("../services/backup/restoreLock", () => ({}));
jest.mock("../services/backup/restoreUploads", () => ({}));
const mockConfig = {
    soundspanCallbackUrl: "http://backend:3006",
    webhooks: { lidarrAllowUnauthenticated: false },
};
jest.mock("../config", () => ({ config: mockConfig }));
const mockLog = jest.fn();
jest.mock("../utils/logger", () => {
    const logger = {
        debug: mockLog,
        info: mockLog,
        warn: mockLog,
        error: mockLog,
        child: () => logger,
    };
    return { logger };
});

import express from "express";
import request from "supertest";
import { invalidateSystemSettingsCache } from "../utils/systemSettings";
import onboardingRouter from "../routes/onboarding";
import { setUpLidarrWebhook } from "../services/lidarr/lidarrWebhookSetup";
import systemSettingsRouter from "../routes/systemSettings";
import webhooksRouter from "../routes/webhooks";

const app = express();
app.use(express.json());
app.use("/api/onboarding", onboardingRouter);
app.use("/api/system-settings", systemSettingsRouter);
app.use("/api/webhooks", webhooksRouter);

const lidarrForm = {
    lidarrEnabled: true,
    lidarrUrl: "http://lidarr:8686",
    lidarrApiKey: "lidarr-key",
};

async function save(body: StoredSettings) {
    const response = await request(app).post("/api/system-settings").send(body);
    expect(response.status).toBe(200);
    return response;
}

/** The webhook that soundspan last sent to Lidarr. */
function sentWebhook(): LidarrWebhook {
    const call = mockAxios.put.mock.lastCall ?? mockAxios.post.mock.lastCall;
    return call![1];
}

function sentHeaders(webhook = sentWebhook()) {
    const field = webhook.fields.find(({ name }) => name === "headers");
    return field!.value as { key: string; value: string }[];
}

/** Calls soundspan with the headers that Lidarr takes from its webhook. */
function deliver(webhook = sentWebhook()) {
    const call = request(app).post("/api/webhooks/lidarr");
    for (const { key, value } of sentHeaders(webhook)) call.set(key, value);
    return call.send({ eventType: "Test" });
}

/** Lidarr refuses a new webhook when its test call fails, despite `forceSave`. */
async function createInLidarr(_url: string, webhook: LidarrWebhook) {
    if ((await deliver(webhook)).status !== 200)
        throw new Error("Lidarr refused the webhook");
    return { data: { id: 7, ...webhook } };
}

/** Lets Lidarr answer with a soundspan webhook that has these headers. */
function lidarrHasWebhook(headers: { key: string; value: string }[]) {
    mockAxios.get.mockResolvedValue({
        data: [
            {
                id: 7,
                implementation: "Webhook",
                name: "Soundspan",
                fields: [{ name: "headers", value: headers }],
            },
        ],
    });
}

const loggedText = () => JSON.stringify(mockLog.mock.calls);

describe("Lidarr webhook setup", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        invalidateSystemSettingsCache();
        mockStored = null;
        mockConfig.webhooks.lidarrAllowUnauthenticated = false;
        mockAxios.get.mockResolvedValue({ data: [] });
        mockAxios.post.mockImplementation(createInLidarr);
        mockAxios.put.mockResolvedValue({ data: {} });
    });

    it("creates a webhook whose calls soundspan accepts on a new install", async () => {
        await save(lidarrForm);

        expect(loggedText()).toContain("Webhook created");
        expect((await deliver()).status).toBe(200);
        const [{ key, value }] = sentHeaders();
        expect(key).toBe("x-webhook-secret");
        expect(value).toMatch(/^[0-9a-f]{64}$/);
        expect(mockStored?.lidarrWebhookSecret).toBe(`enc:${value}`);
    });

    it("still rejects calls without the created secret", async () => {
        await save(lidarrForm);

        const response = await request(app)
            .post("/api/webhooks/lidarr")
            .send({ eventType: "Test" });
        expect(response.status).toBe(401);
    });

    it("creates a working webhook from the setup wizard", async () => {
        mockAxios.get
            .mockResolvedValueOnce({ status: 200, data: {} })
            .mockResolvedValueOnce({ data: [] });
        const response = await request(app)
            .post("/api/onboarding/lidarr")
            .send({ enabled: true, url: "http://lidarr:8686", apiKey: "key" });

        expect(response.body).toMatchObject({ success: true, tested: true });
        expect((await deliver()).status).toBe(200);
    });

    it("leaves Lidarr alone when the setup wizard cannot reach it", async () => {
        mockAxios.get.mockRejectedValue(new Error("offline"));
        const response = await request(app)
            .post("/api/onboarding/lidarr")
            .send({ enabled: true, url: "http://lidarr:8686", apiKey: "key" });

        expect(response.body).toMatchObject({ success: true, tested: false });
        expect(mockAxios.get).toHaveBeenCalledTimes(1);
        expect(mockAxios.post).not.toHaveBeenCalled();
    });

    it("keeps a secret that the admin set, and sends it to Lidarr", async () => {
        await save({ ...lidarrForm, lidarrWebhookSecret: "chosen" });
        lidarrHasWebhook(sentHeaders());
        await save(lidarrForm);

        expect(mockStored?.lidarrWebhookSecret).toBe("enc:chosen");
        expect(sentHeaders()).toEqual([
            { key: "x-webhook-secret", value: "chosen" },
        ]);
        expect((await deliver()).status).toBe(200);
    });

    it("replaces an old secret and keeps the other headers in Lidarr", async () => {
        lidarrHasWebhook([
            { key: "X-Webhook-Secret", value: "old" },
            { key: "X-Proxy", value: "keep" },
        ]);
        await save({ ...lidarrForm, lidarrWebhookSecret: "chosen" });

        expect(sentHeaders()).toEqual([
            { key: "X-Proxy", value: "keep" },
            { key: "x-webhook-secret", value: "chosen" },
        ]);
    });

    it("sends one secret when two saves run at once", async () => {
        await save({ ...lidarrForm, lidarrEnabled: false });
        await Promise.all([save(lidarrForm), save(lidarrForm)]);

        const secrets = mockAxios.post.mock.calls.map(
            ([, webhook]) => sentHeaders(webhook)[0].value,
        );
        expect(secrets).toHaveLength(2);
        expect(secrets[0]).toBe(secrets[1]);
    });

    it("ends with the newest secret when a slow save overlaps it", async () => {
        lidarrHasWebhook([]);
        let finishFirst!: (reply: unknown) => void;
        const started = new Promise<void>((resolve) => {
            mockAxios.put.mockImplementationOnce(() => {
                resolve();
                return new Promise((finish) => (finishFirst = finish));
            });
        });
        const first = save({ ...lidarrForm, lidarrWebhookSecret: "first" });
        await started;
        const second = save({
            ...lidarrForm,
            lidarrUrl: "http://moved:8686",
            lidarrWebhookSecret: "second",
        });
        while (mockStored?.lidarrWebhookSecret !== "enc:second")
            await new Promise(setImmediate);
        expect(mockAxios.put).toHaveBeenCalledTimes(1);
        finishFirst({ data: {} });
        await Promise.all([first, second]);

        const sent = mockAxios.put.mock.calls.map(([url, webhook]) => [
            new URL(url).hostname,
            sentHeaders(webhook)[0].value,
        ]);
        expect(sent).toEqual([
            ["lidarr", "first"],
            ["moved", "second"],
        ]);
    });

    it("accepts a secret that another replica stored a moment ago", async () => {
        mockStored = { id: "default", ...lidarrForm, lidarrApiKey: "enc:key" };
        await request(app).post("/api/webhooks/lidarr").send({});
        mockStored = { ...mockStored, lidarrWebhookSecret: "enc:fresh" };

        const call = (secret: string) =>
            request(app)
                .post("/api/webhooks/lidarr")
                .set("x-webhook-secret", secret)
                .send({ eventType: "Test" });
        expect((await call("fresh")).status).toBe(200);
        expect((await call("wrong")).status).toBe(401);
    });

    it.each([
        ["cannot be decrypted", "other-key"],
        ["has outer spaces", "enc: chosen "],
        ["has a line break", "enc:first\nsecond"],
    ])("replaces a stored secret that %s", async (_case, stored) => {
        mockStored = { id: "default", lidarrWebhookSecret: stored };
        await save(lidarrForm);

        expect(sentHeaders()[0].value).toMatch(/^[0-9a-f]{64}$/);
        expect((await deliver()).status).toBe(200);
    });

    it.each([
        ["sets", "chosen", /^chosen$/],
        ["clears", null, /^[0-9a-f]{64}$/],
    ])(
        "updates Lidarr when a client only %s the secret",
        async (_case, secret, expected) => {
            await save({ ...lidarrForm, lidarrWebhookSecret: "old" });
            lidarrHasWebhook(sentHeaders());
            await save({ lidarrWebhookSecret: secret });

            expect(mockAxios.put).toHaveBeenCalledTimes(1);
            expect(sentHeaders()[0].value).toMatch(expected);
            expect((await deliver()).status).toBe(200);
        },
    );

    it("sets up the webhook when a client only turns Lidarr on", async () => {
        await save({ ...lidarrForm, lidarrEnabled: false });
        await save({ lidarrEnabled: true });

        expect((await deliver()).status).toBe(200);
    });

    it("sets up nothing while Lidarr is off", async () => {
        await save({ ...lidarrForm, lidarrEnabled: false });
        await save({ lidarrWebhookSecret: null });

        expect(mockAxios.get).not.toHaveBeenCalled();
        expect(mockStored?.lidarrWebhookSecret).toBeNull();
    });

    it("sends a secret only to the address that was saved with it", async () => {
        mockStored = { lidarrEnabled: true, lidarrWebhookSecret: null };
        const { updateMany } = jest.requireMock("../utils/db").prisma
            .systemSettings as { updateMany: jest.Mock };
        // Another admin moves Lidarr while this save creates its secret.
        updateMany.mockImplementationOnce(async () => {
            mockStored = {
                ...mockStored,
                lidarrUrl: "http://moved:8686",
                lidarrWebhookSecret: "enc:moved-secret",
            };
            return { count: 0 };
        });
        await save(lidarrForm);

        expect(mockAxios.post).toHaveBeenCalledTimes(1);
        expect(mockAxios.post.mock.calls[0][0]).toContain("http://moved:8686");
        expect(sentHeaders()[0].value).toBe("moved-secret");
    });

    it.each([
        ["a line break", "first\nsecond"],
        ["other alphabets", "sécond"],
        ["too many characters", "second".repeat(200)],
    ])("refuses a secret with %s", async (_case, secret) => {
        const response = await request(app)
            .post("/api/system-settings")
            .send({ ...lidarrForm, lidarrWebhookSecret: secret });

        expect(response.status).toBe(400);
        expect(mockStored).toBeNull();
        expect(JSON.stringify(response.body)).not.toContain("cond");
    });

    it("confirms the save while a slow Lidarr still answers", async () => {
        mockStored = {
            ...lidarrForm,
            lidarrApiKey: "enc:key",
            lidarrWebhookSecret: "enc:chosen",
        };
        let answer!: (reply: unknown) => void;
        mockAxios.get.mockReturnValue(
            new Promise((resolve) => (answer = resolve)),
        );
        jest.useFakeTimers();
        try {
            const setup = setUpLidarrWebhook();
            await jest.advanceTimersByTimeAsync(5_000);
            await setup;
        } finally {
            jest.useRealTimers();
        }
        expect(mockAxios.post).not.toHaveBeenCalled();

        answer({ data: [] });
        await setUpLidarrWebhook();
        expect(mockAxios.post).toHaveBeenCalledTimes(2);
    });

    it("trims a secret that the admin sends", async () => {
        await save({ ...lidarrForm, lidarrWebhookSecret: " chosen " });

        expect(mockStored?.lidarrWebhookSecret).toBe("enc:chosen");
    });

    it("creates no secret while calls without one are allowed", async () => {
        mockConfig.webhooks.lidarrAllowUnauthenticated = true;
        await save(lidarrForm);

        expect(sentHeaders()).toEqual([]);
        expect(mockStored?.lidarrWebhookSecret).toBeNull();
        expect((await deliver()).status).toBe(200);
    });

    it("warns when Lidarr is too old to send the secret", async () => {
        lidarrHasWebhook([]);
        mockAxios.put.mockResolvedValue({
            data: { id: 7, fields: [{ name: "url" }, { name: "password" }] },
        });
        await save(lidarrForm);

        expect(loggedText()).toContain("cannot send the webhook secret");
    });

    it("never returns or logs the secret, also when Lidarr repeats it", async () => {
        mockAxios.post.mockRejectedValue(
            Object.assign(new Error("Request failed"), {
                response: { status: 400, data: [{ attemptedValue: "chosen" }] },
                config: { data: "chosen" },
            }),
        );
        const saved = await save({
            ...lidarrForm,
            lidarrWebhookSecret: "chosen",
        });
        const loaded = await request(app).get("/api/system-settings");

        expect(loaded.body.lidarrApiKey).toBe("lidarr-key");
        expect(loaded.body).not.toHaveProperty("lidarrWebhookSecret");
        expect(JSON.stringify(saved.body)).not.toContain("chosen");
        expect(loggedText()).toContain('"status":400');
        expect(loggedText()).not.toContain("chosen");
    });
});
