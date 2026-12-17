"""tests/test_frood_cc_launcher.py — gw-t4 launcher tests.

Never launch the real `claude`, never open a terminal, never touch the real `.env`
and never contact Frood. `os.execvpe`, `subprocess.Popen`, `shutil.which` and the
HTTP calls are monkeypatched; `.env` lives under tmp_path.
"""

import importlib.util
import json
import os
import stat
import sys
from pathlib import Path
from unittest.mock import MagicMock

import pytest

ROOT = Path(__file__).resolve().parents[1]
_SPEC = importlib.util.spec_from_file_location("frood_cc_launcher", ROOT / "frood-cc-launcher.py")
launcher = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(launcher)

GO_IDS = ["kimi-k3", "glm-5.3-flash", "deepseek-v4.1-flash"]
# What the gateway's /v1/models actually returns for Go: bare ids plus the
# go-claude/ picker aliases (preflight checks the alias-form tier ids).
GO_LISTED = GO_IDS + [f"go-claude/{m}" for m in GO_IDS]
NV_IDS = [
    "minimaxai/minimax-m3.1-flash",
    "minimaxai/minimax-m3.1-flash",
    "nvidia/nemotron-3.5-lightning-30b-a3b",
]

# Distinctive fake token for launch-path tests: short substrings like "tok" also
# match checkout paths (e.g. a worktree named "...-tokens"), so leak assertions
# must name this exact value. (No `sk-` prefix on purpose: secret scanners flag it.)
FAKE_TOKEN = "FAKE_GATEWAY_TOKEN_7f3a9c41"


def _patch_fetch(monkeypatch, health, models_status, models_data=None, models_body=""):
    def fetch(url, headers, timeout=5.0):
        if "/health" in url:
            return (health, None, "")
        return (models_status, models_data, models_body)

    monkeypatch.setattr(launcher, "_fetch_json", fetch)


def _patch_tty(monkeypatch, value):
    """Force sys.stdin.isatty() to value (handover branches on it)."""
    monkeypatch.setattr(sys.stdin, "isatty", lambda: value)


def _patch_systemctl(monkeypatch, calls, cat_code=0, journal=""):
    """Fake _systemctl: record argv, cat exits cat_code, journal prints journal."""

    def fake(args, timeout=15):
        calls.append(list(args))
        m = MagicMock()
        m.returncode = cat_code if list(args)[:3] == ["systemctl", "--user", "cat"] else 0
        m.stdout = journal
        m.stderr = ""
        return m

    monkeypatch.setattr(launcher, "_systemctl", fake)


def _patch_sleep(monkeypatch, calls):
    def fake(s):
        calls.append(s)

    monkeypatch.setattr(launcher, "_sleep", fake)


# --- build_env -----------------------------------------------------------------


