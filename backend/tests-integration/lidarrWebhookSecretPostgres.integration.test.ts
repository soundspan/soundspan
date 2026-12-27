import crypto from "node:crypto";
import { Client } from "pg";
import { prisma } from "../src/utils/db";
import { decrypt, encrypt } from "../src/utils/encryption";
import { isV2Envelope } from "../src/utils/encryptedColumns";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

const mockAxios = { get: jest.fn(), post: jest.fn(), put: jest.fn() };
jest.mock("axios", () => ({ __esModule: true, default: mockAxios }));
jest.mock("../src/utils/logger", () => {
    const log = {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    };
    return { logger: { ...log, child: () => log } };
});

import { setUpLidarrWebhook } from "../src/services/lidarr/lidarrWebhookSetup";

const integrationUrl = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres =
    integrationUrl && databaseName ? describe : describe.skip;
const LOCK_WAIT_MS = 5_000;

async function storedSecret(): Promise<string | null> {
    const row = await prisma.systemSettings.findUniqueOrThrow({
        where: { id: "default" },
    });
    return row.lidarrWebhookSecret;
}

async function seed(lidarrWebhookSecret: string | null) {
    await prisma.systemSettings.deleteMany();
    await prisma.systemSettings.create({
        data: {
            id: "default",
            lidarrEnabled: true,
            lidarrUrl: "http://first:8686",
            lidarrApiKey: encrypt("key"),
            lidarrWebhookSecret,
        },
    });
}

/** An encrypted value whose integrity check fails. */
function damagedSecret(): string {
    const damaged = encrypt("old").replace(/.$/, (last) =>
        last === "0" ? "1" : "0",
    );
    expect(() => decrypt(damaged)).toThrow();
    return damaged;
}

/** Encrypt as Lidify did: AES-256-CBC with the first 32 characters of the key. */
function lidifySecret(secret: string, key: string): string {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv("aes-256-cbc", key.slice(0, 32), iv);
    const encrypted = Buffer.concat([cipher.update(secret), cipher.final()]);
    return `${iv.toString("hex")}:${encrypted.toString("hex")}`;
}

/** The address and the secret of each webhook that Lidarr received. */
function sentToLidarr() {
    return mockAxios.post.mock.calls.map(([url, webhook]) => ({
        host: new URL(url).hostname,
        secret: webhook.fields.find(
            ({ name }: { name: string }) => name === "headers",
        ).value[0].value,
    }));
}

/** Wait until another connection is blocked by the open transaction. */
async function waitForBlockedUpdate(client: Client) {
    const deadline = Date.now() + LOCK_WAIT_MS;
    while (Date.now() < deadline) {
        const { rows } = await client.query(
            `SELECT 1 FROM pg_stat_activity
             WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
        );
        if (rows.length > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("The setup never waited for the competing save");
}

describeWithPostgres("Lidarr webhook secret on PostgreSQL", () => {
    let admin: Client;
    let competitor: Client;

    beforeAll(async () => {
        admin = await createScaleDatabase(integrationUrl!, databaseName!);
        await applyScaleMigrations(process.env.DATABASE_URL!);
        competitor = new Client({ connectionString: process.env.DATABASE_URL });
        await competitor.connect();
    }, 150_000);

    afterAll(async () => {
        await competitor?.end();
        await prisma.$disconnect();
        if (admin) await dropScaleDatabase(admin, databaseName!);
    });

    beforeEach(() => {
        jest.clearAllMocks();
        mockAxios.get.mockResolvedValue({ data: [] });
        mockAxios.post.mockResolvedValue({ data: {} });
    });

    it("stores one encrypted secret and sends the same one every time", async () => {
        await seed(null);
        await Promise.all([setUpLidarrWebhook(), setUpLidarrWebhook()]);

        const stored = await storedSecret();
        expect(isV2Envelope(stored!)).toBe(true);
        const secret = decrypt(stored!);
        expect(secret).toMatch(/^[0-9a-f]{64}$/);
        expect(sentToLidarr()).toEqual([
            { host: "first", secret },
            { host: "first", secret },
        ]);
    });

    it("keeps a secret from Lidify when the encryption key is the same", async () => {
        const key = process.env.SETTINGS_ENCRYPTION_KEY!;
        await seed(lidifySecret("from-lidify", key));
        await setUpLidarrWebhook();

        expect(sentToLidarr()).toEqual([
            { host: "first", secret: "from-lidify" },
        ]);
    });

    it("replaces a secret from Lidify when the encryption key changed", async () => {
        await seed(lidifySecret("from-lidify", "another-key-".repeat(3)));
        await setUpLidarrWebhook();

        const [{ secret }] = sentToLidarr();
        expect(secret).toMatch(/^[0-9a-f]{64}$/);
        expect(decrypt((await storedSecret())!)).toBe(secret);
    });

    it.each([
        ["no secret", () => null],
        ["a secret that cannot be decrypted", damagedSecret],
    ])("keeps a competing save that starts from %s", async (_case, initial) => {
        await seed(initial());
        await competitor.query("BEGIN");
        await competitor.query(
            `UPDATE "SystemSettings"
             SET "lidarrUrl" = $1, "lidarrWebhookSecret" = $2
             WHERE id = 'default'`,
            ["http://moved:8686", encrypt("chosen")],
        );
        const setup = setUpLidarrWebhook();
        try {
            await waitForBlockedUpdate(competitor);
        } finally {
            await competitor.query("COMMIT");
        }
        await setup;

        expect(decrypt((await storedSecret())!)).toBe("chosen");
        expect(sentToLidarr()).toEqual([{ host: "moved", secret: "chosen" }]);
    });
});
