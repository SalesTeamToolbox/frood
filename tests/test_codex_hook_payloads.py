"""Tests for Codex (codex-cli 0.177) hook-payload compatibility.

These tests feed recorded Codex hook payloads (shapes from the Mandate) to the
Frood hook scripts on stdin — `codex` itself is never invoked in tests.

Covers:
- hook_compat.patch_paths: Add / Update / Delete / Move-to headers,
  relative vs absolute paths, CRLF line endings
- hook_compat.edited_paths: Write / Edit (file_path) and apply_patch alike
- security-gate.py: apply_patch that adds/updates/deletes/moves-to a security
  file is blocked (exit 2, same as Write/Edit); ordinary files pass;
  Bash and Write/Edit payloads keep today's exit codes
- format-on-write.py: apply_patch runs ruff on each .py it names
- `cd "${CLAUDE_PROJECT_DIR:-.}" && true` exits 0 with CLAUDE_PROJECT_DIR
  unset and with it empty (the Codex failure mode this ticket fixes)
"""

import io
import json
import os
import subprocess
import sys
from pathlib import Path
from unittest.mock import patch

import pytest

# ---------------------------------------------------------------------------
# Helpers: load the hook modules by file path (they are stdlib-only)
# ---------------------------------------------------------------------------

HOOKS = Path(__file__).resolve().parent.parent / ".claude" / "hooks"


def _load(name: str):
    import importlib.util

    path = HOOKS / f"{name}.py"
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def _run(mod, event: dict) -> int:
    """Feed a hook event JSON on stdin and return the hook's exit code."""
    old_stdin, old_stderr = sys.stdin, sys.stderr
    sys.stdin = io.StringIO(json.dumps(event))
    captured = io.StringIO()
    sys.stderr = captured
    try:
        with pytest.raises(SystemExit) as exc_info:
            mod.main()
        code = exc_info.value.code
    finally:
        sys.stdin, sys.stderr = old_stdin, old_stderr
    return 0 if code is None else int(code), captured.getvalue()


# ---------------------------------------------------------------------------
# hook_compat
# ---------------------------------------------------------------------------


class TestPatchPaths:
    def setup_method(self):
        self.hook = _load("hook_compat")
        self.patch_paths = self.hook.patch_paths

    def test_add_file_relative(self):
        assert self.patch_paths(
            "*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch\n", "/proj"
        ) == [
            "/proj/a.txt",
        ]

    def test_update_file_relative(self):
        assert self.patch_paths("*** Update File: core/sandbox.py\n-old\n+new\n", "/proj") == [
            "/proj/core/sandbox.py",
        ]

    def test_delete_file_relative(self):
        assert self.patch_paths("*** Delete File: tools/shell.py\n", "/proj") == [
            "/proj/tools/shell.py",
        ]

    def test_move_to_after_update(self):
        text = "*** Update File: core/old.py\n-old\n*** Move to: core/sandbox.py\n+new\n"
        assert self.patch_paths(text, "/proj") == [
            "/proj/core/old.py",
            "/proj/core/sandbox.py",
        ]

    def test_absolute_path_unchanged(self):
        assert self.patch_paths("*** Add File: /abs/path/x.py\n+x\n", "/proj") == [
            "/abs/path/x.py",
        ]

    def test_crlf_line_endings(self):
        text = "*** Begin Patch\r\n*** Add File: core/sandbox.py\r\n+secret\r\n*** End Patch\r\n"
        assert self.patch_paths(text, "/proj") == ["/proj/core/sandbox.py"]

    def test_dedup_preserves_first_seen_order(self):
        text = "*** Add File: a.txt\n*** Update File: a.txt\n*** Delete File: a.txt\n"
        assert self.patch_paths(text, "/proj") == ["/proj/a.txt"]

    def test_empty_patch(self):
        assert self.patch_paths("", "/proj") == []
        assert self.patch_paths("*** Begin Patch\n*** End Patch\n", "/proj") == []


