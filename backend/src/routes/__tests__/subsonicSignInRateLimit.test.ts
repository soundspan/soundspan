process.env.SETTINGS_ENCRYPTION_KEY =
    process.env.SETTINGS_ENCRYPTION_KEY ||
    "subsonic-limit-test-pepper-1234567890123456";

import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express, { type Request, type Response } from "express";
import request from "supertest";
import { encrypt } from "../../utils/encryption";

const findUser = jest.fn();
const findApiKey = jest.fn();
const findAppPasswords = jest.fn();
const comparePassword = jest.fn();

jest.mock("../../utils/db", () => ({
    prisma: {
        user: { findUnique: (...args: unknown[]) => findUser(...args) },
        appPassword: {
            findMany: () => findAppPasswords(),
            update: jest.fn().mockResolvedValue({}),
        },
        apiKey: {
            findUnique: (...args: unknown[]) => findApiKey(...args),
            update: jest.fn().mockResolvedValue({}),
        },
    },
}));

jest.mock("bcrypt", () => ({
    __esModule: true,
    default: { compare: (...args: unknown[]) => comparePassword(...args) },
}));

const runDummyBcrypt = jest.fn();
jest.mock("../../utils/dummyCredential", () => ({
    runDummyBcrypt: () => runDummyBcrypt(),
}));

// An unavailable Redis selects the in-process fallback of the real store.
jest.mock("../../utils/redis", () => ({
    redisClient: { isReady: false, sendCommand: jest.fn() },
}));

jest.mock("../../utils/logger", () => {
    const logger = {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        child: jest.fn(),
    };
    logger.child.mockReturnValue(logger);
    return { logger };
});

jest.mock("../../workers/queues", () => ({ scanQueue: {} }));
jest.mock("../../services/audioStreaming", () => ({
    AudioStreamingService: jest.fn(),
}));
jest.mock("../../services/federationStreamProxy", () => ({
    proxyFederatedTrackStream: jest.fn(),
}));
jest.mock("../../services/federationCoverProxy", () => ({
    proxyFederatedCover: jest.fn(),
}));
jest.mock("../../config", () => ({
    config: {
        subsonicTraceLogs: false,
        music: {
            musicPath: "/music",
            transcodeCachePath: "/tmp/soundspan-cache",
            transcodeCacheMaxGb: 1,
        },
    },
}));

// Playback that never ends on its own, so that a test can abort it.
jest.mock("../subsonic/mediaRetrieval", () => ({
    ...jest.requireActual("../subsonic/mediaRetrieval"),
    handleStream: (_req: Request, res: Response) => {
        res.status(200).type("audio/mpeg").write("audio");
    },
}));

import subsonicRouter from "../subsonic";

const ACCOUNT_LIMIT = 30;
const ADDRESS_LIMIT = 150;
const WRONG_CREDENTIALS = 40;
const BLOCKED = 0;
const BLOCKED_MESSAGE =
    "Too many failed sign-in attempts. Try again in 15 minutes.";

type Params = Record<string, string>;
type Envelope = {
    status: string;
    error?: { code: number; message: string };
};

const rightPassword = { u: "alice", p: "correct-password" };
const wrongPassword = { u: "alice", p: "wrong-password" };

let server: Server;
let addressCount = 0;
let address = "";

function withProtocol(params: Params): Params {
    return { v: "1.16.1", c: "limit-test", f: "json", ...params };
}

function get(path: string, params: Params, from = address) {
    return request(server)
        .get(`/rest${path}`)
        .set("X-Forwarded-For", from)
        .query(withProtocol(params));
}

function envelopeOf(response: { body: unknown }): Envelope {
    return (response.body as Record<string, Envelope>)["subsonic-response"]!;
}

async function signIn(params: Params, from = address): Promise<Envelope> {
    const response = await get("/ping", params, from).expect(200);
    return envelopeOf(response);
}

async function failSignIns(count: number, params: Params): Promise<void> {
    for (let attempt = 1; attempt <= count; attempt += 1) {
        const { error } = await signIn(params);
        expect(error?.code).toBe(WRONG_CREDENTIALS);
    }
}

/** Waits until a mock has run, and until the code after it has continued. */
async function untilCalls(mock: jest.Mock, count: number): Promise<void> {
    const deadline = Date.now() + 3_000;
    while (mock.mock.calls.length < count) {
        if (Date.now() > deadline) throw new Error("The mock did not run");
        await new Promise((resolve) => setImmediate(resolve));
    }
    await new Promise((resolve) => setImmediate(resolve));
}

function abortStream(): Promise<void> {
    const { port } = server.address() as AddressInfo;
    const query = new URLSearchParams(withProtocol(rightPassword));
    return new Promise((resolve, reject) => {
        const stream = http.get({
            port,
            path: `/rest/stream?${query}`,
            headers: { "X-Forwarded-For": address },
        });
        stream.once("error", reject);
        stream.once("response", (response) => {
            response.once("data", () => {
                response.once("close", resolve);
                response.on("error", () => undefined);
                response.destroy();
            });
        });
    });
}

