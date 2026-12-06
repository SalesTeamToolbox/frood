"""Tests for the hermetic provider-environment fixture in tests/conftest.py.

The autouse fixture _hermetic_provider_env scrubs every provider credential and
base URL that core.config.Settings.from_env() reads from os.environ at every
test start, so a test never inherits a real key (or a real base URL) from the
surrounding shell. A test's own monkeypatch.setenv still works because it runs
after the fixture.
"""

import os
import subprocess
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

# Planted here (after conftest's import-time scrub ran) to prove the per-test
# autouse fixture strips inherited/leaked keys at test start.
os.environ["FOO_API_KEY"] = "planted-key"
os.environ["ZEN_BASE_URL"] = "https://planted.example/v1"


def test_inherited_provider_env_is_gone_inside_test():
    """A planted FOO_API_KEY / ZEN_BASE_URL is gone inside the test."""
    assert "FOO_API_KEY" not in os.environ
    assert "ZEN_BASE_URL" not in os.environ


def test_own_setenv_still_works(monkeypatch):
    """A test's own monkeypatch.setenv still works (runs after the fixture)."""
    monkeypatch.setenv("FOO_API_KEY", "fake-secret")
    assert os.environ["FOO_API_KEY"] == "fake-secret"
    assert "ZEN_BASE_URL" not in os.environ


def test_gate_check_scrub_keeps_token_and_does_not_run_make():
    """source ops/gate-check.sh; scrub_provider_env; compgen -e

    With FOO_API_KEY, ZEN_BASE_URL, GATEWAY_NVIDIA_BASE_URL and
    FROOD_GATEWAY_TOKEN planted in the child env: the first three are gone,
    the token is kept, and sourcing does NOT run make (no exec make check).
    """
    env = dict(os.environ)
    env["FOO_API_KEY"] = "x"
    env["ZEN_BASE_URL"] = "https://example.com/zen"
    env["GATEWAY_NVIDIA_BASE_URL"] = "https://example.com/nvidia"
    env["FROOD_GATEWAY_TOKEN"] = "keep-me"
    script = "source ops/gate-check.sh; scrub_provider_env; compgen -e"
    t0 = time.monotonic()
    r = subprocess.run(
        ["bash", "-c", script],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
    )
    elapsed = time.monotonic() - t0
    assert r.returncode == 0, r.stderr
    names = set(r.stdout.split())
    assert "FOO_API_KEY" not in names, r.stdout
    assert "ZEN_BASE_URL" not in names, r.stdout
    assert "GATEWAY_NVIDIA_BASE_URL" not in names, r.stdout
    assert "FROOD_GATEWAY_TOKEN" in names, r.stdout  # token kept, not a *_API_KEY
    # sourcing does not run make: it returns immediately with compgen output
    assert elapsed < 10, f"took {elapsed}s (did make run?)"
    assert "make" not in r.stdout and "make" not in r.stderr, (r.stdout, r.stderr)


def test_sourcing_gate_check_does_not_add_errexit():
    """Sourcing ops/gate-check.sh must not flip the caller's shell options.

    ops/train.sh sources it with `set -uo pipefail` only (no errexit), so
    gate-check.sh's `set -euo pipefail` must live inside the executed-only
    branch; otherwise every unguarded non-zero command in train.sh (run_test_file,
    lint, ...) exits the train at once with no receipt and no lock release.
    """
    script = (
        "set -uo pipefail; "
        "before=$-; "
        ". ops/gate-check.sh; "
        "after=$-; "
        'printf "%s\\n%s" "$before" "$after"'
    )
    r = subprocess.run(
        ["bash", "-c", script],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert r.returncode == 0, r.stderr
    lines = r.stdout.splitlines()
    assert len(lines) == 2, lines
    before, after = lines[0], lines[1]
    assert before == after, f"options changed by sourcing: {before!r} -> {after!r}"
    assert "e" not in after, f"errexit (-e) added by sourcing gate-check.sh: {after!r}"
