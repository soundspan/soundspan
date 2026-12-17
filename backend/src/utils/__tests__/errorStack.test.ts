import { errorStackFrames } from "../errorStack";

it("drops message continuations disguised as frames", () => {
    const frames = [
        "    at run (db.ts:1:2)",
        "    at db.ts:1:2",
        "    at <anonymous>",
        "    at native",
    ];
    expect(
        errorStackFrames(
            ["Error", "    at private-marker", ...frames].join("\n"),
        ),
    ).toBe(frames.join("\n"));
});

it.each(["bad\n    at SECRET_TOKEN_abc (x:1:2)", ""])(
    "keeps only appended frames for %p",
    (message) => {
        const error = new Error(message);
        const frames = errorStackFrames(error.stack, error);
        expect(frames).not.toContain("SECRET_TOKEN");
        expect(frames).toContain("errorStack.test.ts:");
    },
);

it("strips a message-only stack header", () => {
    const error = new Error("bad\n    at SECRET_TOKEN_abc (x:1:2)");
    expect(errorStackFrames(error.message + "\n    at db.ts:1:2", error)).toBe(
        "    at db.ts:1:2",
    );
});

it("drops forged frames when the name changes after stack capture", () => {
    const error = new Error("inner\n    at SECRET_F (x:1:2)");
    const stack = error.stack;
    error.name = "WrappedError";
    const frames = errorStackFrames(stack, error);
    expect(frames).not.toContain("SECRET_F");
    expect(frames).toContain("errorStack.test.ts:");
});

it("keeps real frames after a mismatched one-line header", () => {
    const error = new Error("inner");
    const stack = error.stack;
    error.message = "outer";
    expect(errorStackFrames(stack, error)).toContain("errorStack.test.ts:");
});

it.each(["boom", "boom\nmore detail"])(
    "preserves real frames on a second pass for %p",
    (message) => {
        const error = new Error(message);
        const frames = errorStackFrames(error.stack, error);
        expect(frames).toContain("errorStack.test.ts:");
        expect(errorStackFrames(frames, error)).toBe(frames);
    },
);

it("preserves a single frame with or without error context", () => {
    const error = new Error("boom");
    const frame = "    at db.ts:1:2";
    const frames = errorStackFrames(`Error: boom\n${frame}`, error);
    expect(frames).toBe(frame);
    expect(errorStackFrames(frames, error)).toBe(frames);
    expect(errorStackFrames(frames)).toBe(frames);
});