def test_build_env_go():
    base = {
        "HOME": "/fakehome",
        "PATH": "/usr/bin",
        "LANG": "en_US.UTF-8",
        "ANTHROPIC_BASE_URL": "http://old/llm/v1",
        "ANTHROPIC_API_KEY": "sk-secret",
        "CLAUDE_CODE_OAUTH_TOKEN": "oauth",
        "CLAUDE_CODE_ENTRYPOINT": "x",
        "CLAUDECODE": "y",
        "CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH": "1",
        "NVIDIA_API_KEY": "nv-key",
        "GITHUB_TOKEN": "gh-token",
        "SSH_AUTH_SOCK": "/tmp/sock",
        "DBUS_SESSION_BUS_ADDRESS": "unix:path",
    }
    env = launcher.build_env("go", "tok-abc", base)
    assert env["HOME"] == "/fakehome"
    assert env["PATH"] == "/usr/bin"
    assert env["LANG"] == "en_US.UTF-8"
    for key in (
        "ANTHROPIC_API_KEY",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "CLAUDE_CODE_ENTRYPOINT",
        "CLAUDECODE",
        "CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH",
        "NVIDIA_API_KEY",
        "GITHUB_TOKEN",
        "SSH_AUTH_SOCK",
        "DBUS_SESSION_BUS_ADDRESS",
    ):
        assert key not in env, key
    # The copied base ANTHROPIC_BASE_URL is dropped (denylist) then re-set to /gw.
    assert env["ANTHROPIC_BASE_URL"] == "http://127.0.0.1:8000/gw"
    assert env["ANTHROPIC_AUTH_TOKEN"] == "tok-abc"
    assert env["ANTHROPIC_DEFAULT_OPUS_MODEL"] == "go-claude/kimi-k3"
    assert env["ANTHROPIC_DEFAULT_SONNET_MODEL"] == "go-claude/glm-5.3-flash"
    assert env["ANTHROPIC_DEFAULT_HAIKU_MODEL"] == "go-claude/deepseek-v4.1-flash"
    assert env["ANTHROPIC_DEFAULT_OPUS_MODEL_NAME"] == "Go kimi-k3"
    assert env["ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES"] == ""
    assert env["CLAUDE_CODE_MAX_CONTEXT_TOKENS"] == "128000"
    assert env["CLAUDE_CODE_AUTO_COMPACT_WINDOW"] == "100000"
    assert env["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] == "1"
    assert env["CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY"] == "1"
    assert env["DISABLE_TELEMETRY"] == "1"
    assert env["CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS"] == "1"
    assert env["FROOD_CC_MODE"] == "go"
    assert "CLAUDE_CODE_SUBAGENT_MODEL" not in env


def test_build_env_nvidia_ids():
    env = launcher.build_env("nvidia", "t", {"HOME": "/h"})
    assert env["ANTHROPIC_DEFAULT_OPUS_MODEL"] == "nv-claude/minimaxai/minimax-m3.1-flash"
    assert env["ANTHROPIC_DEFAULT_SONNET_MODEL"] == "nv-claude/minimaxai/minimax-m3.1-flash"
    assert env["ANTHROPIC_DEFAULT_HAIKU_MODEL"] == "nv-claude/nvidia/nemotron-3.5-lightning-30b-a3b"
    assert "CLAUDE_CODE_SUBAGENT_MODEL" not in env


def test_build_env_zen_ids():
    env = launcher.build_env("zen", "t", {"HOME": "/h"})
    assert env["ANTHROPIC_DEFAULT_OPUS_MODEL"] == "zen-claude/nemotron-3-super-free"
    assert env["ANTHROPIC_DEFAULT_SONNET_MODEL"] == "zen-claude/qwen3.6-plus-free"
    assert env["ANTHROPIC_DEFAULT_HAIKU_MODEL"] == "zen-claude/minimax-m2.5-free"
    assert env["ANTHROPIC_DEFAULT_OPUS_MODEL_NAME"] == "Zen nemotron-3-super-free"
    assert launcher._display_id("go-claude/kimi-k3") == "kimi-k3"
    assert launcher._display_id("nv-claude/nvidia/nemotron-3.5-lightning-30b-a3b") == (
        "nvidia/nemotron-3.5-lightning-30b-a3b"
    )
    assert launcher._display_id("kimi-k3") == "kimi-k3"
    assert env["FROOD_CC_MODE"] == "zen"
    assert "CLAUDE_CODE_SUBAGENT_MODEL" not in env


def test_build_env_subagent_model_set_when_given():
    env = launcher.build_env(
        "go", "t", {"HOME": "/h"}, subagent_model="zen-claude/qwen3.6-plus-free"
    )
    assert env["CLAUDE_CODE_SUBAGENT_MODEL"] == "zen-claude/qwen3.6-plus-free"
    assert env["ANTHROPIC_DEFAULT_OPUS_MODEL"] == "go-claude/kimi-k3"


def test_build_env_cc_no_gateway_vars():
    base = {"HOME": "/h", "ANTHROPIC_BASE_URL": "http://x", "ANTHROPIC_API_KEY": "k"}
    env = launcher.build_env("cc", "t", base)
    assert env["HOME"] == "/h"
    assert not any(k.startswith("ANTHROPIC_") for k in env)
    assert not any(k.startswith("ANTHROPIC_DEFAULT_") for k in env)
    assert "FROOD_CC_MODE" not in env
    assert "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY" not in env


def test_build_env_isolated_sets_config_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "xdg"))
    env = launcher.build_env("go", "t", {"HOME": "/h"}, isolated=True)
    assert env["CLAUDE_CONFIG_DIR"] == str(tmp_path / "xdg" / "frood" / "cc-gateway")
    assert Path(env["CLAUDE_CONFIG_DIR"]).is_dir()
    mode = stat.S_IMODE(os.stat(env["CLAUDE_CONFIG_DIR"]).st_mode)
    assert mode == 0o700
    env2 = launcher.build_env("go", "t", {"HOME": "/h"})
    assert "CLAUDE_CONFIG_DIR" not in env2


# --- token ---------------------------------------------------------------------


def _env_file(tmp_path, content="", mode=0o600):
    env_path = tmp_path / ".env"
    env_path.write_text(content, encoding="utf-8")
    env_path.chmod(mode)
    launcher.ENV_PATH = env_path
    return env_path


def test_token_generated_and_appended(tmp_path, capsys):
    env_path = _env_file(tmp_path, "OTHER=keep\nEXISTING=1\n", mode=0o644)
    token = launcher.ensure_token(env_path)
    assert token
    text = env_path.read_text(encoding="utf-8")
    assert "OTHER=keep" in text
    assert "EXISTING=1" in text
    assert f"FROOD_GATEWAY_TOKEN={token}" in text
    assert stat.S_IMODE(os.stat(env_path).st_mode) == 0o600
    out = capsys.readouterr().out
    assert "generated a gateway token in .env" in out
    assert token not in out


def test_token_new_env_created_0600(tmp_path):
    env_path = tmp_path / "brandnew.env"
    launcher.ENV_PATH = env_path
    token = launcher.ensure_token(env_path)
    assert env_path.exists()
    assert stat.S_IMODE(os.stat(env_path).st_mode) == 0o600
    assert f"FROOD_GATEWAY_TOKEN={token}" in env_path.read_text(encoding="utf-8")


def test_token_present_reused_unchanged(tmp_path, capsys):
    env_path = _env_file(tmp_path, "FROOD_GATEWAY_TOKEN=present-tok\n", mode=0o600)
    token = launcher.ensure_token(env_path)
    assert token == "present-tok"
    assert capsys.readouterr().out == ""


def test_token_empty_regenerated_once(tmp_path):
    # An empty key is treated as missing: generated once and appended; a second
    # call reuses the generated token (no endless re-append).
    env_path = _env_file(tmp_path, "FROOD_GATEWAY_TOKEN=\n", mode=0o600)
    launcher.ENV_PATH = env_path
    t1 = launcher.ensure_token(env_path)
    assert t1
    text1 = env_path.read_text(encoding="utf-8")
    assert f"FROOD_GATEWAY_TOKEN={t1}" in text1
    t2 = launcher.ensure_token(env_path)
    assert t2 == t1
    text2 = env_path.read_text(encoding="utf-8")
    assert text2.count("FROOD_GATEWAY_TOKEN=") == 2  # the empty line + one generated