describe("Subsonic sign-in rate limit", () => {
    beforeAll((done) => {
        const app = express();
        app.set("query parser", "extended");
        app.set("trust proxy", true);
        app.use("/rest", express.urlencoded({ extended: false }));
        app.use("/rest", subsonicRouter);
        server = app.listen(0, "127.0.0.1", done);
    });

    afterAll((done) => {
        server.close(done);
        server.closeAllConnections();
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    beforeEach(() => {
        jest.clearAllMocks();
        // Each test signs in from its own address and so has its own budgets.
        addressCount += 1;
        address = `198.51.100.${addressCount}`;
        findUser.mockImplementation(
            async ({ where }: { where: { username: string } }) => ({
                id: `id-${where.username}`,
                username: where.username,
                role: "user",
                passwordHash: "stored-hash",
                subsonicPassword: null,
            }),
        );
        findApiKey.mockResolvedValue(null);
        findAppPasswords.mockResolvedValue([]);
        runDummyBcrypt.mockResolvedValue(undefined);
        comparePassword.mockImplementation(
            async (provided: string) => provided === "correct-password",
        );
    });

    it.each([
        ["a wrong password", wrongPassword, WRONG_CREDENTIALS],
        [
            "a wrong token",
            { u: "alice", t: "bad", s: "salt" },
            WRONG_CREDENTIALS,
        ],
        ["an unknown API key without a username", { apiKey: "guess" }, 44],
    ])("blocks an account after 30 failures with %s", async (...testCase) => {
        const [, params, code] = testCase;
        for (let attempt = 1; attempt <= ACCOUNT_LIMIT; attempt += 1) {
            expect((await signIn(params)).error?.code).toBe(code);
        }
        findUser.mockClear();
        findApiKey.mockClear();

        const response = await get("/ping", params).expect(200);

        expect(envelopeOf(response)).toMatchObject({
            status: "failed",
            error: { code: BLOCKED, message: BLOCKED_MESSAGE },
        });
        expect(Number(response.headers["retry-after"])).toBeGreaterThan(0);
        expect(findUser).not.toHaveBeenCalled();
        expect(findApiKey).not.toHaveBeenCalled();
    });

    it("reads the username of a form POST", async () => {
        await failSignIns(ACCOUNT_LIMIT, wrongPassword);
        const post = (params: Params) =>
            request(server)
                .post("/rest/ping")
                .set("X-Forwarded-For", address)
                .type("form")
                .send(withProtocol(params))
                .expect(200);

        const blocked = await post(wrongPassword);
        const other = await post({ ...rightPassword, u: "bob" });

        expect(envelopeOf(blocked).error?.code).toBe(BLOCKED);
        expect(envelopeOf(other).status).toBe("ok");
    });

    it("answers a blocked client in the format it asked for", async () => {
        await failSignIns(ACCOUNT_LIMIT, wrongPassword);

        const response = await get("/ping", { ...wrongPassword, f: "xml" });

        expect(response.status).toBe(200);
        expect(response.type).toBe("application/xml");
        expect(response.text).toContain(`message="${BLOCKED_MESSAGE}"`);
    });

    it("refuses the right password for the blocked account only", async () => {
        await failSignIns(ACCOUNT_LIMIT, wrongPassword);

        const blocked = await signIn(rightPassword);
        const otherAccount = await signIn({ ...rightPassword, u: "bob" });
        const otherAddress = await signIn(rightPassword, "192.0.2.1");

        expect(blocked.error?.code).toBe(BLOCKED);
        expect(otherAccount.status).toBe("ok");
        expect(otherAddress.status).toBe("ok");
    });

    it("does not give one API key a fresh budget for each username", async () => {
        for (let attempt = 1; attempt <= ACCOUNT_LIMIT; attempt += 1) {
            await signIn({ apiKey: "revoked", u: `user-${attempt}` });
        }

        const blocked = await signIn({ apiKey: "revoked", u: "another" });

        expect(blocked.error?.code).toBe(BLOCKED);
    });

    it("blocks an address that tries many usernames", async () => {
        for (let attempt = 1; attempt <= ADDRESS_LIMIT; attempt += 1) {
            const guess = { u: `user-${attempt}`, p: "wrong-password" };
            expect((await signIn(guess)).error?.code).toBe(WRONG_CREDENTIALS);
        }

        const blocked = await signIn({ ...rightPassword, u: "fresh" });
        const otherAddress = await signIn(rightPassword, "192.0.2.2");

        expect(blocked.error?.code).toBe(BLOCKED);
        expect(otherAddress.status).toBe("ok");
    });

    it.each([
        ["an unsupported endpoint", "/unknown", rightPassword, 70],
        ["a missing credential", "/ping", { u: "alice" }, 10],
        [
            "conflicting credentials",
            "/ping",
            { ...rightPassword, apiKey: "key" },
            43,
        ],
    ])("does not count %s", async (_name, path, params, code) => {
        for (let attempt = 0; attempt <= ACCOUNT_LIMIT; attempt += 1) {
            const response = await get(path, params).expect(200);
            expect(envelopeOf(response).error?.code).toBe(code);
        }

        expect((await signIn(rightPassword)).status).toBe("ok");
    });

    it("does not count a database failure as a wrong password", async () => {
        findUser.mockRejectedValue(new Error("database unavailable"));
        for (let attempt = 0; attempt <= ACCOUNT_LIMIT; attempt += 1) {
            await get("/ping", rightPassword).expect(500);
        }
        findUser.mockResolvedValue({
            id: "user-1",
            username: "alice",
            role: "user",
            passwordHash: "stored-hash",
            subsonicPassword: null,
        });

        expect((await signIn(rightPassword)).status).toBe("ok");
    });

    it("does not count playback that the listener aborts", async () => {
        for (let attempt = 0; attempt <= ACCOUNT_LIMIT; attempt += 1) {
            await abortStream();
        }

        expect((await signIn(rightPassword)).status).toBe("ok");
    });

    it("accepts more simultaneous requests than the failure limit", async () => {
        comparePassword.mockImplementation(async () => {
            await new Promise((resolve) => setTimeout(resolve, 100));
            return true;
        });
        const results = await Promise.all(
            Array.from({ length: ACCOUNT_LIMIT * 2 }, () =>
                signIn(rightPassword),
            ),
        );

        expect(results.every(({ status }) => status === "ok")).toBe(true);
    });

    it("answers only 30 of many simultaneous guesses", async () => {
        const results = await Promise.all(
            Array.from({ length: ADDRESS_LIMIT + 10 }, () =>
                signIn(wrongPassword),
            ),
        );
        const codes = results.map(({ error }) => error?.code);

        expect(codes.filter((code) => code === WRONG_CREDENTIALS)).toHaveLength(
            ACCOUNT_LIMIT,
        );
        expect(codes.filter((code) => code === BLOCKED)).toHaveLength(
            ADDRESS_LIMIT + 10 - ACCOUNT_LIMIT,
        );
        // One device with an old password must not block the whole address.
        expect((await signIn({ ...rightPassword, u: "bob" })).status).toBe(
            "ok",
        );
    });

    it("does not answer a right token before earlier guesses have failed", async () => {
        const secret = "subsonic-secret";
        const salt = "salt";
        // MD5 of secret + salt, as the Subsonic protocol defines it.
        const token = "6364402da1aa6bb7500cb5b392a031c6"; // gitleaks:allow — md5 test vector
        findUser.mockResolvedValue({
            id: "user-1",
            username: "alice",
            role: "user",
            passwordHash: null,
            subsonicPassword: encrypt(secret),
        });
        // A wrong token costs a hash that a right token does not need.
        let finishHashes = (): void => undefined;
        const hashes = new Promise<void>((resolve) => {
            finishHashes = resolve;
        });
        runDummyBcrypt.mockReturnValue(hashes);
        const wrongGuesses = Array.from({ length: ACCOUNT_LIMIT }, () =>
            signIn({ u: "alice", t: "bad", s: salt }),
        );
        await untilCalls(runDummyBcrypt, ACCOUNT_LIMIT);
        findUser.mockRejectedValueOnce(new Error("database unavailable"));
        const brokenCheck = get("/ping", { u: "alice", t: "x", s: salt });
        const brokenStatus = brokenCheck.then(({ status }) => status);
        await untilCalls(findUser, ACCOUNT_LIMIT + 1);

        const rightGuess = signIn({ u: "alice", t: token, s: salt });
        await untilCalls(findAppPasswords, ACCOUNT_LIMIT + 1);
        finishHashes();

        expect(await brokenStatus).toBe(500);
        const failures = await Promise.all(wrongGuesses);
        expect(
            failures.every(({ error }) => error?.code === WRONG_CREDENTIALS),
        ).toBe(true);
        expect((await rightGuess).error?.code).toBe(BLOCKED);
    });

    it("keeps separate budgets for long usernames", async () => {
        const start = "u".repeat(200);
        await failSignIns(ACCOUNT_LIMIT, { u: `${start}1`, p: "wrong" });

        const other = await signIn({ ...rightPassword, u: `${start}2` });

        expect(other.status).toBe("ok");
    });

    it("does not let a stalled check hold up others at the address", async () => {
        let finishStalled = (_user: null): void => undefined;
        findUser.mockReturnValueOnce(
            new Promise((resolve) => {
                finishStalled = resolve;
            }),
        );
        const stalled = signIn(wrongPassword);
        await untilCalls(findUser, 1);
        jest.useFakeTimers({ doNotFake: ["Date", "nextTick", "setImmediate"] });
        try {
            const other = signIn({ ...rightPassword, u: "bob" });
            // Report a timeout here, not a closed socket after the test.
            other.catch(() => undefined);
            stalled.catch(() => undefined);
            await untilCalls(comparePassword, 1);
            jest.advanceTimersByTime(5_000);

            expect((await other).status).toBe("ok");
        } finally {
            finishStalled(null);
        }
        expect((await stalled).error?.code).toBe(WRONG_CREDENTIALS);
    });
});
