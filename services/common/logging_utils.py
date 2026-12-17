"""Shared logging helpers for Python sidecar services."""

from __future__ import annotations

import logging
import os
import re
import traceback
from typing import Any
from urllib.parse import unquote

_TRUTHY_VALUES = {"1", "true", "yes", "on"}
_DEFAULT_FORMAT = "%(asctime)s [%(name)s] %(levelname)s: %(message)s"
_VALID_LEVEL_NAMES = {
    "debug": logging.DEBUG,
    "info": logging.INFO,
    "warn": logging.WARNING,
    "warning": logging.WARNING,
    "error": logging.ERROR,
    "critical": logging.CRITICAL,
}


_SENSITIVE_FIELD = re.compile(
    r"""(?i)((?<![\w-])(?:[\w-]*(?:token|secret|password|passwd|signature|sig|cookies?|"""
    r"""session_?id|api[_-]?key|visitor_?data)|(?:device|user|auth|authorization)_?code|"""
    r"""authorization|key|expire|query|x-goog-visitor-id|signatureCipher|refreshTokenValue)["']?\s*[:=\uff1a]\s*)"""
    r"""(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|[^\s,;&}]+)"""
)
_HEADER = re.compile(r"""(?i)(\b(?:authorization|cookies?|query)\s*[:=\uff1a]\s*)[^\r\n]+""")
_URL_SUFFIX = re.compile(r"""(?<![^\s"'])([^\s?#"']*)[?#][^\s"']*""")
_QUERY_PARAMETER = re.compile(r"\?[a-zA-Z0-9_.%~\[\]-]+=")
_HOST_PATH = re.compile(r"(?:^|[=(])(?:[\w-]+(?::\d+)?/|(?:[\w-]+\.)+[\w-]+(?::\d+)?(?:/|$))")
_CONTROLS = re.compile(r"[\x00-\x1f\x7f-\x9f]")
_PATH_VALUE = re.compile(r"""(?i)(/(?:sig|lsig|ip|pot)/)[^/\s"']+""")
_EMAIL = re.compile(r"(?<![\w.+%-])[\w.+%-]+@[\w.-]+\.[a-zA-Z]{2,}\b")


def _strip_url_suffix(match: re.Match[str]) -> str:
    prefix = match[1]
    if "://" in prefix or _HOST_PATH.search(prefix):
        return prefix
    token = match[0]
    if token.startswith("/"):
        return token.partition("?")[0]
    query = _QUERY_PARAMETER.search(token)
    return token[: query.start()] if query else token


def redact_diagnostic(text: str, limit: int = 300) -> str:
    """Bound work before decoding or matching untrusted provider text."""
    if limit <= 0:
        return ""
    text = _CONTROLS.sub(" ", unquote(unquote(text[: 4 * limit]))).replace(r"\/", "/")
    text = re.sub(r"""(://)[^/\s?#"']+@""", r"\1[redacted]@", text)
    text = _URL_SUFFIX.sub(_strip_url_suffix, text)
    text = _PATH_VALUE.sub(r"\1[redacted]", text)
    text = _HEADER.sub(r"\1[redacted]", text)
    text = re.sub(
        r"""(?i)\b((?:(?<!=)Bearer|SAPISIDHASH)\s+)[^"'\s,;]+""",
        r"\1[redacted]",
        text,
    )
    text = re.sub(r"\beyJ[\w-]*\.[\w-]+\.[\w-]+", "[redacted]", text)
    text = _SENSITIVE_FIELD.sub(r"\1[redacted]", text)
    text = _EMAIL.sub("[email]", text)
    return " ".join(text.split())[:limit]


def _optional_field(source: object, field: str) -> object:
    try:
        return getattr(source, field, None)
    except Exception:
        # Provider properties can fail before a response exists.
        return None


def _exception_identity(exc: BaseException) -> str:
    fields = [type(exc).__name__]
    cause = exc.__cause__ if exc.__cause__ is not None else exc.__context__
    if cause is not None:
        fields.append(f"cause={type(cause).__name__}")
    status = _optional_field(exc, "status")
    if status is None:
        status = _optional_field(exc, "status_code")
    if status is None:
        status = _optional_field(_optional_field(exc, "response"), "status_code")
    sub = _optional_field(exc, "sub_status")
    if sub is None:
        sub = _optional_field(exc, "subStatus")
    for key, value in (
        ("status", status),
        ("subStatus", sub),
        ("errno", _optional_field(exc, "errno")),
    ):
        if type(value) is int or (type(value) is str and re.fullmatch("[0-9]{1,10}", value)):
            fields.append(f"{key}={value}")
    return " ".join(fields)


def exception_diagnostics(exc: BaseException, *, class_only: bool = False) -> tuple[str, str, str]:
    """Exclude provider text and frames entirely for credentials and search."""
    name = _exception_identity(exc)
    if class_only:
        return name, "", ""
    frames = traceback.format_tb(exc.__traceback__, limit=-12)
    locations = [frame.splitlines()[0] for frame in frames]
    try:
        message = redact_diagnostic(str(exc))
    except Exception:
        message = "Exception message unavailable"
    return name, message, "\n".join(locations)


def private_exception(exc: BaseException) -> str:
    """Describe a credential or search failure without formatting its message."""
    return exception_diagnostics(exc, class_only=True)[0]


def log_credential_failure(logger: logging.Logger, user_id: str, exc: Exception) -> None:
    """Report a failed credential load without retaining credentials."""
    logger.warning(
        "Stored credentials failed to load user_id=%s: %s", user_id, private_exception(exc)
    )


def failure_reason(label: str, exc: Exception) -> str:
    """Build a bounded download failure reason for job status and logs."""
    return f"{label}: {type(exc).__name__}: {redact_diagnostic(str(exc), 200)}"