def test_cc_does_not_touch_env(monkeypatch, capsys):
    # cc (subscription) never reads/generates the gateway token or creates .env.
    called = []

    def boom(path=None):
        called.append(path)
        raise AssertionError("ensure_token must not run for cc")

    monkeypatch.setattr(launcher, "ensure_token", boom)
    monkeypatch.setattr(launcher, "find_claude", lambda env: "/usr/bin/claude")
    monkeypatch.delenv("WAYLAND_DISPLAY", raising=False)
    monkeypatch.delenv("DISPLAY", raising=False)
    monkeypatch.setattr(launcher.shutil, "which", lambda cmd, path=None: None)
    with pytest.raises(SystemExit) as exc:
        launcher.main(["cc", "--print-cmd"])
    assert exc.value.code == 0
    assert called == []


# --- preflight -----------------------------------------------------------------


def test_preflight_health_down_starts_waits_then_journal(monkeypatch, capsys):
    # Health down: start frood.service, poll 60 s (mocked sleep), still down
    # → last journal lines + EXIT_PREFAIL instead of exiting at once.
    monkeypatch.setattr(launcher, "ensure_token", lambda p=None: "tok")
    monkeypatch.setattr(launcher, "_fetch_json", lambda *a, **k: (None, None, ""))
    calls = []
    _patch_systemctl(monkeypatch, calls, cat_code=0, journal="journal line 1\njournal line 2")
    sleeps = []
    _patch_sleep(monkeypatch, sleeps)
    with pytest.raises(SystemExit) as exc:
        launcher.main(["go"])
    assert exc.value.code == 1
    out = capsys.readouterr().out
    assert "journal line 1" in out
    assert "journal line 2" in out
    assert "starting Frood" not in out  # never became healthy
    assert any(a[:3] == ["systemctl", "--user", "start"] for a in calls)
    assert len(sleeps) == 60  # polled every 1 s for the full 60 s


def test_preflight_down_start_then_healthy_in_n_seconds(monkeypatch, capsys):
    # Health fails three times, then passes: one start + 2 polls → ready in 2s.
    monkeypatch.setattr(launcher, "ensure_token", lambda p=None: "tok")
    states = iter([None, None, None, 200])

    def fetch(url, headers, timeout=5.0):
        if "/health" in url:
            return (next(states, 200), None, "")
        return (200, {"data": [{"id": m} for m in GO_LISTED]}, "")

    monkeypatch.setattr(launcher, "_fetch_json", fetch)
    calls = []
    _patch_systemctl(monkeypatch, calls, cat_code=0)
    sleeps = []
    _patch_sleep(monkeypatch, sleeps)
    with pytest.raises(SystemExit) as exc:
        launcher.main(["go", "--check"])
    assert exc.value.code == 0
    out = capsys.readouterr().out
    assert "starting Frood… ready in 2s" in out
    assert sleeps == [1, 1]
    assert ["systemctl", "--user", "start", "frood.service"] in calls


def test_preflight_down_unit_missing_starts_adhoc(monkeypatch, capsys):
    # systemctl cat non-zero: systemd-run frood-adhoc, never a child process.
    monkeypatch.setattr(launcher, "ensure_token", lambda p=None: "tok")
    _patch_fetch(monkeypatch, 200, 200, {"data": [{"id": m} for m in GO_LISTED]})
    calls = []
    _patch_systemctl(monkeypatch, calls, cat_code=1)
    sleeps = []
    _patch_sleep(monkeypatch, sleeps)
    # Health fails twice (pre-check + first poll), then passes: one adhoc
    # start, one 1 s poll.
    seen = {"n": 0}

    def health():
        seen["n"] += 1
        return seen["n"] > 2

    monkeypatch.setattr(launcher, "_health_ok", health)
    with pytest.raises(SystemExit) as exc:
        launcher.main(["go", "--check"])
    assert exc.value.code == 0
    runs = [a for a in calls if a[0] == "systemd-run"]
    assert len(runs) == 1
    argv = runs[0]
    assert argv[:4] == ["systemd-run", "--user", "--unit=frood-adhoc", "--collect"]
    assert any(a.startswith("WorkingDirectory=") for a in argv)
    assert f"{launcher._repo_root()}/.venv/bin/python" in argv
    assert argv[-3:] == ["frood.py", "--port", "8000"]
    assert not any(a[:3] == ["systemctl", "--user", "start"] for a in calls)
    assert "starting Frood… ready in 1s" in capsys.readouterr().out


def test_preflight_new_token_restarts(monkeypatch, capsys):
    # ensure_token just generated: restart frood.service and wait, no start.
    def fake_token(p=None):
        return "tok"

    fake_token.just_generated = True
    monkeypatch.setattr(launcher, "ensure_token", fake_token)
    monkeypatch.setattr(launcher, "_health_ok", lambda: True)
    _patch_fetch(monkeypatch, 200, 200, {"data": [{"id": m} for m in GO_LISTED]})
    calls = []
    _patch_systemctl(monkeypatch, calls, cat_code=0)
    with pytest.raises(SystemExit) as exc:
        launcher.main(["go", "--check"])
    assert exc.value.code == 0
    assert ["systemctl", "--user", "restart", "frood.service"] in calls
    assert not any(a[:3] == ["systemctl", "--user", "start"] for a in calls)
    assert "restarted Frood… ready in 0s" in capsys.readouterr().out


