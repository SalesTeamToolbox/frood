"""Tests for ops/install.mjs VENDORED manifest after root bin/ cleanup (M3).

Verifies:
- ``node ops/install.mjs --check`` exits 0 and prints ``check: OK``
- none of the 13 deleted root ``bin/`` files exists
- none of the 13 appears in ``VENDORED``
- README.md names ``orchestrator/bin/...`` for the three moved rows and no
  table row starts with ``| **`bin/``
"""

from __future__ import annotations

import os
import subprocess
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]

# The 13 root bin/ copies deleted in M3 (root-bin-cleanup).
DELETED_BIN = [
    "board.mjs",
    "check-routing.mjs",
    "desk.mjs",
    "handoff.mjs",
    "no-window.mjs",
    "oc-worker.mjs",
    "outcome.mjs",
    "pool-health.mjs",
    "proc-tree.mjs",
    "router-health.mjs",
    "session-title.mjs",
    "usage.mjs",
    "verdict-gate.mjs",
]


def _run_check() -> subprocess.CompletedProcess:
    return subprocess.run(
        ["node", "ops/install.mjs", "--check"],
        cwd=REPO,
        capture_output=True,
        text=True,
        timeout=60,
    )


def test_install_check_ok():
    result = _run_check()
    assert result.returncode == 0, result.stderr
    assert "check: OK" in result.stdout, result.stdout + result.stderr


def test_deleted_bin_files_do_not_exist():
    """Fail-before: on base these 13 files exist, so this assertion fails."""
    for name in DELETED_BIN:
        assert not (REPO / "bin" / name).exists(), f"{name} should have been deleted"


def test_vendored_has_no_deleted_bin_entries():
    install_mjs = (REPO / "ops" / "install.mjs").read_text()
    for name in DELETED_BIN:
        assert f"bin/{name}" not in install_mjs, f"bin/{name} should be removed from VENDORED"


def test_readme_names_orchestrator_bin():
    readme = (REPO / "README.md").read_text()
    assert "orchestrator/bin/oc-worker.mjs" in readme
    assert "orchestrator/bin/board.mjs" in readme
    assert "orchestrator/bin/router-health.mjs" in readme
    for line in readme.splitlines():
        assert not line.startswith("| **`bin/"), f"README table row references root bin/: {line}"


def _run_global(tmp_path: Path, *args: str) -> subprocess.CompletedProcess:
    env = {**os.environ, "ORCH_HOME": str(tmp_path)}
    return subprocess.run(
        ["node", "ops/install.mjs", "--global", *args],
        cwd=REPO,
        capture_output=True,
        text=True,
        timeout=60,
        env=env,
    )


def test_global_writes_claude_and_opencode_copies(tmp_path):
    """--global writes every /frood-* command to ~/.claude/commands and
    frood-cc.md (only) to ~/.config/opencode/commands, running the repo launcher."""
    result = _run_global(tmp_path)
    assert result.returncode == 0, result.stderr
    claude_cc = tmp_path / ".claude" / "commands" / "frood-cc.md"
    opencode_cc = tmp_path / ".config" / "opencode" / "commands" / "frood-cc.md"
    assert claude_cc.exists()
    assert opencode_cc.exists()
    # Only frood-cc goes to OpenCode.
    assert sorted(p.name for p in (tmp_path / ".config" / "opencode" / "commands").iterdir()) == [
        "frood-cc.md"
    ]
    # Both copies name the rendered repo root (renderGlobal's note) and the
    # launcher; the repo-local source stays relative (runnable in the
    # checkout) while the OpenCode copy carries the absolute launcher path
    # so it works from any directory.
    for copy in (claude_cc, opencode_cc):
        text = copy.read_text(encoding="utf-8")
        assert "frood-cc-launcher.py" in text, copy
        assert f"Frood repo root: `{REPO}`" in text, copy
        assert "frood-wt/frood-cc-takeover" not in text, copy
        assert "{{ORCH_REPO}}" not in text, copy
    assert "python3 frood-cc-launcher.py $ARGUMENTS" in claude_cc.read_text(encoding="utf-8")
    assert f"python3 {REPO}/frood-cc-launcher.py $ARGUMENTS" in opencode_cc.read_text(
        encoding="utf-8"
    )


def test_global_check_reports_opencode_drift(tmp_path):
    """--global --check reports drift when the OpenCode copy is edited."""
    assert _run_global(tmp_path).returncode == 0
    opencode_cc = tmp_path / ".config" / "opencode" / "commands" / "frood-cc.md"
    opencode_cc.write_text(
        opencode_cc.read_text(encoding="utf-8") + "\nlocal edit\n", encoding="utf-8"
    )
    result = _run_global(tmp_path, "--check")
    assert result.returncode == 1, result.stdout + result.stderr
    assert "DRIFT" in result.stdout
    assert str(opencode_cc) in result.stdout
