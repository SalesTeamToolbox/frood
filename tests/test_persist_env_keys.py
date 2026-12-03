"""tests/test_persist_env_keys.py — tests for core.env_persist.persist_env_keys.

Never touches the real home, a real .env, or the network. Uses tmp_path and fake
keys like "test-key-123". Asserts no key value ever appears on stdout/stderr or
in logged output.
"""

from __future__ import annotations

import logging
import os
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

import pytest

# Import the module under test directly (not frood, to avoid import-time side
# effects such as writing the repo .env).
from core.env_persist import API_KEYS, persist_env_keys

FAKE_KEY = "test-key-123"


def _write_env(path: Path, text: str) -> None:
    path.write_text(text, encoding="utf-8")


def test_new_key_appended(tmp_path):
    env_file = tmp_path / ".env"
    _write_env(env_file, "# comment\nOTHER_KEY=abc\n")
    result = persist_env_keys(env_file, {"ZEN_API_KEY": FAKE_KEY})
    assert result["written"] is True
    assert "ZEN_API_KEY" in result["added"]
    assert result["conflicts"] == []
    text = env_file.read_text(encoding="utf-8")
    assert f"ZEN_API_KEY={FAKE_KEY}\n" in text
    assert "# comment\n" in text
    assert "OTHER_KEY=abc\n" in text


def test_existing_key_not_overwritten(tmp_path):
    env_file = tmp_path / ".env"
    _write_env(env_file, "ZEN_API_KEY=durable-value\n")
    result = persist_env_keys(env_file, {"ZEN_API_KEY": FAKE_KEY})
    assert result["written"] is False
    assert result["added"] == []
    assert "ZEN_API_KEY" in result["conflicts"]
    assert env_file.read_text(encoding="utf-8") == "ZEN_API_KEY=durable-value\n"


def test_comment_and_blank_lines_kept(tmp_path):
    env_file = tmp_path / ".env"
    _write_env(env_file, "# header\n\nEXISTING=keep\n# middle\n")
    persist_env_keys(env_file, {"ZEN_API_KEY": FAKE_KEY})
    text = env_file.read_text(encoding="utf-8")
    assert text.startswith("# header\n\nEXISTING=keep\n# middle\n")
    assert f"ZEN_API_KEY={FAKE_KEY}\n" in text


def test_no_duplicate_key_lines(tmp_path):
    env_file = tmp_path / ".env"
    _write_env(env_file, "ZEN_API_KEY=first\nZEN_API_KEY=second\n")
    persist_env_keys(env_file, {"ZEN_API_KEY": FAKE_KEY})
    text = env_file.read_text(encoding="utf-8")
    # No new ZEN_API_KEY line appended; count of ZEN_API_KEY= lines unchanged.
    assert text.count("ZEN_API_KEY=") == 2


def test_nothing_written_when_unchanged(tmp_path):
    env_file = tmp_path / ".env"
    _write_env(env_file, f"ZEN_API_KEY={FAKE_KEY}\n")
    mtime_before = env_file.stat().st_mtime_ns
    result = persist_env_keys(env_file, {"ZEN_API_KEY": FAKE_KEY})
    assert result["written"] is False
    assert result["added"] == []
    assert env_file.stat().st_mtime_ns == mtime_before


def test_mode_0600_created_and_preserved(tmp_path):
    env_file = tmp_path / ".env"
    # New file created at 0600.
    result = persist_env_keys(env_file, {"ZEN_API_KEY": FAKE_KEY})
    assert stat.S_IMODE(env_file.stat().st_mode) == 0o600
    assert result["written"] is True
    # Existing mode preserved (widening never happens).
    os.chmod(env_file, 0o600)
    mtime = env_file.stat().st_mtime_ns
    result = persist_env_keys(env_file, {"NVIDIA_API_KEY": FAKE_KEY})
    assert stat.S_IMODE(env_file.stat().st_mode) == 0o600
    assert result["written"] is True


def test_no_key_value_in_output(tmp_path, caplog):
    env_file = tmp_path / ".env"
    _write_env(env_file, "OTHER=keep\n")
    with caplog.at_level(logging.DEBUG):
        persist_env_keys(env_file, {"ZEN_API_KEY": FAKE_KEY})
    captured = caplog.text + ""
    assert FAKE_KEY not in captured