class TestEditedPaths:
    def setup_method(self):
        self.hook = _load("hook_compat")
        self.edited_paths = self.hook.edited_paths

    def test_write_absolute(self):
        assert self.edited_paths(
            {"tool_name": "Write", "tool_input": {"file_path": "/proj/core/sandbox.py"}}
        ) == ["/proj/core/sandbox.py"]

    def test_write_relative_to_cwd(self):
        assert self.edited_paths(
            {"tool_name": "Write", "tool_input": {"file_path": "tools/shell.py"}, "cwd": "/proj"}
        ) == ["/proj/tools/shell.py"]

    def test_edit_absolute(self):
        assert self.edited_paths(
            {"tool_name": "Edit", "tool_input": {"file_path": "/proj/core/config.py"}}
        ) == ["/proj/core/config.py"]

    def test_apply_patch_add(self):
        assert self.edited_paths(
            {
                "tool_name": "apply_patch",
                "tool_input": {
                    "command": "*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch"
                },
                "cwd": "/proj",
            }
        ) == ["/proj/a.txt"]

    def test_apply_patch_move_to(self):
        assert self.edited_paths(
            {
                "tool_name": "apply_patch",
                "tool_input": {
                    "command": "*** Update File: core/old.py\n-old\n*** Move to: core/sandbox.py\n+new\n"
                },
                "cwd": "/proj",
            }
        ) == ["/proj/core/old.py", "/proj/core/sandbox.py"]

    def test_bash_returns_empty(self):
        assert self.edited_paths({"tool_name": "Bash", "tool_input": {"command": "echo hi"}}) == []

    def test_write_empty_file_path_returns_empty(self):
        assert self.edited_paths({"tool_name": "Write", "tool_input": {}}) == []


# ---------------------------------------------------------------------------
# security-gate
# ---------------------------------------------------------------------------


SECURITY_PATCH_ADD = {
    "tool_name": "apply_patch",
    "tool_input": {
        "command": "*** Begin Patch\n*** Add File: core/sandbox.py\n+secret\n*** End Patch"
    },
    "cwd": "/proj",
}
ORDINARY_PATCH = {
    "tool_name": "apply_patch",
    "tool_input": {
        "command": "*** Begin Patch\n*** Add File: tools/normal.py\n+print(1)\n*** End Patch"
    },
    "cwd": "/proj",
}


class TestSecurityGateCodex:
    def setup_method(self):
        self.gate = _load("security-gate")

    def test_write_security_file_blocked(self):
        code, err = _run(
            self.gate,
            {"tool_name": "Write", "tool_input": {"file_path": "/proj/core/sandbox.py"}},
        )
        assert code == 2
        assert "BLOCKED" in err
        assert "core/sandbox.py" in err

    def test_lowercase_write_security_file_blocked(self):
        """Lowercase 'write' (declared in the gate) must still block security files."""
        code, err = _run(
            self.gate,
            {"tool_name": "write", "tool_input": {"file_path": "/proj/core/sandbox.py"}},
        )
        assert code == 2
        assert "BLOCKED" in err

    def test_lowercase_edit_security_file_blocked(self):
        """Lowercase 'edit' (declared in the gate) must still block security files."""
        code, err = _run(
            self.gate,
            {"tool_name": "edit", "tool_input": {"file_path": "/proj/dashboard/auth.py"}},
        )
        assert code == 2
        assert "BLOCKED" in err

    def test_lowercase_write_ordinary_file_allowed(self):
        code, _ = _run(
            self.gate,
            {"tool_name": "write", "tool_input": {"file_path": "/proj/tools/normal.py"}},
        )
        assert code == 0

    def test_write_ordinary_file_allowed(self):
        code, _ = _run(
            self.gate,
            {"tool_name": "Write", "tool_input": {"file_path": "/proj/tools/normal.py"}},
        )
        assert code == 0

    def test_edit_security_file_blocked(self):
        code, _ = _run(
            self.gate,
            {"tool_name": "Edit", "tool_input": {"file_path": "/proj/dashboard/auth.py"}},
        )
        assert code == 2

    def test_bash_rm_security_file_blocked(self):
        code, _ = _run(
            self.gate,
            {"tool_name": "Bash", "tool_input": {"command": "rm -f core/sandbox.py"}},
        )
        assert code == 2

    def test_bash_ordinary_allowed(self):
        code, _ = _run(self.gate, {"tool_name": "Bash", "tool_input": {"command": "echo hello"}})
        assert code == 0

    def test_apply_patch_add_security_blocked(self):
        code, err = _run(self.gate, SECURITY_PATCH_ADD)
        assert code == 2
        assert "BLOCKED" in err

    def test_apply_patch_update_security_blocked(self):
        event = {
            "tool_name": "apply_patch",
            "tool_input": {
                "command": "*** Begin Patch\n*** Update File: core/sandbox.py\n-old\n+new\n*** End Patch"
            },
            "cwd": "/proj",
        }
        code, _ = _run(self.gate, event)
        assert code == 2

    def test_apply_patch_delete_security_blocked(self):
        event = {
            "tool_name": "apply_patch",
            "tool_input": {
                "command": "*** Begin Patch\n*** Delete File: core/sandbox.py\n*** End Patch"
            },
            "cwd": "/proj",
        }
        code, _ = _run(self.gate, event)
        assert code == 2

    def test_apply_patch_move_to_security_blocked(self):
        event = {
            "tool_name": "apply_patch",
            "tool_input": {
                "command": "*** Update File: core/other.py\n-old\n*** Move to: core/sandbox.py\n+new\n*** End Patch"
            },
            "cwd": "/proj",
        }
        code, _ = _run(self.gate, event)
        assert code == 2

    def test_apply_patch_ordinary_allowed(self):
        code, _ = _run(self.gate, ORDINARY_PATCH)
        assert code == 0

    def test_apply_patch_crlf_security_blocked(self):
        event = {
            "tool_name": "apply_patch",
            "tool_input": {
                "command": "*** Begin Patch\r\n*** Add File: core/sandbox.py\r\n+secret\r\n*** End Patch\r\n"
            },
            "cwd": "/proj",
        }
        code, _ = _run(self.gate, event)
        assert code == 2