def test_preflight_no_check_runs_no_systemctl(monkeypatch, capsys):
    # --no-check skips start, restart and polling (ensure_token still runs).
    ran = []
    monkeypatch.setattr(launcher, "ensure_token", lambda p=None: ran.append(1) or "tok")
    monkeypatch.setattr(launcher, "_fetch_json", lambda *a, **k: (None, None, ""))
    monkeypatch.setattr(
        launcher,
        "_systemctl",
        lambda *a, **k: (_ for _ in ()).throw(AssertionError("must not run")),
    )
    with pytest.raises(SystemExit) as exc:
        launcher.main(["go", "--no-check"])
    assert exc.value.code == 1
    assert ran == [1]
    assert "Frood is not running" in capsys.readouterr().out


def test_preflight_401(monkeypatch, capsys):
    monkeypatch.setattr(launcher, "ensure_token", lambda p=None: "tok")
    _patch_fetch(monkeypatch, 200, 401)
    with pytest.raises(SystemExit) as exc:
        launcher.main(["go"])
    assert exc.value.code == 1
    assert "gateway token mismatch" in capsys.readouterr().out


def test_preflight_404(monkeypatch, capsys):
    monkeypatch.setattr(launcher, "ensure_token", lambda p=None: "tok")
    _patch_fetch(monkeypatch, 200, 404)
    with pytest.raises(SystemExit) as exc:
        launcher.main(["go"])
    assert exc.value.code == 1
    assert "no gateway" in capsys.readouterr().out


def test_preflight_503_prints_error_message(monkeypatch, capsys):
    monkeypatch.setattr(launcher, "ensure_token", lambda p=None: "gw-token-999")
    body = json.dumps({"error": {"message": "token not set"}})
    _patch_fetch(monkeypatch, 200, 503, None, body)
    with pytest.raises(SystemExit) as exc:
        launcher.main(["go"])
    assert exc.value.code == 1
    assert "token not set" in capsys.readouterr().out


def test_preflight_503_non_json_body(monkeypatch, capsys):
    monkeypatch.setattr(launcher, "ensure_token", lambda p=None: "tok")
    _patch_fetch(monkeypatch, 200, 503, None, "plain text boom")
    with pytest.raises(SystemExit) as exc:
        launcher.main(["go"])
    assert exc.value.code == 1
    assert "gateway error (HTTP 503)" in capsys.readouterr().out


# --- preflight 503 token redaction ---------------------------------------------


def test_preflight_503_redacts_token(monkeypatch, capsys):
    monkeypatch.setattr(launcher, "ensure_token", lambda p=None: "secret-token-xyz")
    body = json.dumps({"error": {"message": "bad token secret-token-xyz try again"}})
    _patch_fetch(monkeypatch, 200, 503, None, body)
    with pytest.raises(SystemExit) as exc:
        launcher.main(["go"])
    assert exc.value.code == 1
    out = capsys.readouterr().out
    assert "secret-token-xyz" not in out
    assert "***" in out


def test_preflight_missing_tier_names_ids(monkeypatch, capsys):
    monkeypatch.setattr(launcher, "ensure_token", lambda p=None: "tok")
    _patch_fetch(monkeypatch, 200, 200, {"data": [{"id": "deepseek-v4.1-flash"}]})
    with pytest.raises(SystemExit) as exc:
        launcher.main(["go"])
    assert exc.value.code == 1
    out = capsys.readouterr().out
    assert "kimi-k3" in out
    assert "glm-5.3-flash" in out


def test_preflight_no_check_skips_only_tier_list(monkeypatch, capsys):
    # health still runs: down => exit 1 even with --no-check
    monkeypatch.setattr(launcher, "ensure_token", lambda p=None: "tok")
    monkeypatch.setattr(launcher, "_fetch_json", lambda *a, **k: (None, None, ""))
    with pytest.raises(SystemExit) as exc:
        launcher.main(["go", "--no-check"])
    assert exc.value.code == 1
    assert "Frood is not running" in capsys.readouterr().out

    # auth still runs: 401 => exit 1 even with --no-check
    def fetch(url, headers, timeout=5.0):
        if "/health" in url:
            return (200, None, "")
        return (401, None, "")

    monkeypatch.setattr(launcher, "_fetch_json", fetch)
    with pytest.raises(SystemExit) as exc:
        launcher.main(["go", "--no-check"])
    assert exc.value.code == 1
    assert "gateway token mismatch" in capsys.readouterr().out


