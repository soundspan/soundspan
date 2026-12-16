import type { Request, Response } from "express";

/** Tie a pending stream request to the browser connection. Dispose the binding on handoff or failure. */
export function bindStreamAbort(
    req: Request,
    res: Response,
): {
    signal: AbortSignal;
    dispose: () => void;
} {
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    if (typeof req.once === "function") req.once("aborted", abort);
    if (typeof res.once === "function") {
        res.once("close", abort);
        res.once("error", abort);
    }
    return {
        signal: controller.signal,
        dispose: () => {
            if (typeof req.off === "function") req.off("aborted", abort);
            if (typeof res.off === "function") {
                res.off("close", abort);
                res.off("error", abort);
            }
        },
    };
}