def _is_truthy(value: str | None) -> bool:
    if value is None:
        return False
    return value.strip().lower() in _TRUTHY_VALUES


def _resolve_level(
    *,
    default_level: str = "INFO",
    log_level_env: str = "LOG_LEVEL",
    debug_env: str = "DEBUG",
) -> int:
    configured = os.getenv(log_level_env, "").strip().lower()
    if configured:
        return _VALID_LEVEL_NAMES.get(configured, logging.INFO)

    if _is_truthy(os.getenv(debug_env)):
        return logging.DEBUG

    return _VALID_LEVEL_NAMES.get(default_level.strip().lower(), logging.INFO)


def configure_service_logger(
    service_name: str,
    *,
    default_level: str = "INFO",
    log_level_env: str = "LOG_LEVEL",
    debug_env: str = "DEBUG",
    fmt: str = _DEFAULT_FORMAT,
) -> logging.Logger:
    """Configure and return a named service logger."""
    level = _resolve_level(
        default_level=default_level,
        log_level_env=log_level_env,
        debug_env=debug_env,
    )
    logging.basicConfig(level=level, format=fmt)
    logger = logging.getLogger(service_name)
    logger.setLevel(level)
    return logger


_REQUEST_LOGGERS = ("uvicorn.access", "uvicorn.error", "uvicorn.asgi", "httpx")
_REQUEST_METHODS = frozenset(("GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"))


def _method(value: object) -> str:
    return value if isinstance(value, str) and value in _REQUEST_METHODS else "OTHER"


def _status(value: object) -> int | None:
    return value if type(value) is int and 100 <= value <= 599 else None


def _access_summary(record: logging.LogRecord) -> bool:
    args = record.args
    if not isinstance(args, tuple) or len(args) != 5:
        return False
    code = _status(args[4])
    if code is None:
        return False
    version = args[3] if args[3] in ("1.0", "1.1", "2", "3") else "-"
    # Uvicorn's AccessFormatter unpacks all five fields, even with a custom format.
    record.msg = '%s - "%s %s HTTP/%s" %d'
    target = args[2]
    path = target[:512].partition("?")[0].partition("#")[0] if isinstance(target, str) else "-"
    record.args = (
        "-",
        _method(args[1]),
        redact_diagnostic(path) if path.startswith("/") else "-",
        version,
        code,
    )
    return True


def _client_summary(record: logging.LogRecord) -> bool:
    args = record.args
    if not isinstance(args, tuple) or len(args) != 5:
        return False
    code = _status(args[3])
    if code is None:
        return False
    record.msg = "HTTP %s status %d"
    record.args = (_method(args[0]), code)
    return True


_SERVER_MESSAGES = frozenset(
    (
        "Server started",
        "Waiting for application startup.",
        "Application startup complete.",
        "Application startup failed. Exiting.",
        "Shutting down",
        "Waiting for application shutdown.",
        "Application shutdown complete.",
        "Application shutdown failed. Exiting.",
        "Invalid HTTP request received.",
    )
)


def _server_summary(record: logging.LogRecord) -> bool:
    # Keep errors, but suppress unrecognized WebSocket and request events.
    if record.levelno >= logging.ERROR or record.exc_text:
        try:
            record.msg = redact_diagnostic(record.getMessage())
        except Exception:
            record.msg = "Log message unavailable"
        record.args = ()
        return True
    message = record.msg if isinstance(record.msg, str) else ""
    if message in _SERVER_MESSAGES:
        record.args = ()
        return True
    if message in ("Started server process [%d]", "Finished server process [%d]"):
        args = record.args
        return isinstance(args, tuple) and len(args) == 1 and type(args[0]) is int
    record.args = ()
    if message.startswith("Uvicorn running on "):
        record.msg = "Uvicorn listening"
    elif record.levelno >= logging.WARNING:
        record.msg = "ASGI server warning"
    else:
        return False
    return True


class _RequestLogFilter(logging.Filter):
    """Keep transport outcomes without formatting request data or exception chains."""

    def filter(self, record: logging.LogRecord) -> bool:
        """Sanitize records before server and application handlers receive them."""
        record.exc_text = None
        if record.exc_info and record.exc_info[1] is not None:
            name, message, frames = exception_diagnostics(record.exc_info[1])
            record.exc_text = f"{frames}\n{name}: {message}".lstrip("\n")
            record.exc_info = None
        if record.stack_info:
            stack = record.stack_info.splitlines()
            headers = [line for line in stack if line.startswith('  File "')]
            record.stack_info = "\n".join(headers[-12:]) or redact_diagnostic(stack[0])
        for key in ("message", "color_message", "request_line", "client_addr", "status_code"):
            record.__dict__.pop(key, None)
        if record.name in ("uvicorn.error", "uvicorn.asgi"):
            return _server_summary(record)
        if record.name == "uvicorn.access":
            return _access_summary(record)
        if record.name == "httpx":
            return _client_summary(record)
        return True


def install_request_log_filters() -> None:
    """Apply request-safe logging to each emitting logger once per sidecar process."""
    # HTTP Core children inherit their level and can include redirect headers in DEBUG.
    transport = logging.getLogger("httpcore")
    if transport.level < logging.WARNING:
        transport.setLevel(logging.WARNING)
    for name in _REQUEST_LOGGERS:
        logger = logging.getLogger(name)
        if not any(isinstance(item, _RequestLogFilter) for item in logger.filters):
            logger.addFilter(_RequestLogFilter())


def with_log_context(logger: logging.Logger, **context: Any) -> logging.LoggerAdapter[Any]:
    """Attach persistent context fields to all emitted records."""
    return logging.LoggerAdapter(logger, context)