def test_no_check_skips_tier_list_for_nvidia(monkeypatch, capsys):
    # Gateway lists only the Go ids (no Nvidia key); --no-check
    # skips the tier-id list check so nvidia can still launch.
    monkeypatch.setattr(launcher, "ensure_token", lambda p=None: "tok")
    _patch_fetch(monkeypatch, 200, 200, {"data": [{"id": "deepseek-v4.1-flash"}]})
    monkeypatch.setattr(launcher, "find_claude", lambda env: "/usr/bin/claude")
    launched = []

    def fake_execvpe(file, args, env):
        launched.append((file, args, env))
        raise SystemExit(0)

    monkeypatch.setattr(launcher.os, "execvpe", fake_execvpe)
    with pytest.raises(SystemExit) as exc:
        launcher.main(["nvidia", "--no-check", "--here"])
    assert exc.value.code == 0
    assert launched
    assert launched[0][0] == "/usr/bin/claude"

    # Without --no-check, the missing nvidia ids are named and launch is blocked.
    def fetch(url, headers, timeout=5.0):
        if "/health" in url:
            return (200, None, "")
        return (200, {"data": [{"id": "deepseek-v4.1-flash"}]}, "")

    monkeypatch.setattr(launcher, "_fetch_json", fetch)
    launched.clear()
    with pytest.raises(SystemExit) as exc:
        launcher.main(["nvidia", "--here"])
    assert exc.value.code == 1
    assert launched == []
    out = capsys.readouterr().out
    assert "minimaxai/minimax-m3.1-flash" in out
    assert "nvidia/nemotron-3.5-lightning-30b-a3b" in out


# --- launch --------------------------------------------------------------------


def _setup_launch_mocks(monkeypatch, models=GO_LISTED):
    monkeypatch.setattr(launcher, "ensure_token", lambda p=None: FAKE_TOKEN)
    _patch_fetch(monkeypatch, 200, 200, {"data": [{"id": m} for m in models]})
    monkeypatch.setattr(launcher, "find_claude", lambda env: "/usr/bin/claude")
    monkeypatch.setattr(launcher.shutil, "which", lambda cmd, path=None: None)


def test_launch_here_execvpe_clean_env(monkeypatch, capsys):
    _setup_launch_mocks(monkeypatch)
    calls = []

    def fake_execvpe(file, args, env):
        calls.append((file, args, env))
        raise SystemExit(0)

    monkeypatch.setattr(launcher.os, "execvpe", fake_execvpe)
    with pytest.raises(SystemExit) as exc:
        launcher.main(["go", "--here"])
    assert exc.value.code == 0
    assert calls
    file, args, env = calls[0]
    assert file == "/usr/bin/claude"
    assert args == ["/usr/bin/claude"]
    assert env["ANTHROPIC_BASE_URL"] == "http://127.0.0.1:8000/gw"
    assert env["ANTHROPIC_AUTH_TOKEN"] == FAKE_TOKEN
    for key in (
        "ANTHROPIC_API_KEY",
        "CLAUDECODE",
        "NVIDIA_API_KEY",
        "GITHUB_TOKEN",
        "SSH_AUTH_SOCK",
        "DBUS_SESSION_BUS_ADDRESS",
    ):
        assert key not in env, key


def test_launch_new_terminal_no_token_in_argv_or_env(monkeypatch, capsys):
    _setup_launch_mocks(monkeypatch)
    monkeypatch.setenv("WAYLAND_DISPLAY", "1")
    monkeypatch.setattr(
        launcher.shutil,
        "which",
        lambda cmd, path=None: "/usr/bin/xdg-terminal-exec" if cmd == "xdg-terminal-exec" else None,
    )
    popen_calls = []

    def fake_popen(cmd, env=None, start_new_session=False):
        popen_calls.append((list(cmd), dict(env or {}), start_new_session))
        m = MagicMock()
        m.pid = 1
        return m

    monkeypatch.setattr(launcher.subprocess, "Popen", fake_popen)
    with pytest.raises(SystemExit) as exc:
        launcher.main(["go"])
    assert exc.value.code == 0
    assert popen_calls
    cmd, env, sns = popen_calls[0]
    assert cmd[0] == "xdg-terminal-exec"
    assert "--here" in cmd
    joined = " ".join(cmd)
    assert FAKE_TOKEN not in joined
    for element in cmd:
        assert FAKE_TOKEN not in element, element
    assert env is not None
    for value in env.values():
        assert FAKE_TOKEN not in value, value
    assert "ANTHROPIC_AUTH_TOKEN" not in env
    assert "ANTHROPIC_BASE_URL" not in env
    out = capsys.readouterr().out
    assert "opened a new terminal: Claude Code on go" in out


def test_launch_headless_prints_command(monkeypatch, capsys):
    _setup_launch_mocks(monkeypatch)
    monkeypatch.delenv("WAYLAND_DISPLAY", raising=False)
    monkeypatch.delenv("DISPLAY", raising=False)
    monkeypatch.setattr(launcher.shutil, "which", lambda cmd, path=None: None)
    with pytest.raises(SystemExit) as exc:
        launcher.main(["go"])
    assert exc.value.code == 0
    out = capsys.readouterr().out
    assert "python3" in out
    assert "--here" in out


def test_print_cmd(monkeypatch, capsys):
    _setup_launch_mocks(monkeypatch)
    monkeypatch.delenv("WAYLAND_DISPLAY", raising=False)
    monkeypatch.delenv("DISPLAY", raising=False)
    monkeypatch.setattr(launcher.shutil, "which", lambda cmd, path=None: None)
    with pytest.raises(SystemExit) as exc:
        launcher.main(["go", "--print-cmd"])
    assert exc.value.code == 0
    out = capsys.readouterr().out
    assert "go --here" in out


def test_claude_tier_id_refused(monkeypatch, capsys):
    monkeypatch.setenv("FROOD_CC_GO_OPUS", "claude-sonnet-4-6")
    monkeypatch.setattr(launcher, "ensure_token", lambda p=None: "tok")
    launched = []

    def fake_execvpe(*a):
        launched.append(a)
        raise SystemExit(0)

    monkeypatch.setattr(launcher.os, "execvpe", fake_execvpe)
    with pytest.raises(SystemExit) as exc:
        launcher.main(["go"])
    assert exc.value.code == 2
    assert launched == []
    assert "claude" in capsys.readouterr().out.lower()