# ---------------------------------------------------------------------------
# format-on-write
# ---------------------------------------------------------------------------


class TestFormatOnWriteCodex:
    def _load_fmt(self):
        return _load("format-on-write")

    def _event(self, tmp: Path, command: str) -> dict:
        return {
            "tool_name": "apply_patch",
            "tool_input": {"command": command},
            "cwd": str(tmp),
        }

    def test_apply_patch_runs_ruff_on_named_py(self, tmp_path):
        fmt = self._load_fmt()
        py_file = tmp_path / "new_module.py"
        py_file.write_text("x=1\n")
        patch_text = f"*** Begin Patch\n*** Add File: {py_file.name}\n+x = 1\n*** End Patch\n"
        with (
            patch.object(fmt, "find_ruff", return_value="/fake/ruff"),
            patch.object(fmt, "run_ruff", return_value=(0, "", "")) as mock_run,
        ):
            code, _ = _run(fmt, self._event(tmp_path, patch_text))
        assert code == 0
        # ruff format must have been invoked on the absolute path of the .py
        args = mock_run.call_args_list[0]
        assert args.args[1] == ["format", str(py_file)]

    def test_apply_patch_skips_non_py(self, tmp_path):
        fmt = self._load_fmt()
        patch_text = "*** Begin Patch\n*** Add File: notes.txt\n+hi\n*** End Patch\n"
        with (
            patch.object(fmt, "find_ruff", return_value="/fake/ruff"),
            patch.object(fmt, "run_ruff", return_value=(0, "", "")) as mock_run,
        ):
            code, _ = _run(fmt, self._event(tmp_path, patch_text))
        assert code == 0
        mock_run.assert_not_called()


# ---------------------------------------------------------------------------
# Portable hook command prefix (the Codex cd "" failure mode)
# ---------------------------------------------------------------------------


def test_cd_portable_prefix_with_variable_unset():
    env = dict(os.environ)
    env.pop("CLAUDE_PROJECT_DIR", None)
    result = subprocess.run(
        ["bash", "-c", 'cd "${CLAUDE_PROJECT_DIR:-.}" && true'],
        env=env,
        capture_output=True,
        timeout=10,
    )
    assert result.returncode == 0, result.stderr.decode()


def test_cd_portable_prefix_with_variable_empty():
    env = dict(os.environ)
    env["CLAUDE_PROJECT_DIR"] = ""
    result = subprocess.run(
        ["bash", "-c", 'cd "${CLAUDE_PROJECT_DIR:-.}" && true'],
        env=env,
        capture_output=True,
        timeout=10,
    )
    assert result.returncode == 0, result.stderr.decode()


def test_cd_portable_prefix_with_variable_set():
    env = dict(os.environ)
    env["CLAUDE_PROJECT_DIR"] = str(Path(__file__).resolve().parent.parent)
    result = subprocess.run(
        ["bash", "-c", 'cd "${CLAUDE_PROJECT_DIR:-.}" && true'],
        env=env,
        capture_output=True,
        timeout=10,
    )
    assert result.returncode == 0, result.stderr.decode()
