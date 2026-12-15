"""Count statements in Python implementations without importing the submitted code."""

import ast
import hashlib
import json
import sys
from typing import TypedDict

_MAX_BYTES = 2 * 1024 * 1024
_MAX_NODES = 500_000
_Function = ast.FunctionDef | ast.AsyncFunctionDef | ast.Lambda


class _Measurement(TypedDict):
    name: str
    start: int
    end: int
    logical: int
    digest: str


def _describe(node: _Function, lines: list[bytes]) -> _Measurement:
    first = node.lineno
    last = node.end_lineno
    if last is None or node.end_col_offset is None:
        raise ValueError("Missing Python source range")
    if not isinstance(node, ast.Lambda) and node.decorator_list:
        first = min(first, node.decorator_list[0].lineno)
    # Python AST offsets count UTF-8 bytes. Include the decorators in the reviewed body.
    segment = lines[first - 1 : last]
    segment[-1] = segment[-1][: node.end_col_offset]
    segment[0] = segment[0][node.col_offset :]
    return {
        "name": "lambda" if isinstance(node, ast.Lambda) else node.name,
        "start": first,
        "end": last,
        "logical": int(isinstance(node, ast.Lambda)),
        "digest": hashlib.sha256(b"".join(segment)).hexdigest(),
    }


def _measure(text: str) -> list[_Measurement]:
    root = ast.parse(text)
    lines = text.encode().splitlines(keepends=True)
    pending: list[tuple[ast.AST, _Measurement | None, str]] = [(root, None, "")]
    rows: list[_Measurement] = []
    for _ in range(_MAX_NODES):
        if not pending:
            return sorted(rows, key=lambda row: row["start"])
        node, owner, scope = pending.pop()
        if owner is not None and isinstance(node, ast.stmt):
            owner["logical"] += 1
        if isinstance(node, _Function):
            owner = _describe(node, lines)
            if not isinstance(node, ast.Lambda) and ast.get_docstring(node) is not None:
                owner["logical"] -= 1
            owner["name"] = scope + owner["name"]
            scope = owner["name"] + "."
            rows.append(owner)
        elif isinstance(node, ast.ClassDef):
            scope += node.name + "."
        for child in reversed(list(ast.iter_child_nodes(node))):
            pending.append((child, owner, scope))
    raise ValueError("Function scan exceeded its syntax node limit")


def _main() -> int:
    source = sys.stdin.buffer.read(_MAX_BYTES + 1)
    if len(source) > _MAX_BYTES:
        return 1
    try:
        rows = _measure(source.decode("utf-8-sig").replace("\r\n", "\n"))
    except (SyntaxError, ValueError, RecursionError):
        return 1
    json.dump(rows, sys.stdout)
    return 0


if __name__ == "__main__":
    sys.exit(_main())