# --- old modes -----------------------------------------------------------------


@pytest.mark.parametrize("mode", ["opencode", "cmdcode", "openrouter"])
def test_old_modes_exit_2(monkeypatch, capsys, mode):
    monkeypatch.setattr(launcher, "ensure_token", lambda p=None: "tok")
    with pytest.raises(SystemExit) as exc:
        launcher.main([mode])
    assert exc.value.code == 2
    assert "all | go | zen | nvidia | cc | status" in capsys.readouterr().out


def test_no_arg_defaults_to_all(monkeypatch, capsys):
    # No args defaults to all mode.
    monkeypatch.setattr(launcher, "ensure_token", lambda p=None: "tok")
    monkeypatch.setattr(
        launcher,
        "preflight",
        lambda mode, token, no_check: {
            "go-claude/kimi-k3",
            "go-claude/glm-5.3-flash",
            "go-claude/deepseek-v4.1-flash",
        },
    )
    monkeypatch.setattr(launcher, "fetch_routes", lambda token: {})
    monkeypatch.setattr(launcher, "find_claude", lambda env: "/usr/bin/claude")
    monkeypatch.setattr(
        launcher, "launch_here", lambda *a, **k: (_ for _ in ()).throw(SystemExit(0))
    )
    with pytest.raises(SystemExit) as exc:
        launcher.main([])
    assert exc.value.code == 0


def test_unknown_mode(monkeypatch, capsys):
    monkeypatch.setattr(launcher, "ensure_token", lambda p=None: "tok")
    with pytest.raises(SystemExit) as exc:
        launcher.main(["bogus"])
    assert exc.value.code == 2


# --- status --------------------------------------------------------------------


def test_status(monkeypatch, capsys):
    monkeypatch.setattr(launcher, "ensure_token", lambda p=None: "tok")
    monkeypatch.setattr(launcher, "read_token", lambda p=None: "status-token-123")
    _patch_fetch(monkeypatch, 200, 200, {"data": [{"id": "kimi-k3"}]})
    monkeypatch.setenv("FROOD_CC_MODE", "go")
    with pytest.raises(SystemExit) as exc:
        launcher.main(["status"])
    assert exc.value.code == 0
    captured = capsys.readouterr()
    out = captured.out
    err = captured.err
    assert "status-token-123" not in out and "status-token-123" not in err
    assert err == ""
    assert "frood health:" in out
    assert "gateway:" in out
    assert "go tier ids:" in out
    assert "zen tier ids:" in out
    assert "nvidia tier ids:" in out
    assert "gateway providers:" in out
    assert "current mode: go" in out


def test_status_lists_live_providers_from_routes(monkeypatch, capsys):
    routes = {
        "kimi-k3": ["go:kimi-k3"],
        "qwen3.6-plus-free": ["zen:qwen3.6-plus-free"],
    }

    def fetch(url, headers, timeout=5.0):
        if "/health" in url:
            return (200, None, "")
        if "/v1/routes" in url:
            return (200, {"routes": routes}, "")
        return (200, {"data": [{"id": "kimi-k3"}]}, "")

    monkeypatch.setattr(launcher, "_fetch_json", fetch)
    monkeypatch.setattr(launcher, "read_token", lambda p=None: "status-token-123")
    with pytest.raises(SystemExit) as exc:
        launcher.main(["status"])
    assert exc.value.code == 0
    out = capsys.readouterr().out
    assert "gateway providers: go, zen" in out


def test_pick_subagent_model_prefers_free_other_provider():
    routes = {
        "kimi-k3": ["go:kimi-k3"],
        "qwen3.6-plus-free": ["zen:qwen3.6-plus-free"],
        "minimaxai/minimax-m3.1-flash": ["nvidia:minimaxai/minimax-m3.1-flash"],
    }
    assert launcher.pick_subagent_model("go", routes) == "zen-claude/qwen3.6-plus-free"
    assert launcher.pick_subagent_model("zen", routes) == "nv-claude/minimaxai/minimax-m3.1-flash"
    assert launcher.pick_subagent_model("nvidia", routes) == "zen-claude/qwen3.6-plus-free"


def test_pick_subagent_model_none_when_alone():
    assert launcher.pick_subagent_model("go", {"go-claude/kimi-k3": ["go:kimi-k3"]}) is None
    assert launcher.pick_subagent_model("go", {}) is None
    assert launcher.pick_subagent_model("go", None) is None


def test_fetch_routes_unreachable_is_empty(monkeypatch):
    monkeypatch.setattr(
        launcher, "_fetch_json", lambda *a, **k: (_ for _ in ()).throw(OSError("down"))
    )
    assert launcher.fetch_routes("tok") == {}
    monkeypatch.setattr(launcher, "_fetch_json", lambda *a, **k: (500, None, ""))
    assert launcher.fetch_routes("tok") == {}
    monkeypatch.setattr(launcher, "_fetch_json", lambda *a, **k: (200, {"nope": 1}, ""))
    assert launcher.fetch_routes("tok") == {}


# --- handover ------------------------------------------------------------------


