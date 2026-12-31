// API-key hashing needs a pepper (API_KEY_PEPPER → SETTINGS_ENCRYPTION_KEY →
// SESSION_SECRET); provide one for the real apiKeyHash util used by /verify.
process.env.SETTINGS_ENCRYPTION_KEY =
    process.env.SETTINGS_ENCRYPTION_KEY ||
    "device-link-test-pepper-1234567890123456";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-jwt-secret";

// The route compares with the real clock, so a fixed date expires one day.
const NOT_EXPIRED = new Date(Date.now() + 60 * 60 * 1000);

jest.mock("../../middleware/auth", () => ({
    requireAuthOrToken: (_req: any, _res: any, next: () => void) => next(),
    requireInteractiveSession: jest.requireActual("../../middleware/auth")
        .requireInteractiveSession,
}));

jest.mock("../../utils/logger", () => ({
    logger: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    },
}));

const prisma = {
    deviceLinkCode: {
        deleteMany: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
    },
    apiKey: {
        create: jest.fn(),
        findMany: jest.fn(),
        findFirst: jest.fn(),
        delete: jest.fn(),
    },
    $transaction: jest.fn(),
};

jest.mock("../../utils/db", () => ({
    prisma,
}));

import router from "../deviceLink";
import { prisma as prismaClient } from "../../utils/db";

const mockDeviceCodeDeleteMany = prismaClient.deviceLinkCode
    .deleteMany as jest.Mock;
const mockDeviceCodeFindUnique = prismaClient.deviceLinkCode
    .findUnique as jest.Mock;
const mockDeviceCodeCreate = prismaClient.deviceLinkCode.create as jest.Mock;
const mockDeviceCodeUpdate = prismaClient.deviceLinkCode.update as jest.Mock;
const mockDeviceCodeUpdateMany = prismaClient.deviceLinkCode
    .updateMany as jest.Mock;
const mockTransaction = (prismaClient as any).$transaction as jest.Mock;

const mockApiKeyCreate = prismaClient.apiKey.create as jest.Mock;
const mockApiKeyFindMany = prismaClient.apiKey.findMany as jest.Mock;
const mockApiKeyFindFirst = prismaClient.apiKey.findFirst as jest.Mock;
const mockApiKeyDelete = prismaClient.apiKey.delete as jest.Mock;

function getHandler(
    path: string,
    method: "get" | "post" | "delete",
    stackIndex?: number,
) {
    const layer = (router as any).stack.find(
        (entry: any) =>
            entry.route?.path === path && entry.route?.methods?.[method],
    );

    if (!layer) {
        throw new Error(`Route not found: ${method.toUpperCase()} ${path}`);
    }

    const resolvedIndex =
        typeof stackIndex === "number"
            ? stackIndex
            : layer.route.stack.length - 1;
    return layer.route.stack[resolvedIndex].handle;
}

function createRes() {
    const res: any = {
        statusCode: 200,
        body: undefined as unknown,
        status: jest.fn(function (code: number) {
            res.statusCode = code;
            return res;
        }),
        json: jest.fn(function (payload: unknown) {
            res.body = payload;
            return res;
        }),
    };

    return res;
}

async function executeGenerate(req: any, res: any): Promise<void> {
    const layer = (router as any).stack.find(
        (entry: any) =>
            entry.route?.path === "/generate" && entry.route?.methods?.post,
    );
    if (!layer) {
        throw new Error("Route not found: POST /generate");
    }

    const maxRouteHandlers = 4;
    for (let index = 0; index < maxRouteHandlers; index++) {
        const handler = layer.route.stack[index]?.handle;
        if (!handler) {
            return;
        }

        let continued = false;
        await handler(req, res, (error?: unknown) => {
            if (error) {
                throw error;
            }
            continued = true;
        });
        if (!continued) {
            return;
        }
    }

    throw new Error("POST /generate exceeded the test handler limit");
}

async function executeDeleteDevice(req: any, res: any): Promise<void> {
    const layer = (router as any).stack.find(
        (entry: any) =>
            entry.route?.path === "/devices/:id" &&
            entry.route?.methods?.delete,
    );
    if (!layer) {
        throw new Error("Route not found: DELETE /devices/:id");
    }

    const maxRouteHandlers = 4;
    for (let index = 0; index < maxRouteHandlers; index += 1) {
        const handler = layer.route.stack[index]?.handle;
        if (!handler) return;

        let continued = false;
        await handler(req, res, (error?: unknown) => {
            if (error) throw error;
            continued = true;
        });
        if (!continued) return;
    }

    throw new Error("DELETE /devices/:id exceeded the test handler limit");
}

