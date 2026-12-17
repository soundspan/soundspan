function isStackFrame(line: string): boolean {
    return (
        line.startsWith("    at ") &&
        (/:\d+:\d+\)?$/.test(line) ||
            line === "    at <anonymous>" ||
            line === "    at native") &&
        !line.includes("://") &&
        !line.includes("?")
    );
}

/** Retain only call frames, excluding message text and URL-bearing frames. */
export function errorStackFrames(
    stack: unknown,
    error?: { name?: unknown; message?: unknown },
) {
    if (typeof stack !== "string") return undefined;
    let frames = stack;
    let skip = 1;
    const message = error?.message;
    if (typeof message === "string" && message) {
        const name = typeof error?.name === "string" ? error.name : "Error";
        const header = name + ": " + message;
        if (stack.startsWith(header)) {
            frames = stack.slice(header.length);
            skip = 0;
        } else if (stack.startsWith(message)) {
            frames = stack.slice(message.length);
            skip = 0;
        } else {
            skip = message.split("\n").length;
        }
    }
    const lines = frames.split(/\r?\n/);
    if (skip > 0 && isStackFrame(lines[0])) skip = 0;
    return lines.slice(skip).filter(isStackFrame).slice(0, 15).join("\n");
}