def test_export_line_parsed_no_duplicate(tmp_path):
    env_file = tmp_path / ".env"
    _write_env(env_file, "export ZEN_API_KEY=durable-value\n")
    result = persist_env_keys(env_file, {"ZEN_API_KEY": FAKE_KEY})
    assert result["written"] is False
    assert "ZEN_API_KEY" in result["conflicts"]
    text = env_file.read_text(encoding="utf-8")
    assert text.count("ZEN_API_KEY=") == 1


def test_value_with_hash_and_space_is_quoted(tmp_path):
    env_file = tmp_path / ".env"
    persist_env_keys(env_file, {"ZEN_API_KEY": "key with # and space"})
    text = env_file.read_text(encoding="utf-8")
    assert 'ZEN_API_KEY="key with # and space"' in text


def test_all_known_keys_deduped():
    assert len(API_KEYS) == len(set(API_KEYS))


def test_failing_write_leaves_old_env_intact(tmp_path, monkeypatch):
    env_file = tmp_path / ".env"
    _write_env(env_file, "ZEN_API_KEY=durable-value\n")
    original = env_file.read_text(encoding="utf-8")

    def boom(*a, **k):
        raise OSError("disk full")

    monkeypatch.setattr(tempfile, "mkstemp", boom)
    with pytest.raises(OSError):
        persist_env_keys(env_file, {"NVIDIA_API_KEY": FAKE_KEY})
    assert env_file.read_text(encoding="utf-8") == original


# ─── frood.py import-time behavior (subprocess, scratch copy) ───────────────


def _write_dotenv_probe(scratch: Path) -> Path:
    """Write a probe (living in the scratch dir) that imports the scratch copy
    of frood.py beside a fake .env and reports .env precedence plus whether
    the import wrote the .env. Modeled on probe3-model.py."""
    probe = scratch / "probe_dotenv.py"
    probe.write_text(
        "import importlib.util, os, sys, warnings\n"
        "from pathlib import Path\n"
        'warnings.simplefilter("ignore")\n'
        "here = Path(__file__).resolve().parent\n"
        'for k in ("ZEN_API_KEY", "NVIDIA_API_KEY", "OPENROUTER_API_KEY", "ANTHROPIC_API_KEY",\n'
        '          "OPENAI_API_KEY", "GEMINI_API_KEY", "JWT_SECRET", "DASHBOARD_USERNAME"):\n'
        "    os.environ.pop(k, None)\n"
        'os.environ["GEMINI_API_KEY"] = "probe-fake-gemini-not-real"\n'
        "sys.path.append(sys.argv[1])  # worktree, AFTER the scratch dir\n"
        'before = (here / ".env").read_bytes()\n'
        'origin = importlib.util.find_spec("frood").origin\n'
        "if Path(origin).resolve().parent != here:\n"
        '    sys.exit("ABORT before import: frood would resolve outside the scratch dir")\n'
        "import frood\n"
        'after = (here / ".env").read_bytes()\n'
        "s = frood.settings\n"
        'V = "probe-jwt-secret-not-real-0123456789abcdef"\n'
        'print("settings.jwt_secret == dotenv value:", s.jwt_secret == V)\n'
        'print("dotenv byte-identical after import:", before == after)\n',
        encoding="utf-8",
    )
    return probe


def _run_dotenv_probe(tmp_path: Path) -> subprocess.CompletedProcess:
    """Copy frood.py to a scratch dir beside a fake .env, run the probe in a
    subprocess with a timeout, return the result."""
    repo_root = Path(__file__).resolve().parents[1]
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    shutil.copy(repo_root / "frood.py", scratch / "frood.py")
    (scratch / ".env").write_text(
        "JWT_SECRET=probe-jwt-secret-not-real-0123456789abcdef\nDASHBOARD_USERNAME=probe-user\n",
        encoding="utf-8",
    )
    probe = _write_dotenv_probe(scratch)
    env = os.environ.copy()
    env["GEMINI_API_KEY"] = "probe-fake-gemini-not-real"
    return subprocess.run(
        [sys.executable, str(probe), str(repo_root)],
        cwd=scratch,
        capture_output=True,
        text=True,
        env=env,
        timeout=120,
    )


