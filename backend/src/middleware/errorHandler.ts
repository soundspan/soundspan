import { Request, Response, NextFunction } from "express";
import { logger } from "../utils/logger";
import { AppError, ErrorCategory } from "../utils/errors";
import { prismaErrorDiagnostics } from "../utils/prismaErrors";
import { sendInternalRouteError } from "../utils/routeErrorResponse";
import { config } from "../config";

const log = logger.child("ErrorHandler");

function appErrorStatus(error: AppError): number {
    if (error.httpStatus !== undefined) return error.httpStatus;
    if (error.category === ErrorCategory.RECOVERABLE) return 400;
    if (error.category === ErrorCategory.TRANSIENT) return 503;
    return 500;
}

/** Maps application/runtime errors to consistent HTTP responses and logging. */
export function errorHandler(
    err: Error,
    req: Request,
    res: Response,
    next: NextFunction,
) {
    const databaseFailure = prismaErrorDiagnostics(err);
    if (databaseFailure) {
        log.error("Database request failed", databaseFailure);
        return sendInternalRouteError(res, "Internal server error");
    }

    if (err instanceof AppError) {
        log.error(`AppError ${err.code}: ${err.message}`, err.details);

        return res.status(appErrorStatus(err)).json({
            error: err.message,
            code: err.code,
            category: err.category,
            ...(config.nodeEnv === "development" && { details: err.details }),
        });
    }

    // Log stack trace for unhandled errors. Include req.method + req.path so
    // the log line still identifies the failing route once callers migrate
    // to asyncHandler and lose their per-site try/catch log context (F1).
    log.error("Unhandled error:", `${req.method} ${req.path}`, err.stack);

    // In production, hide stack traces and internal details
    if (config.nodeEnv === "production") {
        return sendInternalRouteError(res, "Internal server error");
    }

    // In development, provide more details
    res.status(500).json({
        error: err.message || "Internal server error",
        stack: err.stack,
    });
}