def test_status_starts_frood_then_reports_ok(monkeypatch, capsys):
    # Patched seams: health down, start, then ok — the start line precedes
    # the one-line health, and status still exits 0.
    health_fetches = {"n": 0}

    def fetch(url, headers, timeout=5.0):
        if "/health" in url:
            health_fetches["n"] += 1
            return (None, None, "") if health_fetches["n"] == 1 else (200, None, "")
        return (200, {"data": [{"id": "kimi-k3"}]}, "")

    monkeypatch.setattr(launcher, "_fetch_json", fetch)
    monkeypatch.setattr(launcher, "read_token", lambda p=None: "status-token-123")
    seen = {"n": 0}

    def health():
        seen["n"] += 1
        return seen["n"] > 1

    monkeypatch.setattr(launcher, "_health_ok", health)
    calls = []
    _patch_systemctl(monkeypatch, calls, cat_code=0)
    monkeypatch.setattr(launcher, "_sleep", lambda s: None)
    with pytest.raises(SystemExit) as exc:
        launcher.main(["status"])
    assert exc.value.code == 0
    out = capsys.readouterr().out
    assert "starting Frood… ready in 0s" in out
    assert "frood health: ok" in out
    assert "status-token-123" not in out
    assert ["systemctl", "--user", "start", "frood.service"] in calls


def test_status_no_systemd_prints_unreachable(monkeypatch, capsys):
    # No systemd user bus (e.g. the claude.bat caller): the old one-line
    # unreachable, still exit 0, never a traceback.
    monkeypatch.setattr(launcher, "_fetch_json", lambda *a, **k: (None, None, ""))

    def boom(args, timeout=15):
        raise FileNotFoundError("systemctl")

    monkeypatch.setattr(launcher, "_systemctl", boom)
    monkeypatch.setattr(launcher, "read_token", lambda p=None: None)
    with pytest.raises(SystemExit) as exc:
        launcher.main(["status"])
    assert exc.value.code == 0
    out = capsys.readouterr().out
    assert "frood health: unreachable" in out


def test_handover_delegates_to_cc_handover(monkeypatch, capsys):
    _patch_tty(monkeypatch, True)
    calls = []

    class FakeProc:
        returncode = 3

    def fake_run(cmd, **kwargs):
        calls.append(list(cmd))
        return FakeProc()

    monkeypatch.setattr(launcher.subprocess, "run", fake_run)
    with pytest.raises(SystemExit) as exc:
        launcher.main(["handover", "--mode", "nvidia", "--dry-run", "--yes", "--force"])
    assert exc.value.code == 3
    assert calls
    cmd = calls[0]
    assert cmd[0] == "node"
    assert str(cmd[1]).endswith("orchestrator/bin/cc-handover.mjs")
    assert cmd[2:] == ["pick", "--mode", "nvidia", "--dry-run", "--yes", "--force"]
    assert capsys.readouterr().out == ""


def test_handover_defaults_to_go(monkeypatch):
    _patch_tty(monkeypatch, True)
    calls = []

    class FakeProc:
        returncode = 0

    def fake_run(cmd, **kwargs):
        calls.append(list(cmd))
        return FakeProc()

    monkeypatch.setattr(launcher.subprocess, "run", fake_run)
    with pytest.raises(SystemExit) as exc:
        launcher.main(["handover"])
    assert exc.value.code == 0
    assert calls[0][2:] == ["pick", "--mode", "go"]


def test_handover_off_tty_with_display_opens_terminal(monkeypatch, capsys):
    # No TTY (e.g. OpenCode) + display: re-spawn the picker in a new terminal.
    _patch_tty(monkeypatch, False)
    monkeypatch.setenv("WAYLAND_DISPLAY", "1")
    monkeypatch.delenv("DISPLAY", raising=False)
    monkeypatch.setattr(
        launcher.shutil,
        "which",
        lambda cmd, path=None: "/usr/bin/xdg-terminal-exec" if cmd == "xdg-terminal-exec" else None,
    )
    popen_calls = []

    def fake_popen(cmd, **kwargs):
        popen_calls.append(list(cmd))
        m = MagicMock()
        m.pid = 1
        return m

    monkeypatch.setattr(launcher.subprocess, "Popen", fake_popen)
    with pytest.raises(SystemExit) as exc:
        launcher.main(["handover", "--mode", "nvidia", "--dry-run"])
    assert exc.value.code == 0
    assert len(popen_calls) == 1
    argv = popen_calls[0]
    repo = str(Path(launcher.__file__).resolve().parent)
    launcher_path = str(Path(launcher.__file__).resolve())
    assert argv == [
        "xdg-terminal-exec",
        "--title=frood-cc handover",
        f"--dir={repo}",
        "--",
        sys.executable,
        launcher_path,
        "handover",
        "--mode",
        "nvidia",
        "--dry-run",
    ]
    assert "opened a new terminal: frood-cc handover" in capsys.readouterr().out


def test_handover_off_tty_no_display_prints_command(monkeypatch, capsys):
    # No TTY and no display: print the by-hand line, exit EXIT_PREFAIL.
    _patch_tty(monkeypatch, False)
    monkeypatch.delenv("WAYLAND_DISPLAY", raising=False)
    monkeypatch.delenv("DISPLAY", raising=False)
    monkeypatch.setattr(
        launcher.subprocess,
        "run",
        lambda *a, **k: (_ for _ in ()).throw(AssertionError("must not delegate")),
    )
    with pytest.raises(SystemExit) as exc:
        launcher.main(["handover", "--mode", "nvidia", "--yes"])
    assert exc.value.code == 1
    out = capsys.readouterr().out
    assert "python3" in out
    assert "handover" in out
    assert "--mode" in out and "nvidia" in out
    assert "--yes" in out


