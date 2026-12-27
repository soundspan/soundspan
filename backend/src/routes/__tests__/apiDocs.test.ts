import { runInNewContext } from "node:vm";
import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";

const DESCRIPTION_MARKER = "/api/marker-for-the-description";
const SECRET = "s".repeat(48);
const user = { id: "u1", username: "listener", role: "user", tokenVersion: 3 };

jest.mock("../../config/swagger", () => ({
    swaggerSpec: {
        openapi: "3.0.0",
        paths: { "/api/marker-for-the-description": {} },
    },
}));
jest.mock("../../utils/db", () => ({
    prisma: {
        user: {
            findUnique: async ({ where }: { where: { id: string } }) =>
                where.id === "u1"
                    ? {
                          id: "u1",
                          username: "listener",
                          role: "user",
                          tokenVersion: 3,
                      }
                    : null,
        },
        apiKey: { findUnique: async () => null },
    },
}));
jest.mock("../../utils/ioredis", () => ({
    createIORedisClient: () => ({ on: jest.fn() }),
}));

type Mount = typeof import("../apiDocs").mountApiDocs;
let mountApiDocs: Mount;

beforeAll(() => {
    const env = jest.replaceProperty(process, "env", {
        ...process.env,
        JWT_SECRET: SECRET,
    });
    mountApiDocs = require("../apiDocs").mountApiDocs;
    env.restore();
});

function createApp(requireSignIn: boolean) {
    const app = express();
    mountApiDocs(app, { requireSignIn });
    return app;
}

function accessToken() {
    const { id: userId, tokenVersion } = user;
    return jwt.sign({ userId, tokenVersion }, SECRET);
}

function readAssets(html: string) {
    return [...html.matchAll(/(?:src|href)="\.\/([^"]+)"/g)].map(
        (match) => match[1],
    );
}

interface PageRequest {
    loadSpec?: boolean;
    url: string;
    headers: Record<string, string>;
}
interface PageOptions {
    url: string;
    spec?: unknown;
    requestInterceptor(request: PageRequest): PageRequest;
    responseInterceptor(response: {
        status: number;
        statusText: string;
        url: string;
    }): { statusText: string };
}

/** Run the page script as a browser would, and return what it configures. */
async function openPage(readToken: () => string | null): Promise<PageOptions> {
    const script = await request(createApp(true)).get(
        "/api/docs/swagger-ui-init.js",
    );
    const window = {
        location: {
            origin: "https://music.test",
            href: "https://music.test/api/docs/",
            search: "",
        },
        localStorage: {
            getItem: (key: string) =>
                key === "auth_token" ? readToken() : null,
        },
        onload: () => undefined,
    };
    const configured: PageOptions[] = [];
    const bundle = Object.assign(
        (options: PageOptions) => configured.push(options),
        { presets: {}, plugins: {} },
    );
    runInNewContext(script.text, {
        window,
        URL,
        SwaggerUIBundle: bundle,
        SwaggerUIStandalonePreset: {},
    });
    window.onload();
    return configured[0];
}

describe("API documentation when a sign-in is required", () => {
    test("refuses the description to a signed-out visitor", async () => {
        const response = await request(createApp(true)).get("/api/docs.json");

        expect(response.status).toBe(401);
        expect(response.body.code).toBe("AUTH_REQUIRED");
        expect(response.text).not.toContain(DESCRIPTION_MARKER);
    });

    test("gives the description to any signed-in user", async () => {
        const response = await request(createApp(true))
            .get("/api/docs.json")
            .set("Authorization", `Bearer ${accessToken()}`);

        expect(response.status).toBe(200);
        expect(response.headers["cache-control"]).toBe("no-store");
        expect(response.body.paths).toHaveProperty([DESCRIPTION_MARKER]);
    });

    test("serves a page whose files contain no description", async () => {
        const app = createApp(true);
        const page = await request(app).get("/api/docs/");
        const assets = readAssets(page.text);

        expect(page.status).toBe(200);
        expect(assets).toContain("swagger-ui-init.js");
        expect(page.text).not.toContain(DESCRIPTION_MARKER);
        for (const asset of [...assets, "swagger-initializer.js"]) {
            const response = await request(app)
                .get(`/api/docs/${asset}`)
                .buffer(true)
                .parse((res, done) => {
                    const chunks: Buffer[] = [];
                    res.on("data", (chunk) => chunks.push(chunk));
                    res.on("end", () => done(null, Buffer.concat(chunks)));
                });
            expect(response.status).toBe(200);
            expect(response.body.toString()).not.toContain(DESCRIPTION_MARKER);
        }
    });
});

test("serves the description to everyone when no sign-in is required", async () => {
    const response = await request(createApp(false)).get("/api/docs.json");

    expect(response.status).toBe(200);
    expect(response.body.paths).toHaveProperty([DESCRIPTION_MARKER]);
});

test.each(["/api/docs/", "/api/docs.json"])(
    "limits the request rate of %s",
    async (path) => {
        const response = await request(createApp(true)).get(path);

        expect(response.headers).toHaveProperty("ratelimit-limit");
    },
);

describe("documentation page in the browser", () => {
    const load = (url: string, loadSpec = true): PageRequest => ({
        url,
        loadSpec,
        headers: {},
    });

    test("loads the description with the token of the web app", async () => {
        const page = await openPage(() => "stored-token");

        expect(page.spec).toBeUndefined();
        expect(page.url).toBe("/api/docs.json");
        expect(page.requestInterceptor(load(page.url)).headers).toEqual({
            Authorization: "Bearer stored-token",
        });
    });

    test.each([
        ["another site", load("https://other.test/api/docs.json")],
        ["another path", load("/api/marker")],
        ["a Try it out call", load("/api/docs.json", false)],
    ])("does not send the token to %s", async (_name, pageRequest) => {
        const page = await openPage(() => "stored-token");

        expect(page.requestInterceptor(pageRequest).headers).toEqual({});
    });

    test("loads a public description when the browser blocks storage", async () => {
        const page = await openPage(() => {
            throw new Error("SecurityError");
        });

        expect(page.requestInterceptor(load(page.url)).headers).toEqual({});
    });

    test("tells a signed-out visitor to sign in", async () => {
        const page = await openPage(() => null);
        const refused = {
            status: 401,
            statusText: "Unauthorized",
            url: "https://music.test/api/docs.json",
        };

        expect(page.requestInterceptor(load(page.url)).headers).toEqual({});
        expect(page.responseInterceptor(refused).statusText).toContain(
            "Sign in",
        );
    });
});
