import { redisConnectionFailure, redisFailureReason } from "../ioredisErrors";

describe("ioredis connection failure classification", () => {
    it.each([
        ["Connection is closed.", "closed"],
        ["Connection is in closing state", "closed"],
        ["read ECONNRESET", "ECONNRESET"],
        ["write EPIPE", "EPIPE"],
        ["connect ETIMEDOUT", "ETIMEDOUT"],
    ])("classifies %s for both strings and errors", (message, expected) => {
        expect(redisConnectionFailure(new Error(message))).toBe(expected);
        expect(redisConnectionFailure(message)).toBe(expected);
    });

    it.each([
        "ECONNRESET",
        "ECONNREFUSED",
        "ENOTFOUND",
        "EAI_AGAIN",
        "EHOSTUNREACH",
        "ENETUNREACH",
    ])("logs %s without making it a retry decision", (code) => {
        const socket = Object.assign(new Error("private-test-marker"), {
            code,
        });
        expect(redisConnectionFailure(socket)).toBeNull();
        expect(redisFailureReason(socket)).toBe(code);
    });

    it.each([
        null,
        undefined,
        42,
        new Error("WRONGTYPE"),
        "Socket closed unexpectedly",
        Object.assign(new Error("Connection is closed"), {
            name: "AbortError",
        }),
        Object.assign(new Error("ERR read ECONNRESET"), { name: "ReplyError" }),
        {
            toString: () => {
                throw new Error("unsafe coercion");
            },
        },
    ])(
        "ignores other clients, cancellation, command replies and malformed data",
        (value) => {
            expect(redisConnectionFailure(value)).toBeNull();
        },
    );
});
