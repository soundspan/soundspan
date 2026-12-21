import { isQueueDashboardPath } from "../../middleware/queueDashboardPath";
import express from "express";
import { rateLimit } from "express-rate-limit";
import request from "supertest";
import { prisma } from "../../utils/db";

jest.mock("../../utils/db", () => ({
    prisma: { user: { findUnique: jest.fn() } },
}));
jest.mock("../../utils/redis", () => ({ redisClient: {} }));
jest.mock("../../workers/queues", () => ({}));
jest.mock("../../config", () => ({ config: { secureCookies: false } }));
jest.mock("../../utils/logger", () => ({
    logger: {
        child: jest.fn().mockReturnThis(),
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    },
}));

const user = { id: "admin", username: "admin", role: "admin", tokenVersion: 1 };
const lookup = prisma.user.findUnique as jest.Mock;
let cookie: string;
let bearer: string;
const reachedBoard = jest.fn();
const nestedPath = "/api/admin/queues/api/queues/jobs/pause";
const app = express();
const withoutBoard = express();

beforeAll(() => {
    const env = jest.replaceProperty(process, "env", {
        NODE_ENV: "test",
        JWT_SECRET: "x".repeat(48),
    });
    try {
        const auth: typeof import("../../middleware/auth") = require("../../middleware/auth");
        const admin = require("../admin").default;
        cookie = "soundspan-queues=" + auth.generateQueueDashboardToken(user);
        bearer = auth.generateToken(user);
        app.set("trust proxy", true);
        // index.ts applies one admin limiter at both mounts. Mirror it.
        const limiter = rateLimit({
            windowMs: 60_000,
            limit: 10_000,
            validate: false,
        });
        app.use("/api/admin", limiter, admin);
        withoutBoard.use("/api/admin", limiter, admin);
        const board = express.Router();
        board.use((_req, res) => {
            reachedBoard();
            res.sendStatus(200);
        });
        app.use(
            "/api/admin/queues",
            limiter,
            auth.requireQueueDashboardAccess,
            board,
        );
    } finally {
        env.restore();
    }
});

beforeEach(() => {
    reachedBoard.mockClear();
    lookup.mockResolvedValue(user);
});

describe.each(["/api/admin/queues", "/api/admin/queues/api/queues"])(
    "%s",
    (path) => {
        it("admits the admin dashboard cookie", async () => {
            await request(app).get(path).set("Cookie", cookie).expect(200);
        });

        it("requires credentials", async () => {
            const response = await request(app).get(path).expect(401);
            expect(response.body.code).toBe("AUTH_REQUIRED");
        });

        it("rejects a non-admin cookie", async () => {
            lookup.mockResolvedValue({ ...user, role: "user" });
            await request(app).get(path).set("Cookie", cookie).expect(403);
        });
    },
);

it.each(["post", "delete"] as const)(
    "requires admin auth to %s a session",
    async (method) => {
        for (const withCookie of [false, true]) {
            const probe = request(app)[method]("/api/admin/queues/session");
            if (withCookie) probe.set("Cookie", cookie);
            const response = await probe.expect(401);
            expect(response.body.code).toBe("AUTH_REQUIRED");
            expect(response.headers["set-cookie"]).toBeUndefined();
        }
    },
);

it("does not authorize other admin routes", async () => {
    const response = await request(app)
        .get("/api/admin/secrets-status")
        .set("Cookie", cookie)
        .expect(401);
    expect(response.body.code).toBe("AUTH_REQUIRED");
});

it("falls through when the board is disabled", async () => {
    await request(withoutBoard)
        .get("/api/admin/queues")
        .set("Cookie", cookie)
        .expect(404);
});

it.each([
    ["/queues", true],
    ["/QUEUES/", true],
    ["/queues/api/queues", true],
    ["/queues/session", false],
    ["/Queues/Session/", false],
    ["/queues/session/details", true],
    ["/queuesX", false],
    ["/queues/../secrets-status", false],
    ["/queues/%2e%2E/secrets-status", false],
    ["/secrets-status", false],
] as const)("classifies %s", (path, expected) => {
    expect(isQueueDashboardPath(path)).toBe(expected);
});

describe.each(["post", "put"] as const)("dashboard cookie %s", (method) => {
    it.each([
        ["same-origin", { "Sec-Fetch-Site": "same-origin" }],
        [
            "proxied origin",
            {
                Origin: "http://music.lan:8080",
                "X-Forwarded-Host": "music.lan:8080",
            },
        ],
    ] as const)("admits %s", async (_, headers) => {
        await request(app)
            [method](nestedPath)
            .set("Cookie", cookie)
            .set(headers)
            .expect(200);
        expect(reachedBoard).toHaveBeenCalledTimes(1);
    });

    it.each([
        ["same-site", { "Sec-Fetch-Site": "same-site" }],
        ["cross-site", { "Sec-Fetch-Site": "cross-site" }],
        ["foreign origin", { Origin: "http://foreign.lan" }],
        ["missing origin", {}],
    ] as const)("rejects %s", async (_, headers) => {
        const response = await request(app)
            [method](nestedPath)
            .set("Cookie", cookie)
            .set(headers)
            .expect(403);
        expect(response.body.code).toBe("CROSS_ORIGIN_REQUEST");
        expect(reachedBoard).not.toHaveBeenCalled();
    });
});

it("admits a cross-site cookie GET", async () => {
    await request(app)
        .get(nestedPath)
        .set("Cookie", cookie)
        .set("Sec-Fetch-Site", "cross-site")
        .expect(200);
    expect(reachedBoard).toHaveBeenCalledTimes(1);
});

it("admits a cross-site admin bearer POST", async () => {
    await request(app)
        .post(nestedPath)
        .set("Authorization", `Bearer ${bearer}`)
        .set("Sec-Fetch-Site", "cross-site")
        .expect(200);
    expect(reachedBoard).toHaveBeenCalledTimes(1);
});
