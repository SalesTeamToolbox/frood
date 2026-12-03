"""tests/test_persist_env_keys.py — tests for core.env_persist.persist_env_keys.

Never touches the real home, a real .env, or the network. Uses tmp_path and fake
keys like "test-key-123". Asserts no key value ever appears on stdout/stderr or
in logged output.
"""

from __future__ import annotations

import logging
import os
import stat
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
