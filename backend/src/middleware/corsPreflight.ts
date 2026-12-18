import type { RequestHandler } from "express";

const REQUEST_HEADERS = "access-control-request-headers";
const MAX_REQUEST_HEADERS = 64;

/**
 * CORS reflects requested header names, which could let a browser spoof proxy headers.
 * Exclude them so a forged forwarded host cannot satisfy the dashboard CSRF check.
 */
export function filterPreflightHeaders(value: string): string {
    return value
        .split(",", MAX_REQUEST_HEADERS)
        .map((token) => token.trim())
        .filter((token) => {
            const name = token.toLowerCase();
            return (
                name !== "" &&
                name !== "forwarded" &&
                name !== "x-real-ip" &&
                !name.startsWith("x-forwarded-")
            );
        })
        .join(", ");
}

/** Limit preflight approvals before cors reflects the requested headers. */
export const restrictCorsPreflight: RequestHandler = (req, _res, next) => {
    const requested = req.headers[REQUEST_HEADERS];
    if (req.method === "OPTIONS" && typeof requested === "string") {
        const allowed = filterPreflightHeaders(requested);
        if (allowed) {
            req.headers[REQUEST_HEADERS] = allowed;
        } else {
            delete req.headers[REQUEST_HEADERS];
        }
    }
    next();
};