def test_dotenv_precedence_at_import(tmp_path):
    """load_dotenv runs before core.config builds the settings singleton, so
    .env-only keys still load at startup (override=False keeps the process
    environment on top)."""
    proc = _run_dotenv_probe(tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert "settings.jwt_secret == dotenv value: True" in proc.stdout


def test_import_frood_leaves_dotenv_byte_identical(tmp_path):
    """Importing frood with a fake GEMINI_API_KEY in the environment leaves
    the scratch .env byte-identical: nothing is written at import time."""
    proc = _run_dotenv_probe(tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert "dotenv byte-identical after import: True" in proc.stdout


def test_persist_env_keys_failure_warns_once_no_keys(tmp_path, monkeypatch, capsys):
    """main()'s persist_env_keys call is guarded: OSError and UnicodeError log
    one warning to stderr (never stdout) with no key names or values and do not
    crash startup."""
    monkeypatch.chdir(tmp_path)
    import frood

    env_file = tmp_path / ".env"

    def boom(*a, **k):
        raise OSError("disk full")

    monkeypatch.setattr(frood, "persist_env_keys", boom)
    frood._persist_env_keys_safely(env_file)

    def unicode_boom(*a, **k):
        raise UnicodeError("bad bytes")

    monkeypatch.setattr(frood, "persist_env_keys", unicode_boom)
    frood._persist_env_keys_safely(env_file)
    captured = capsys.readouterr()
    assert "Failed to persist environment keys into .env" in captured.err
    assert captured.out == ""  # never stdout
    from core.env_persist import API_KEYS

    for key in API_KEYS:
        assert key not in captured.err  # no key names, no key values
    assert captured.err.count("Failed to persist environment keys into .env") == 2


# ─── frood.py main() must not persist .env for subcommands ─────────────────


def test_cli_help_leaves_scratch_env_byte_identical(tmp_path):
    """Running the scratch copy of frood.py with --help must not write .env.

    The persist call now lives only in main()'s default else-branch, so --help
    (which exits inside parse_args) never touches .env. Everything runs against
    a scratch copy in tmp_path: the real checkout .env is never read or
    written.
    """
    repo_root = Path(__file__).resolve().parents[1]
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    shutil.copy(repo_root / "frood.py", scratch / "frood.py")
    env_file = scratch / ".env"
    env_text = "# scratch .env\nOTHER=keep\n"
    env_file.write_text(env_text, encoding="utf-8")
    before = env_file.read_bytes()

    env = os.environ.copy()
    for key in (
        "ZEN_API_KEY",
        "NVIDIA_API_KEY",
        "OPENROUTER_API_KEY",
        "ANTHROPIC_API_KEY",
        "OPENAI_API_KEY",
        "GEMINI_API_KEY",
        "JWT_SECRET",
        "DASHBOARD_USERNAME",
    ):
        env.pop(key, None)
    env["GEMINI_API_KEY"] = "scratch-fake-gemini-not-real"
    env["PYTHONPATH"] = str(repo_root)

    proc = subprocess.run(
        [sys.executable, "frood.py", "--help"],
        cwd=scratch,
        capture_output=True,
        text=True,
        env=env,
        timeout=60,
    )
    assert proc.returncode == 0, proc.stderr
    assert env_file.read_bytes() == before


def test_cli_setup_does_not_persist_env_keys(monkeypatch):
    """main() with `cli-setup` must not call persist_env_keys.

    The persist call lives only in the default else-branch, so subcommands
    (cli-setup, --help, backup, restore, clone) never write .env. Never writes
    the real checkout .env: persist is replaced by a recorder.
    """
    import frood

    calls: list = []

    def recorder(*a, **k):
        calls.append((a, k))

    monkeypatch.setattr(frood, "persist_env_keys", recorder)

    class _StubCliSetupHandler:
        def run(self, args):
            return None

    monkeypatch.setattr(frood, "CliSetupCommandHandler", _StubCliSetupHandler)

    old_argv = sys.argv
    sys.argv = ["frood.py", "cli-setup"]
    try:
        frood.main()
    except SystemExit:
        pass
    finally:
        sys.argv = old_argv

    assert calls == [], f"persist_env_keys was called for cli-setup: {calls!r}"