describe("deviceLink routes runtime", () => {
    const postGenerate = getHandler("/generate", "post");
    const postVerify = getHandler("/verify", "post");
    const getStatus = getHandler("/status/:code", "get");
    const getDevices = getHandler("/devices", "get");
    const deleteDevice = getHandler("/devices/:id", "delete");

    beforeEach(() => {
        jest.clearAllMocks();

        mockDeviceCodeDeleteMany.mockResolvedValue({ count: 0 });
        mockDeviceCodeFindUnique.mockResolvedValue(null);
        mockDeviceCodeCreate.mockImplementation(async ({ data }: any) => ({
            id: "link-1",
            ...data,
        }));
        mockDeviceCodeUpdate.mockResolvedValue({});
        // The atomic claim succeeds (count: 1) by default; concurrency tests
        // override this to simulate losing the race.
        mockDeviceCodeUpdateMany.mockResolvedValue({ count: 1 });
        // Run the verify transaction against the same prisma mock so the tx
        // handle resolves to the top-level deviceLinkCode/apiKey mocks.
        mockTransaction.mockImplementation(async (fn: any) => fn(prismaClient));

        mockApiKeyCreate.mockResolvedValue({ id: "api-key-1" });
        mockApiKeyFindMany.mockResolvedValue([
            {
                id: "api-key-1",
                name: "Mobile Device",
                lastUsed: null,
                createdAt: new Date("2026-02-17T00:00:00.000Z"),
            },
        ]);
        mockApiKeyFindFirst.mockResolvedValue({ id: "api-key-1" });
        mockApiKeyDelete.mockResolvedValue({ id: "api-key-1" });
    });

    it("rejects API-key callers before minting a code or API key", async () => {
        const req = {
            headers: { "x-api-key": "stolen-key" },
            user: { id: "u1" },
        } as any;
        const res = createRes();

        await executeGenerate(req, res);

        expect(res.statusCode).toBe(403);
        expect(res.body).toEqual({
            error: "Interactive session authentication required",
        });
        expect(mockDeviceCodeDeleteMany).not.toHaveBeenCalled();
        expect(mockDeviceCodeCreate).not.toHaveBeenCalled();
        expect(mockApiKeyCreate).not.toHaveBeenCalled();
    });

    it("generates a unique link code for an interactive session", async () => {
        const req = {
            headers: {},
            session: { userId: "u1" },
            user: { id: "u1" },
        } as any;
        const res = createRes();

        await executeGenerate(req, res);

        expect(mockDeviceCodeDeleteMany).toHaveBeenCalledWith({
            where: { userId: "u1", usedAt: null },
        });
        expect(mockDeviceCodeFindUnique).toHaveBeenCalled();
        expect(mockDeviceCodeCreate).toHaveBeenCalledWith({
            data: expect.objectContaining({
                userId: "u1",
                code: expect.stringMatching(/^[A-Z2-9]{6}$/),
                expiresAt: expect.any(Date),
            }),
        });
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual(
            expect.objectContaining({
                code: expect.stringMatching(/^[A-Z2-9]{6}$/),
                expiresIn: 300,
                expiresAt: expect.any(Date),
            }),
        );
    });

    it("returns 500 when unique-code generation exceeds retry budget", async () => {
        mockDeviceCodeFindUnique.mockResolvedValue({ id: "existing-code" });
        const req = { user: { id: "u1" } } as any;
        const res = createRes();

        await postGenerate(req, res);

        expect(mockDeviceCodeCreate).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to generate unique code" });
    });

    it("returns 500 when generate fails unexpectedly", async () => {
        mockDeviceCodeDeleteMany.mockRejectedValueOnce(new Error("db down"));
        const req = { user: { id: "u1" } } as any;
        const res = createRes();

        await postGenerate(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({
            error: "Failed to generate device link code",
        });
    });

    it("validates verify payload and handles all code state branches", async () => {
        const missingReq = { body: {} } as any;
        const missingRes = createRes();
        await postVerify(missingReq, missingRes);
        expect(missingRes.statusCode).toBe(400);
        expect(missingRes.body).toEqual({ error: "Code is required" });

        mockDeviceCodeFindUnique.mockResolvedValueOnce(null);
        const notFoundReq = { body: { code: "abc123" } } as any;
        const notFoundRes = createRes();
        await postVerify(notFoundReq, notFoundRes);
        expect(notFoundRes.statusCode).toBe(404);
        expect(notFoundRes.body).toEqual({ error: "Invalid code" });

        mockDeviceCodeFindUnique.mockResolvedValueOnce({
            id: "link-1",
            code: "ABC123",
            userId: "u1",
            usedAt: new Date("2026-02-17T00:00:00.000Z"),
            expiresAt: new Date("2026-02-18T00:00:00.000Z"),
            user: { username: "alice" },
        });
        const usedRes = createRes();
        await postVerify(notFoundReq, usedRes);
        expect(usedRes.statusCode).toBe(400);
        expect(usedRes.body).toEqual({ error: "Code already used" });

        mockDeviceCodeFindUnique.mockResolvedValueOnce({
            id: "link-1",
            code: "ABC123",
            userId: "u1",
            usedAt: null,
            expiresAt: new Date("2026-02-16T00:00:00.000Z"),
            user: { username: "alice" },
        });
        const expiredRes = createRes();
        await postVerify(notFoundReq, expiredRes);
        expect(expiredRes.statusCode).toBe(400);
        expect(expiredRes.body).toEqual({ error: "Code expired" });
    });

    it("verifies code, creates API key, and marks link as used", async () => {
        mockDeviceCodeFindUnique.mockResolvedValueOnce({
            id: "link-1",
            code: "ABC123",
            userId: "u1",
            usedAt: null,
            expiresAt: NOT_EXPIRED,
            user: { username: "alice" },
        });

        const req = {
            body: { code: "abc123", deviceName: "Living Room Tablet" },
        } as any;
        const res = createRes();

        await postVerify(req, res);

        expect(mockDeviceCodeFindUnique).toHaveBeenCalledWith({
            where: { code: "ABC123" },
            include: { user: true },
        });
        // The code is claimed atomically (usedAt: null guard) before any key is
        // minted, inside a transaction, so two concurrent verifies cannot both
        // pass the check and both mint a key.
        expect(mockDeviceCodeUpdateMany).toHaveBeenCalledWith({
            where: { id: "link-1", usedAt: null },
            data: {
                usedAt: expect.any(Date),
                deviceName: "Living Room Tablet",
            },
        });
        // The key is persisted HASHED (hmac:<hex>), never as the raw value.
        expect(mockApiKeyCreate).toHaveBeenCalledWith({
            data: {
                userId: "u1",
                key: expect.stringMatching(/^hmac:[0-9a-f]{64}$/),
                name: "Living Room Tablet",
            },
        });
        // The created key id is linked back onto the claimed code.
        expect(mockDeviceCodeUpdate).toHaveBeenCalledWith({
            where: { id: "link-1" },
            data: { apiKeyId: "api-key-1" },
        });
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            success: true,
            apiKey: expect.stringMatching(/^[0-9a-f]{64}$/),
            userId: "u1",
            username: "alice",
        });
    });

    it("fails closed when the code is concurrently claimed (TOCTOU), minting no key", async () => {
        // The findUnique fast-path sees an unused, unexpired code...
        mockDeviceCodeFindUnique.mockResolvedValueOnce({
            id: "link-1",
            code: "ABC123",
            userId: "u1",
            usedAt: null,
            expiresAt: NOT_EXPIRED,
            user: { username: "alice" },
        });
        // ...but the atomic claim finds the code already taken, as if a
        // concurrent verify of the same code won the race first.
        mockDeviceCodeUpdateMany.mockResolvedValueOnce({ count: 0 });

        const req = {
            body: { code: "abc123", deviceName: "Racing Tablet" },
        } as any;
        const res = createRes();

        await postVerify(req, res);

        expect(mockDeviceCodeUpdateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { id: "link-1", usedAt: null },
            }),
        );
        // No full-privilege API key is minted when the claim loses the race.
        expect(mockApiKeyCreate).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: "Code already used" });
    });

    it("returns 500 on verify exceptions", async () => {
        mockDeviceCodeFindUnique.mockRejectedValueOnce(new Error("db down"));
        const req = { body: { code: "abc123" } } as any;
        const res = createRes();

        await postVerify(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({
            error: "Failed to verify device link code",
        });
    });

    it("hides another user's used code just like a missing code", async () => {
        const row = { userId: "u1", usedAt: new Date(), deviceName: "Phone" };
        mockDeviceCodeFindUnique.mockImplementationOnce(async ({ where }) =>
            where.userId && where.userId !== row.userId ? null : row,
        );
        const res = createRes();
        await getStatus(
            { user: { id: "u2" }, params: { code: "abc123" } },
            res,
        );
        expect(res.statusCode).toBe(404);
        expect(res.body).toEqual({ error: "Invalid code" });
    });

    it("returns code status across pending/used/expired/not-found and handles failures", async () => {
        mockDeviceCodeFindUnique.mockResolvedValueOnce(null);
        const invalidReq = { user: { id: "u1" }, params: { code: "abc123" } };
        const invalidRes = createRes();
        await getStatus(invalidReq, invalidRes);
        expect(mockDeviceCodeFindUnique).toHaveBeenCalledWith({
            where: { code: "ABC123", userId: "u1" },
        });
        expect(invalidRes.statusCode).toBe(404);
        expect(invalidRes.body).toEqual({ error: "Invalid code" });

        mockDeviceCodeFindUnique.mockResolvedValueOnce({
            id: "link-1",
            code: "ABC123",
            usedAt: null,
            expiresAt: new Date("2026-02-16T00:00:00.000Z"),
        });
        const expiredRes = createRes();
        await getStatus(invalidReq, expiredRes);
        expect(expiredRes.statusCode).toBe(200);
        expect(expiredRes.body).toEqual({
            status: "expired",
            expiresAt: new Date("2026-02-16T00:00:00.000Z"),
        });

        mockDeviceCodeFindUnique.mockResolvedValueOnce({
            id: "link-1",
            code: "ABC123",
            usedAt: new Date("2026-02-17T00:00:00.000Z"),
            deviceName: "Phone",
            expiresAt: NOT_EXPIRED,
        });
        const usedRes = createRes();
        await getStatus(invalidReq, usedRes);
        expect(usedRes.statusCode).toBe(200);
        expect(usedRes.body).toEqual({
            status: "used",
            usedAt: new Date("2026-02-17T00:00:00.000Z"),
            deviceName: "Phone",
        });

        mockDeviceCodeFindUnique.mockResolvedValueOnce({
            id: "link-1",
            code: "ABC123",
            usedAt: null,
            expiresAt: NOT_EXPIRED,
        });
        const pendingRes = createRes();
        await getStatus(invalidReq, pendingRes);
        expect(pendingRes.statusCode).toBe(200);
        expect(pendingRes.body).toEqual({
            status: "pending",
            expiresAt: NOT_EXPIRED,
        });

        mockDeviceCodeFindUnique.mockRejectedValueOnce(new Error("db down"));
        const errorRes = createRes();
        await getStatus(invalidReq, errorRes);
        expect(errorRes.statusCode).toBe(500);
        expect(errorRes.body).toEqual({ error: "Failed to check status" });
    });

    it("lists devices and handles list failure", async () => {
        const req = { user: { id: "u1" } } as any;
        const res = createRes();

        await getDevices(req, res);

        expect(mockApiKeyFindMany).toHaveBeenCalledWith({
            where: { userId: "u1" },
            orderBy: { lastUsed: "desc" },
            select: {
                id: true,
                name: true,
                lastUsed: true,
                createdAt: true,
            },
        });
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    id: "api-key-1",
                    name: "Mobile Device",
                }),
            ]),
        );

        mockApiKeyFindMany.mockRejectedValueOnce(new Error("db down"));
        const errorRes = createRes();
        await getDevices(req, errorRes);
        expect(errorRes.statusCode).toBe(500);
        expect(errorRes.body).toEqual({ error: "Failed to get devices" });
    });

    it("revokes only owned devices and handles missing/error branches", async () => {
        const req = { user: { id: "u1" }, params: { id: "api-key-1" } } as any;
        const res = createRes();

        await deleteDevice(req, res);

        expect(mockApiKeyFindFirst).toHaveBeenCalledWith({
            where: { id: "api-key-1", userId: "u1" },
        });
        expect(mockApiKeyDelete).toHaveBeenCalledWith({
            where: { id: "api-key-1" },
        });
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({ success: true });

        mockApiKeyFindFirst.mockResolvedValueOnce(null);
        const missingRes = createRes();
        await deleteDevice(req, missingRes);
        expect(missingRes.statusCode).toBe(404);
        expect(missingRes.body).toEqual({ error: "Device not found" });

        mockApiKeyFindFirst.mockRejectedValueOnce(new Error("db down"));
        const errorRes = createRes();
        await deleteDevice(req, errorRes);
        expect(errorRes.statusCode).toBe(500);
        expect(errorRes.body).toEqual({ error: "Failed to revoke device" });
    });

    it("rejects API-key device revocation while allowing an interactive session", async () => {
        const apiKeyRes = createRes();
        await executeDeleteDevice(
            {
                headers: { "x-api-key": "device-key" },
                user: { id: "u1" },
                params: { id: "api-key-1" },
            },
            apiKeyRes,
        );

        expect(apiKeyRes.statusCode).toBe(403);
        expect(apiKeyRes.body).toEqual({
            error: "Interactive session authentication required",
        });
        expect(mockApiKeyFindFirst).not.toHaveBeenCalled();
        expect(mockApiKeyDelete).not.toHaveBeenCalled();

        const sessionRes = createRes();
        await executeDeleteDevice(
            {
                headers: {},
                session: { userId: "u1" },
                user: { id: "u1" },
                params: { id: "api-key-1" },
            },
            sessionRes,
        );

        expect(sessionRes.statusCode).toBe(200);
        expect(sessionRes.body).toEqual({ success: true });
        expect(mockApiKeyFindFirst).toHaveBeenCalledWith({
            where: { id: "api-key-1", userId: "u1" },
        });
        expect(mockApiKeyDelete).toHaveBeenCalledWith({
            where: { id: "api-key-1" },
        });
    });
});
