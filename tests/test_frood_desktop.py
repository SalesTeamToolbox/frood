"""tests/test_frood_desktop.py — pure-helper tests for frood_desktop.py.

Never touches the real home, a real .env, the network, or a display. Module
constants (OPENCODE_CONFIG, FROOD_STATE_FILE, etc.) are monkeypatched to tmp
paths so no real user config is written. pystray/PIL are imported lazily, so
the suite needs neither a display nor the packages.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path
from unittest.mock import MagicMock

import pytest

import frood_desktop


def _patch_run(monkeypatch, returncode=0, stdout="[]", stderr=""):
    """Mock subprocess.run to return a CompletedProcess-like object."""

    def fake_run(cmd, *args, **kwargs):
        m = MagicMock()
        m.returncode = returncode
        m.stdout = stdout
        m.stderr = stderr
        return m

    monkeypatch.setattr(subprocess, "run", fake_run)


# ─── get_opencode_credentials ───────────────────────────────────────────────


def test_get_opencode_credentials_maps_active_integrations(monkeypatch):
    _patch_run(
        monkeypatch,
        stdout=json.dumps(
            [
                {"integrationID": "opencode-go", "active": True, "value": {"key": "zen-key"}},
                {"integrationID": "nvidia", "active": True, "value": {"key": "nv-key"}},
                {"integrationID": "opencode", "active": True, "value": {"key": "or-key"}},
                {"integrationID": "other", "active": True, "value": {"key": "ignored"}},
                {"integrationID": "nvidia", "active": False, "value": {"key": "inactive"}},
            ]
        ),
    )
    creds = frood_desktop.get_opencode_credentials()
    assert creds == {
        "ZEN_API_KEY": "zen-key",
        "NVIDIA_API_KEY": "nv-key",
        "OPENROUTER_API_KEY": "or-key",
    }


def test_get_opencode_credentials_fails_soft(monkeypatch):
    def boom(*a, **k):
        raise FileNotFoundError("no opencode")

    monkeypatch.setattr(subprocess, "run", boom)
    assert frood_desktop.get_opencode_credentials() == {}


# ─── OpenCode config (monkeypatched to tmp path) ──────────────────────────


@pytest.fixture
def tmp_config(monkeypatch, tmp_path):
    cfg = tmp_path / "opencode.json"
    monkeypatch.setattr(frood_desktop, "OPENCODE_CONFIG_DIR", tmp_path)
    monkeypatch.setattr(frood_desktop, "OPENCODE_CONFIG", cfg)
    return cfg


def test_set_and_get_gateway_mode(tmp_config):
    assert frood_desktop.get_current_mode() is False
    result = frood_desktop.set_gateway_mode(True)
    assert result["opencode"] is True
    assert frood_desktop.get_current_mode() is True
    data = json.loads(tmp_config.read_text(encoding="utf-8"))
    assert data["api_base"] == "http://127.0.0.1:8000/gw"

    result = frood_desktop.set_gateway_mode(False)
    assert result["opencode"] is True
    assert frood_desktop.get_current_mode() is False
    assert "api_base" not in json.loads(tmp_config.read_text(encoding="utf-8"))


def test_set_gateway_mode_refuses_unparseable_config(tmp_config):
    tmp_config.write_text("{ not valid json", encoding="utf-8")
    result = frood_desktop.set_gateway_mode(True)
    assert result["opencode"] is False
    assert frood_desktop.get_current_mode() is False


def test_write_atomic_keeps_backup_once_and_mode(tmp_config):
    tmp_config.write_text('{"api_base": "http://old"}\n', encoding="utf-8")
    os.chmod(tmp_config, 0o600)
    frood_desktop.set_gateway_mode(True)
    data = json.loads(tmp_config.read_text(encoding="utf-8"))
    assert data["api_base"] == "http://127.0.0.1:8000/gw"
    # Mode preserved (0600, never widened).
    assert os.stat(tmp_config).st_mode & 0o777 == 0o600
    # Backup created once.
    bak = tmp_config.with_suffix(tmp_config.suffix + ".bak")
    assert bak.exists()


def test_unrelated_keys_preserved(tmp_config):
    tmp_config.write_text('{"api_base": "http://old", "other": "keep"}\n', encoding="utf-8")
    frood_desktop.set_gateway_mode(True)
    data = json.loads(tmp_config.read_text(encoding="utf-8"))
    assert data["api_base"] == "http://127.0.0.1:8000/gw"
    assert data["other"] == "keep"


# ─── load_state / save_state ──────────────────────────────────────────────


@pytest.fixture
def tmp_state(monkeypatch, tmp_path):
    state_file = tmp_path / "desktop_state.json"
    monkeypatch.setattr(frood_desktop, "FROOD_STATE_FILE", state_file)
    return state_file


def test_load_state_defaults(tmp_state):
    assert frood_desktop.load_state() == {
        "auto_start": True,
        "auto_switch": True,
        "last_mode": None,
    }


def test_save_and_load_state_roundtrip(tmp_state):
    frood_desktop.save_state({"auto_start": False, "auto_switch": True, "last_mode": "gateway"})
    assert frood_desktop.load_state() == {
        "auto_start": False,
        "auto_switch": True,
        "last_mode": "gateway",
    }


# ─── display detection ─────────────────────────────────────────────────────


def test_get_display_environment_returns_env_vars(monkeypatch):
    monkeypatch.setenv("DISPLAY", ":1")
    monkeypatch.setenv("WAYLAND_DISPLAY", "wayland-0")
    monkeypatch.setenv("XDG_SESSION_TYPE", "wayland")
    env = frood_desktop.get_display_environment()
    assert env["display"] == ":1"
    assert env["wayland_display"] == "wayland-0"
    assert env["xdg_session_type"] == "wayland"


def test_has_graphical_display_false_headless(monkeypatch):
    monkeypatch.delenv("DISPLAY", raising=False)
    monkeypatch.delenv("WAYLAND_DISPLAY", raising=False)
    monkeypatch.setenv("XDG_SESSION_TYPE", "")
    assert frood_desktop.has_graphical_display() is False


# ─── is_frood_running pgrep pattern ─────────────────────────────────────────


def test_is_frood_running_pattern_matches_frood_starts_only():
    """FROOD_PGREP_PATTERN matches frood.py with or without arguments and not
    test_frood.py / frood_desktop.py."""
    pattern = frood_desktop.FROOD_PGREP_PATTERN
    assert re.search(pattern, "python frood.py")
    assert re.search(pattern, "/x/.venv/bin/python /x/frood.py --port 8000")
    assert re.search(pattern, "/x/.venv/bin/python frood.py --port 8000")
    assert not re.search(pattern, "pytest tests/test_frood.py")
    assert not re.search(pattern, "python3 /x/frood_desktop.py")


# ─── main() no display: exits 0, one-line message, no pystray import ─────


def test_main_no_display_exits_zero_without_pystray(monkeypatch):
    """main() with no graphical display prints one line and exits 0.

    frood_desktop never imports pystray at module level, and main() exits
    before run() (which is the only place pystray is imported lazily).
    """
    monkeypatch.setattr(frood_desktop, "has_graphical_display", lambda: False)
    assert "pystray" not in sys.modules
    with pytest.raises(SystemExit) as exc:
        frood_desktop.main()
    assert exc.value.code == 0
    assert "pystray" not in sys.modules


# ─── installer ────────────────────────────────────────────────────────────


def _make_stub_bin(tmp_path):
    """Create a bin dir with stubs for systemctl/opencode/pip3/update-desktop-database."""
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    for name in ("systemctl", "opencode", "pip3", "update-desktop-database"):
        stub = bin_dir / name
        fd = os.open(stub, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o755)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write("#!/bin/sh\nexit 0\n")
    return bin_dir


def test_installer_renders_template_no_keys(tmp_path, monkeypatch):
    """Run install_desktop_app.sh against a temp HOME with stubbed tools.

    Asserts the template is rendered (placeholder replaced with FROOD_ROOT),
    no API keys or `opencode auth export` anywhere, valid systemd syntax, and
    no real home/systemctl is touched.
    """
    repo_root = Path(__file__).resolve().parents[1]
    script = repo_root / "install_desktop_app.sh"

    fake_home = tmp_path / "home"
    fake_home.mkdir()
    bin_dir = _make_stub_bin(tmp_path)

    env = dict(os.environ)
    env["HOME"] = str(fake_home)
    env["PATH"] = f"{bin_dir}:/usr/bin:/bin"

    proc = subprocess.run(
        ["bash", str(script)],
        capture_output=True,
        text=True,
        env=env,
        timeout=60,
    )
    assert proc.returncode == 0, proc.stderr

    desktop = fake_home / ".local" / "share" / "applications" / "frood-desktop.desktop"
    autostart = fake_home / ".config" / "autostart" / "frood-desktop.desktop"
    unit = fake_home / ".config" / "systemd" / "user" / "frood-desktop.service"
    assert desktop.exists()
    assert autostart.exists()
    assert unit.exists()

    # Template rendered: placeholder replaced with FROOD_ROOT (the machine's own
    # path, fine at install time). The tracked template keeps the placeholder.
    assert "@FROOD_ROOT@" not in desktop.read_text(encoding="utf-8")
    assert "@FROOD_ROOT@" not in autostart.read_text(encoding="utf-8")
    assert "@FROOD_ROOT@" not in unit.read_text(encoding="utf-8")
    assert repo_root.as_posix() in desktop.read_text(encoding="utf-8")

    # No home-path leak in the tracked source files.
    assert "@FROOD_ROOT@" in (repo_root / "frood-desktop.desktop").read_text(encoding="utf-8")

    # Unit holds no API keys and no opencode auth export; uses absolute env.
    unit_text = unit.read_text(encoding="utf-8")
    assert "ZEN_API_KEY=" not in unit_text
    assert "NVIDIA_API_KEY=" not in unit_text
    assert "OPENROUTER_API_KEY=" not in unit_text
    assert "opencode auth export" not in unit_text
    assert "/usr/bin/env" in unit_text
    assert "XDG_RUNTIME_DIR=/run/user/1000" not in unit_text


def test_wayland_discovery_requires_runtime_socket(tmp_path, monkeypatch):
    import socket

    monkeypatch.setenv("XDG_SESSION_TYPE", "wayland")
    monkeypatch.setenv("XDG_RUNTIME_DIR", str(tmp_path))
    monkeypatch.delenv("WAYLAND_DISPLAY", raising=False)
    monkeypatch.delenv("DISPLAY", raising=False)
    display = tmp_path / "wayland-0"
    display.touch()
    frood_desktop.setup_wayland_x11_env()
    assert "WAYLAND_DISPLAY" not in os.environ
    assert not frood_desktop.has_graphical_display()
    display.unlink()
    with socket.socket(socket.AF_UNIX) as sock:
        sock.bind(str(display))
        frood_desktop.setup_wayland_x11_env()
        assert os.environ["WAYLAND_DISPLAY"] == "wayland-0"
        assert frood_desktop.has_graphical_display()
