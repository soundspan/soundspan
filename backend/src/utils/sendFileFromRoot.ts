import path from "node:path";
import type { Response } from "express";
import type { Errback, SendFileOptions } from "express-serve-static-core";

function isPathWithinRoot(relativePath: string): boolean {
    return (
        relativePath.length > 0 &&
        relativePath !== ".." &&
        !relativePath.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relativePath)
    );
}

function createNotFoundError(): NodeJS.ErrnoException {
    const error = new Error("Not Found") as NodeJS.ErrnoException;
    error.code = "ENOENT";
    return error;
}

/**
 * Sends an existing server-managed file relative to its canonical storage root.
 * Paths outside the root are rejected before Express receives the request.
 */
export function sendFileFromRoot(
    res: Response,
    filePath: string,
    rootDir: string,
    options: SendFileOptions = {},
    callback?: Errback,
): void {
    const absoluteRoot = path.resolve(rootDir);
    const relativePath = path.relative(absoluteRoot, path.resolve(filePath));
    if (!isPathWithinRoot(relativePath)) {
        if (callback) {
            callback(createNotFoundError());
        } else {
            res.status(404).end();
        }
        return;
    }

    const rootPinnedOptions: SendFileOptions = {
        ...options,
        dotfiles: "ignore",
        root: absoluteRoot,
    };
    if (callback) {
        res.sendFile(relativePath, rootPinnedOptions, callback);
    } else {
        res.sendFile(relativePath, rootPinnedOptions);
    }
}

/** The client closed the connection. Express ignores these errors too. */
function isClosedConnectionError(error: NodeJS.ErrnoException): boolean {
    return error.code === "ECONNABORTED" || error.syscall === "write";
}

/** Undoes the headers and status that an unsent file left on the response. */
function resetUnsentResponse(res: Response, earlierHeaders: Set<string>): void {
    for (const name of res.getHeaderNames()) {
        if (!earlierHeaders.has(name)) res.removeHeader(name);
    }
    res.status(200);
}

/**
 * Sends a file that can disappear at any time, such as a cached image.
 * Resolves to false when the file is missing, and rejects on other failures.
 * In both cases an unsent response has none of the file headers, so the caller
 * can still answer the request.
 */
export function sendFileFromRootIfPresent(
    res: Response,
    filePath: string,
    rootDir: string,
    headers: Record<string, string>,
): Promise<boolean> {
    const earlierHeaders = new Set(res.getHeaderNames());
    res.set(headers);
    return new Promise((resolve, reject) => {
        sendFileFromRoot(res, filePath, rootDir, {}, (error) => {
            const failure = error as NodeJS.ErrnoException | undefined;
            if (!failure || isClosedConnectionError(failure)) {
                resolve(true);
                return;
            }
            if (res.headersSent) {
                reject(failure);
                return;
            }
            resetUnsentResponse(res, earlierHeaders);
            if (failure.code === "ENOENT") resolve(false);
            else reject(failure);
        });
    });
}
