"""Behavior tests for the script that installs Essentia on each architecture."""

import hashlib
import os
import subprocess
from pathlib import Path

import pytest

INSTALL_SCRIPT = Path(__file__).resolve().parents[1] / "essentia-arm64" / "install.sh"
WHEEL = "essentia_tensorflow-1-cp314-cp314-manylinux_2_28_aarch64.whl"
LOCK = """# header
async-timeout==5.0.1 \\
    --hash=sha256:aa
essentia-tensorflow==2.1b6.dev1438 \\
    --hash=sha256:bb \\
    --hash=sha256:cc
    # via -r requirements.txt
numpy==2.5.5 \\
    --hash=sha256:dd
"""
FAKE_PYTHON = """#!/bin/sh
echo "$*" >> "$CALLS"
for argument in "$@"; do
    case "$argument" in *.lock | /tmp/*) [ -f "$argument" ] && cat "$argument" >> "$LOCKS" ;; esac
done
exit 0
"""


@pytest.fixture
def run_install(tmp_path):
    """Run the script with a fake pip and a chosen machine type."""

    def run(machine: str, wheel: bytes | None = b"wheel", expected: bytes = b"wheel"):
        commands, wheels = tmp_path / "bin", tmp_path / "wheels"
        commands.mkdir()
        wheels.mkdir()
        for name, body in {"python3": FAKE_PYTHON, "uname": f"#!/bin/sh\necho {machine}\n"}.items():
            (commands / name).write_text(body)
            (commands / name).chmod(0o755)
        if wheel is not None:
            (wheels / WHEEL).write_bytes(wheel)
            (wheels / "unlisted-1-py3-none-any.whl").write_bytes(b"unlisted")
        digest = hashlib.sha256(expected).hexdigest()
        (wheels / "SHA256SUMS").write_text(f"{digest}  {WHEEL}\n")
        lock, calls, locks = (tmp_path / name for name in ("in.lock", "calls", "locks"))
        lock.write_text(LOCK)
        result = subprocess.run(  # noqa: S603 -- repository script with test-owned paths
            [str(INSTALL_SCRIPT), str(lock), str(wheels)],
            env={
                "PATH": f"{commands}:{os.environ['PATH']}",
                "CALLS": str(calls),
                "LOCKS": str(locks),
            },
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        return (
            result,
            calls.read_text() if calls.exists() else "",
            locks.read_text() if locks.exists() else "",
        )

    return run


def test_amd64_installs_the_whole_lock(run_install):
    """The published wheel stays in place on amd64."""
    result, calls, installed = run_install("x86_64", wheel=None)
    assert result.returncode == 0, result.stderr
    assert "--require-hashes" in calls
    assert installed == LOCK
    assert ".whl" not in calls


def test_arm64_replaces_only_the_essentia_entry(run_install):
    """All other packages keep their pins and hashes on ARM64."""
    result, calls, installed = run_install("aarch64")
    assert result.returncode == 0, result.stderr
    assert "essentia-tensorflow" not in installed
    assert "sha256:bb" not in installed
    assert "async-timeout==5.0.1" in installed
    assert "numpy==2.5.5 \\\n    --hash=sha256:dd" in installed
    commands = calls.splitlines()
    assert "--require-hashes" in commands[0]
    assert "--no-index --no-deps" in commands[1]
    assert commands[1].endswith(WHEEL)
    assert "unlisted" not in calls
    assert commands[2].endswith("pip check")


@pytest.mark.parametrize(
    ("machine", "wheel"),
    [("aarch64", b"changed"), ("aarch64", None), ("riscv64", b"wheel")],
    ids=["changed-wheel", "missing-wheel", "unsupported-machine"],
)
def test_install_fails_before_pip_runs(run_install, machine, wheel):
    """A wrong wheel or an unknown machine stops the build."""
    result, calls, _ = run_install(machine, wheel=wheel)
    assert result.returncode != 0
    assert calls == ""
