import { inspect } from "node:util";
import { podcastError, PodcastMediaError } from "../podcastErrors";
import { logger } from "../../utils/logger";

it("logs a validated HTTP status without provider text", () => {
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
        const error = Object.assign(new Error("private-message"), {
            name: "ProviderError",
            code: "ERR_BAD_REQUEST",
            response: { status: 404, data: "private-body" },
        });
        logger.error("failure", { error: podcastError(error) });
        expect(spy).toHaveBeenCalledWith("%s", "[ERROR] failure", {
            error: expect.objectContaining({
                name: "Error",
                message: "ERR_BAD_REQUEST",
                status: 404,
            }),
        });
        expect(inspect(spy.mock.calls, { depth: null })).not.toContain(
            "private-",
        );
    } finally {
        spy.mockRestore();
    }
});
it.each([99, 600, 200.5, "404"])("omits invalid status %p", (status) => {
    expect(podcastError({ response: { status } })).not.toHaveProperty("status");
});
it.each([
    "TypeError",
    "SyntaxError",
    "RangeError",
    "AbortError",
    "TimeoutError",
    "ZodError",
])("keeps %s without provider text", (name) => {
    expect(
        podcastError(Object.assign(new Error("private"), { name })),
    ).toMatchObject({ name, message: "Podcast operation failed" });
});
it.each([
    "Inconsistent episode range",
    "Episode stream ended before playback",
    "Upstream audio source not allowed",
    "Invalid subscription count",
    "Missing podcast subscription details",
    "Invalid stored podcast",
] as const)("keeps only typed media failures: %s", (message) => {
    expect(podcastError(new PodcastMediaError(message))).toHaveProperty(
        "message",
        message,
    );
    expect(podcastError(new Error(message))).not.toHaveProperty(
        "message",
        message,
    );
});

it("omits synthetic stacks for non-Error failures", () => {
    expect(podcastError("private")).toHaveProperty("stack", undefined);
});
