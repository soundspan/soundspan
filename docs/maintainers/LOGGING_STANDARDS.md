# Logging Standards

Shared logging guidance for runtime code in `soundspan`.

## Purpose

- Keep operator-facing logs consistent across frontend, backend, and Python sidecars.
- Prefer shared helpers over ad hoc logging patterns.
- Avoid logging secrets or unstable raw payload dumps.

## Shared Rules

1. Log meaningful runtime state changes, failures, and recovery paths.
2. Use scoped loggers instead of raw global logging calls when shared helpers exist.
3. Include structured identifiers when available: `requestId`, `userId`, `jobId`, `trackId`, `groupId`.
4. Never log secrets, tokens, passwords, cookies, or auth headers.
5. Keep log levels consistent:
   - `debug` for high-volume diagnostics,
   - `info` for normal lifecycle events,
   - `warn` for degraded but recoverable states,
   - `error` for failures that need action, retry, or investigation.

## Frontend

- Shared logger module: `frontend/lib/logger.ts`
- Preferred entrypoint: `createFrontendLogger(scope)`
- Preferred timing helper: `withFrontendLogTiming(logger, operation, run, context?)`

## Backend

- Shared logger module: `backend/src/utils/logger.ts`
- Preferred entrypoint: `createLogger(scope?)`
- Preferred helpers: `withLogTiming(...)`, `logErrorWithContext(...)`
- The logger reduces an `Error` to its name, message and stack. Pass a plain object when a log needs other fields, such as an HTTP status.
- The logger replaces a Prisma error with `prismaErrorDiagnostics(...)` from `backend/src/utils/prismaErrors.ts`: error class, Prisma code, reason, call frames and selected `meta` fields. The reason masks quoted values. Database event handlers use `prismaLogMessage(...)` from the same module.
- Use `redactSecrets(...)` from `backend/src/utils/redactSecrets.ts` before logging or storing text from a peer or provider. Cut the input to a fixed length first.
- Use `errorStackFrames(...)` from `backend/src/utils/errorStack.ts` to log call frames without message text.
- Use `transportCode(...)` from `backend/src/utils/transportCode.ts` to log a validated code such as `ECONNREFUSED` from an HTTP client error. Log the numeric status with it. Do not log the client error itself: it carries the request URL and headers.
- Use `redisFailureReason(...)` from `backend/src/utils/ioredisErrors.ts` for Redis failures. It returns a socket code, a reply prefix or a known client class name.
- Use `podcastError(...)` and `podcastFailures` from `backend/src/services/podcastErrors.ts` for podcast feed and media failures. Feed URLs can carry subscriber tokens.

## Python Sidecars

- Shared logger module: `services/common/logging_utils.py`
- Preferred setup: `configure_service_logger(service_name, ...)`
- Context helper: `with_log_context(logger, **context)`
- Choose the helper by path:
  - Credential, sign-in and search paths log the operation, the exception class, the cause class and numeric status fields. They never log the exception message. Use `private_exception(exc)`, `log_credential_failure(logger, user_id, exc)` or `sanitized_http_error(..., class_only=True)`.
  - Download, stream, browse and other request paths add the redacted message. Use `exception_diagnostics(exc)`, `failure_reason(label, exc)` or `sanitized_http_error(...)`.
  - Do not pass `exc_info=True` or call `logger.exception(...)` on these paths. Application loggers have no redaction filter.
- `redact_diagnostic(text, limit=300)` returns one line. It cuts the input to four times the limit, percent-decodes it twice, replaces control characters with spaces, masks credentials, tokens, email addresses and URL query strings, and cuts the result to the limit.
- `sanitized_http_error(logger, operation, exc, status, detail)` logs at error for status 500 and above and at warn below it. It returns an `HTTPException` that carries the fixed `detail` only.
- Sidecars that use `register_error_handlers` install request log filters for Uvicorn and HTTPX.
  - An access record keeps a recognized method, the path, the HTTP version and the status. The path is cut to 512 characters, loses its query string, and is decoded and redacted to at most 300 characters. The client address is always `-`.
  - Starlette propagates an unexpected exception to Uvicorn after sending the generic error response. That record keeps up to 12 frame headers without source lines, then the exception class, cause class, numeric status fields and the redacted message. It omits exception notes and chained messages.
  - Inherited HTTP Core debug output stays suppressed. Recognized server lifecycle events stay. An unknown server warning keeps its severity with a generic message. An unknown server error keeps its redacted message.
- yt-dlp writes through a redacting adapter. During stream setup its warnings log at debug and its errors at warn, and the caller logs the single error line. During downloads its output is dropped, and the failure appears in the job error and one error line.

## Maintenance Rule

When touching runtime logging behavior, keep this doc aligned with the real shared helper surface instead of preserving legacy enforcement details that no longer exist in the repo.