def test_handover_bad_mode(monkeypatch, capsys):
    monkeypatch.setattr(
        launcher.subprocess,
        "run",
        lambda *a, **k: (_ for _ in ()).throw(AssertionError("must not spawn")),
    )
    with pytest.raises(SystemExit) as exc:
        launcher.main(["handover", "--mode", "bogus"])
    assert exc.value.code == 2


def test_handover_node_missing(monkeypatch, capsys):
    _patch_tty(monkeypatch, True)

    def boom(cmd, **kwargs):
        raise FileNotFoundError("node")

    monkeypatch.setattr(launcher.subprocess, "run", boom)
    with pytest.raises(SystemExit) as exc:
        launcher.main(["handover"])
    assert exc.value.code == 1
    assert "node is not on PATH" in capsys.readouterr().out


# --- --check -------------------------------------------------------------------


def test_check_healthy_exits_0(monkeypatch, capsys):
    monkeypatch.setattr(launcher, "ensure_token", lambda p=None: "tok")
    _patch_fetch(monkeypatch, 200, 200, {"data": [{"id": m} for m in GO_LISTED]})
    monkeypatch.setattr(
        launcher,
        "find_claude",
        lambda env: (_ for _ in ()).throw(AssertionError("must not launch")),
    )
    with pytest.raises(SystemExit) as exc:
        launcher.main(["go", "--check"])
    assert exc.value.code == 0


def test_zen_check_healthy_exits_0(monkeypatch, capsys):
    monkeypatch.setattr(launcher, "ensure_token", lambda p=None: "tok")
    zen_ids = ["nemotron-3-super-free", "qwen3.6-plus-free", "minimax-m2.5-free"]
    zen_listed = zen_ids + [f"zen-claude/{m}" for m in zen_ids]
    _patch_fetch(monkeypatch, 200, 200, {"data": [{"id": m} for m in zen_listed]})
    monkeypatch.setattr(
        launcher,
        "find_claude",
        lambda env: (_ for _ in ()).throw(AssertionError("must not launch")),
    )
    with pytest.raises(SystemExit) as exc:
        launcher.main(["zen", "--check"])
    assert exc.value.code == 0


def test_check_failure_exits_preflight_code(monkeypatch, capsys):
    monkeypatch.setattr(launcher, "ensure_token", lambda p=None: "tok")
    monkeypatch.setattr(launcher, "_fetch_json", lambda *a, **k: (None, None, ""))
    calls = []
    _patch_systemctl(monkeypatch, calls, cat_code=0, journal="tail line")
    _patch_sleep(monkeypatch, [])
    with pytest.raises(SystemExit) as exc:
        launcher.main(["nvidia", "--check"])
    assert exc.value.code == 1
    assert "tail line" in capsys.readouterr().out


def test_check_healthy_with_claude_env_unset(monkeypatch, capsys):
    # Handover path needs no Claude login: --check succeeds with every
    # Anthropic/Claude credential variable unset.
    for key in list(os.environ):
        if key.startswith("ANTHROPIC_") or key.startswith("CLAUDE_CODE_"):
            monkeypatch.delenv(key, raising=False)
    monkeypatch.setattr(launcher, "ensure_token", lambda p=None: "tok")
    monkeypatch.setattr(launcher, "_health_ok", lambda: True)
    _patch_fetch(monkeypatch, 200, 200, {"data": [{"id": m} for m in GO_LISTED]})
    with pytest.raises(SystemExit) as exc:
        launcher.main(["go", "--check"])
    assert exc.value.code == 0


def test_check_needs_gateway_mode(monkeypatch, capsys):
    monkeypatch.setattr(launcher, "ensure_token", lambda p=None: "tok")
    with pytest.raises(SystemExit) as exc:
        launcher.main(["cc", "--check"])
    assert exc.value.code == 2


# --- command file --------------------------------------------------------------


def test_command_file_contents():
    cmd = ROOT / ".claude" / "commands" / "frood-cc.md"
    text = cmd.read_text(encoding="utf-8")
    for token in ("go", "zen", "nvidia", "cc", "/gw"):
        assert token in text, token
    for bad in ("takeover", "/llm/v1"):
        assert bad not in text, bad
    assert "frood-cc-launcher.py" in text


@pytest.mark.parametrize("url", ["file:///example", "ftp://example.org", "http:///missing-host"])
def test_preflight_requires_http_gateway(url, monkeypatch):
    monkeypatch.setattr(
        launcher.urllib.request, "build_opener", lambda *args: pytest.fail("network")
    )
    status, data, error = launcher._fetch_json(url, {})
    assert status is data is None
    assert error


def test_preflight_stops_at_redirect(monkeypatch):
    from email.message import Message
    from io import BytesIO
    from urllib.request import HTTPHandler
    from urllib.response import addinfourl

    requests = []

    def redirect(self, req):
        requests.append(req.full_url)
        headers = Message()
        headers["Location"] = "http://other.invalid/models"
        response = addinfourl(BytesIO(b""), headers, req.full_url, 302)
        response.msg = "Found"
        return response

    monkeypatch.setenv("no_proxy", "*")
    monkeypatch.setattr(HTTPHandler, "http_open", redirect)
    url = "http://gateway.invalid/models"
    status, data, _ = launcher._fetch_json(url, {})
    assert requests == [url]
    assert status == 302
    assert data is None
