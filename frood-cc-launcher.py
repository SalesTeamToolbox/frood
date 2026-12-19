#!/usr/bin/env python3
"""
frood-cc-launcher.py - Launch terminal Claude Code through the Frood gateway (/gw).

Usage:
    python frood-cc-launcher.py [MODE] [--here] [--print-cmd] [--isolated] [--no-check] [--] [claude args...]

Modes:
    all       Claude Code through the Frood gateway with ALL connected providers/models
              discoverable in /model (recommended). Tier defaults are auto-picked.
    go        Claude Code via OpenCode Go models through the Frood gateway.
    zen       Claude Code via OpenCode Zen (free) models through the gateway.
    nvidia    Claude Code via Nvidia models through the Frood gateway.
    cc        Claude Code on the owner's normal Anthropic subscription (no gateway).
    status    Print one-line health, gateway and tier status.
    handover  Move live desktop sessions to gateway terminals (one picker, no ids).

Flags:
    --here        Replace this process with claude in the current terminal (execvpe).
    --print-cmd   Print the one-line launch command only; do not launch.
    --isolated    Use an isolated CLAUDE_CONFIG_DIR (XDG_CONFIG_HOME/frood/cc-gateway).
    --no-check    Skip the /gw/v1/models tier-id list check (health + auth still run).
    --check       Gateway modes only: run the token + preflight check and exit
                  (0 healthy, else preflight's exit code). Prints nothing secret.
    --mode <m>    Handover only: gateway mode for the new terminals (go, nvidia).
    --dry-run     Handover only: print the move plan; move nothing.
    --yes         Handover only: take the default ticks without prompting.
    --force       Handover only: allow ticking streams held by another session.

Handover usage:
    python frood-cc-launcher.py handover [--mode go|zen|nvidia] [--dry-run] [--yes] [--force]

Extra args after `--` are passed verbatim to `claude`.

With no argument, launches in `all` mode (gateway, all connected providers). The old modes opencode/cmdcode/openrouter
exit 2 with a pointer to the new modes.

The gateway token is read from FROOD_GATEWAY_TOKEN in the repo .env (next to this file),
generated there if missing, and passed to Claude Code only through the child process
environment -- never in argv and never printed.
"""

import fnmatch
import os
import secrets
import shutil
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

# --- Constants -----------------------------------------------------------------

GATEWAY_URL = os.getenv("FROOD_GATEWAY_URL", "http://127.0.0.1:8000/gw")
# Health lives at the gateway host without the /gw prefix, honoring the override.
_HEALTH_HOST = GATEWAY_URL.removesuffix("/gw")
HEALTH_URL = f"{_HEALTH_HOST}/health"
MODELS_URL = f"{GATEWAY_URL}/v1/models"
ROUTES_URL = f"{GATEWAY_URL}/v1/routes"

ENV_PATH = Path(__file__).resolve().parent / ".env"

# Tier model ids, each overridable by its own env var. These use the
# per-provider *-claude/ picker-alias form (not the bare upstream id) so the
# Custom Opus/Sonnet/Haiku rows collapse into the matching discovered row in
# Claude Code's /model picker instead of appearing twice under one label.
# Bare upstream ids route identically; overrides may use either form.
GO_OPUS_DEFAULT = "go-claude/kimi-k3"
GO_SONNET_DEFAULT = "go-claude/glm-5.3-flash"
GO_HAIKU_DEFAULT = "go-claude/deepseek-v4.1-flash"
ZEN_OPUS_DEFAULT = "zen-claude/nemotron-3-super-free"
ZEN_SONNET_DEFAULT = "zen-claude/qwen3.6-plus-free"
ZEN_HAIKU_DEFAULT = "zen-claude/minimax-m2.5-free"
# Standalone script (no repo imports): the id literal mirrors core.config.NVIDIA_DEFAULT_MODEL.
NV_OPUS_DEFAULT = "nv-claude/minimaxai/minimax-m3.1-flash"
NV_SONNET_DEFAULT = "nv-claude/minimaxai/minimax-m3.1-flash"
NV_HAIKU_DEFAULT = "nv-claude/nvidia/nemotron-3.5-lightning-30b-a3b"

GO_OPUS_ENV = "FROOD_CC_GO_OPUS"
GO_SONNET_ENV = "FROOD_CC_GO_SONNET"
GO_HAIKU_ENV = "FROOD_CC_GO_HAIKU"
ZEN_OPUS_ENV = "FROOD_CC_ZEN_OPUS"
ZEN_SONNET_ENV = "FROOD_CC_ZEN_SONNET"
ZEN_HAIKU_ENV = "FROOD_CC_ZEN_HAIKU"
NV_OPUS_ENV = "FROOD_CC_NV_OPUS"
NV_SONNET_ENV = "FROOD_CC_NV_SONNET"
NV_HAIKU_ENV = "FROOD_CC_NV_HAIKU"

MODE_LABELS = {"go": "Go", "zen": "Zen", "nvidia": "Nvidia", "all": "All"}

# Picker-alias prefixes (mirror dashboard/gateway.py). The tier NAME shown in
# the picker strips these so a custom row and its discovered row read alike.
ALIAS_PREFIXES = ("go-claude/", "zen-claude/", "nv-claude/")


def _display_id(tier_id: str) -> str:
    """Bare upstream id for the picker label (alias prefix stripped)."""
    for prefix in ALIAS_PREFIXES:
        if tier_id.startswith(prefix):
            return tier_id[len(prefix) :]
    return tier_id


COMPACT_WINDOW_DEFAULT = 100000
COMPACT_WINDOW_ENV = "FROOD_CC_COMPACT_WINDOW"

# Env var allowlist copied into the child (exact matches, plus LC_* and XDG_*).
ALLOWLIST_EXACT = {
    "HOME",
    "USER",
    "LOGNAME",
    "PATH",
    "SHELL",
    "TERM",
    "COLORTERM",
    "LANG",
    "TZ",
    "TMPDIR",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "EDITOR",
    "VISUAL",
}

# Denylist wins over the allowlist. Dropped: the desktop app's CLAUDE_CODE_* host-auth
# vars, ANTHROPIC_BASE_URL/ANTHROPIC_API_KEY, ELECTRON/OTEL telemetry, API keys, and
# any *TOKEN* (the gateway token is re-set below, by necessity, in the child env).
# SSH_AUTH_SOCK and DBUS_SESSION_BUS_ADDRESS are also dropped: model-run shell commands
# would otherwise inherit them.
DENY_PATTERNS = (
    "CLAUDE*",
    "ANTHROPIC*",
    "CLAUDECODE",
    "ELECTRON*",
    "OTEL*",
    "*_API_KEY",
    "*TOKEN*",
)
DENY_EXACT = {"SSH_AUTH_SOCK", "DBUS_SESSION_BUS_ADDRESS"}

EXIT_USAGE = 2
EXIT_MISSING_CLAUDE = 1
EXIT_PREFAIL = 1

GATEWAY_ERROR_CAP = 200


# --- .env / token --------------------------------------------------------------


def _strip_quotes(value: str) -> str:
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
        return value[1:-1]
    return value


def read_token(env_path: Path = ENV_PATH):
    """Return FROOD_GATEWAY_TOKEN from a simple KEY=VALUE .env file, or None.

    Ignores comment lines and blank lines; strips surrounding quotes. Never prints
    or logs the token.
    """
    try:
        text = env_path.read_text(encoding="utf-8")
    except OSError:
        return None
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if "=" not in line:
            continue
        key, _, value = line.partition("=")
        if key.strip() == "FROOD_GATEWAY_TOKEN":
            value = _strip_quotes(value)
            if value:
                return value
            # Empty value is treated as missing: the key will be (re)generated.
    return None


def ensure_token(env_path: Path = ENV_PATH) -> str:
    """Return the gateway token, generating and persisting it if missing.

    A missing key is generated with secrets.token_urlsafe(32) and appended to .env.
    A missing .env is created with mode 0600. An existing file's mode is left
    unchanged unless it is looser than 0600, in which case it is tightened and one
    line is printed. Returns the token (never printed).

    Sets ensure_token.just_generated True when this call generated a token (so
    the caller can restart Frood to pick it up), False when it reused one.
    """
    token = read_token(env_path)
    if token:
        ensure_token.just_generated = False
        return token

    token = secrets.token_urlsafe(32)
    line = f"FROOD_GATEWAY_TOKEN={token}\n"

    try:
        if not env_path.exists():
            fd = os.open(str(env_path), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(line)
            os.chmod(str(env_path), 0o600)
        else:
            text = env_path.read_text(encoding="utf-8")
            if text and not text.endswith("\n"):
                line = "\n" + line
            with open(str(env_path), "a", encoding="utf-8") as handle:
                handle.write(line)
            mode = stat.S_IMODE(os.stat(str(env_path)).st_mode)
            if mode != 0o600:
                os.chmod(str(env_path), 0o600)
                print(f"tightened .env permissions to 0600: {env_path}")
    except OSError as exc:
        print(f"cannot write gateway token to {env_path}: {exc}")
        sys.exit(EXIT_PREFAIL)

    print("generated a gateway token in .env")
    ensure_token.just_generated = True
    return token


# A fresh import never generated: main() reads this to decide a restart.
ensure_token.just_generated = False


# --- Env building --------------------------------------------------------------


def _allowed(key: str) -> bool:
    return key in ALLOWLIST_EXACT or key.startswith("LC_") or key.startswith("XDG_")


def _denied(key: str) -> bool:
    if key in DENY_EXACT:
        return True
    return any(fnmatch.fnmatchcase(key, pat) for pat in DENY_PATTERNS)


def _tier_ids(mode: str):
    """Return (opus, sonnet, haiku) for the mode, honoring env overrides."""
    if mode == "go":
        return (
            os.getenv(GO_OPUS_ENV, GO_OPUS_DEFAULT),
            os.getenv(GO_SONNET_ENV, GO_SONNET_DEFAULT),
            os.getenv(GO_HAIKU_ENV, GO_HAIKU_DEFAULT),
        )
    if mode == "zen":
        return (
            os.getenv(ZEN_OPUS_ENV, ZEN_OPUS_DEFAULT),
            os.getenv(ZEN_SONNET_ENV, ZEN_SONNET_DEFAULT),
            os.getenv(ZEN_HAIKU_ENV, ZEN_HAIKU_DEFAULT),
        )
    if mode == "nvidia":
        return (
            os.getenv(NV_OPUS_ENV, NV_OPUS_DEFAULT),
            os.getenv(NV_SONNET_ENV, NV_SONNET_DEFAULT),
            os.getenv(NV_HAIKU_ENV, NV_HAIKU_DEFAULT),
        )
    raise ValueError(f"unknown mode: {mode}")


def _pick_all_tiers(listed: set[str]) -> tuple[str, str, str]:
    """Pick (opus, sonnet, haiku) defaults for mode 'all' from listed ids.

    Prefer Go aliases, then Zen, then Nvidia; fall back to the first listed
    alias of each provider if the preferred defaults are missing.
    """
    go_ids = [i for i in listed if i.startswith("go-claude/")]
    zen_ids = [i for i in listed if i.startswith("zen-claude/")]
    nv_ids = [i for i in listed if i.startswith("nv-claude/")]

    def pick(preferred: tuple[str, str, str], fallbacks: list[str]) -> str:
        for p in preferred:
            if p in listed:
                return p
        for f in fallbacks:
            if f in listed:
                return f
        # last resort: any listed
        return next(iter(listed))

    opus = pick(
        (GO_OPUS_DEFAULT, ZEN_OPUS_DEFAULT, NV_OPUS_DEFAULT),
        go_ids + zen_ids + nv_ids,
    )
    sonnet = pick(
        (GO_SONNET_DEFAULT, ZEN_SONNET_DEFAULT, NV_SONNET_DEFAULT),
        go_ids + zen_ids + nv_ids,
    )
    haiku = pick(
        (GO_HAIKU_DEFAULT, ZEN_HAIKU_DEFAULT, NV_HAIKU_DEFAULT),
        go_ids + zen_ids + nv_ids,
    )
    return opus, sonnet, haiku


def _all_tier_ids() -> dict[str, tuple[str, str, str]]:
    """Tier ids for every gateway mode (used for the subagent pick)."""
    return {mode: _tier_ids(mode) for mode in ("go", "zen", "nvidia")}


def pick_subagent_model(mode: str, routes: dict) -> str | None:
    """Subagent model on another provider, or None when none is available.

    Pure: ``routes`` is the ``routes`` map from GET /gw/v1/routes
    (``{model_id: ["provider:upstream", ...]}``). The top-level session runs
    the picked model strictly (the gateway never substitutes), so subagents
    are pointed at a different provider's sonnet tier — free providers
    first — and never drain the picked subscription. Returns None when no
    other provider has a route (the caller then leaves
    ``CLAUDE_CODE_SUBAGENT_MODEL`` unset).
    """
    if not isinstance(routes, dict):
        return None
    present = set()
    for entries in routes.values():
        if isinstance(entries, list):
            for entry in entries:
                if isinstance(entry, str) and ":" in entry:
                    present.add(entry.split(":", 1)[0])
    tiers = _all_tier_ids()
    for other in ("zen", "nvidia", "go"):
        if other == mode or other not in present or other not in tiers:
            continue
        return tiers[other][1]
    return None


def fetch_routes(token: str) -> dict:
    """GET the gateway route table; {} when unreachable (never throws)."""
    try:
        status, data, _ = _fetch_json(ROUTES_URL, {"Authorization": f"Bearer {token}"})
    except Exception:
        return {}
    if status != 200 or not isinstance(data, dict):
        return {}
    routes = data.get("routes")
    return routes if isinstance(routes, dict) else {}


def _int_env(name: str, default: int) -> int:
    try:
        return int(os.getenv(name, ""))
    except (TypeError, ValueError):
        return default


def _clean_path(path: str) -> str:
    """Return PATH with Windows-style entries removed (drive letters, backslashes).

    A no-op on a normal Linux PATH; keeps the Mandate's "remove the Windows paths"
    requirement fulfilled even when base_env was copied from a mixed/Cross-OS shell.
    """
    if not path:
        return path
    keep = []
    for entry in path.split(os.pathsep):
        if not entry:
            continue
        if ":" in entry and entry[0].isalpha() and len(entry) >= 2 and entry[1] == ":":
            continue  # Windows drive letter, e.g. C:\tools
        if "\\" in entry:
            continue  # Windows backslash path
        keep.append(entry)
    return os.pathsep.join(keep)


def _isolated_config_dir() -> str:
    base = os.getenv("XDG_CONFIG_HOME") or str(Path.home() / ".config")
    return str(Path(base) / "frood" / "cc-gateway")


def build_env(
    mode: str,
    token: str,
    base_env: dict,
    isolated: bool = False,
    subagent_model: str | None = None,
    listed_ids: set[str] | None = None,
) -> dict:
    """Pure function: return the child process env for the given mode.

    Starts from an allowlist of base_env, applies the denylist, then adds the
    gateway/tier variables for go/zen/nvidia/all. Never prints or logs the token.
    """
    env = {}
    for key, value in base_env.items():
        if _allowed(key) and not _denied(key):
            env[key] = _clean_path(value) if key == "PATH" else value

    mode = mode.lower()
    if mode in ("go", "zen", "nvidia", "all"):
        env["ANTHROPIC_BASE_URL"] = GATEWAY_URL
        env["ANTHROPIC_AUTH_TOKEN"] = token
        if mode == "all":
            if listed_ids is None:
                listed_ids = set()
            opus, sonnet, haiku = _pick_all_tiers(listed_ids)
            label = "Gateway"
        else:
            opus, sonnet, haiku = _tier_ids(mode)
            label = MODE_LABELS[mode]
        env["ANTHROPIC_DEFAULT_OPUS_MODEL"] = opus
        env["ANTHROPIC_DEFAULT_SONNET_MODEL"] = sonnet
        env["ANTHROPIC_DEFAULT_HAIKU_MODEL"] = haiku
        env["ANTHROPIC_DEFAULT_OPUS_MODEL_NAME"] = f"{label} {_display_id(opus)}"
        env["ANTHROPIC_DEFAULT_SONNET_MODEL_NAME"] = f"{label} {_display_id(sonnet)}"
        env["ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME"] = f"{label} {_display_id(haiku)}"
        env["ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES"] = ""
        env["ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES"] = ""
        env["ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES"] = ""
        if subagent_model:
            env["CLAUDE_CODE_SUBAGENT_MODEL"] = subagent_model
        else:
            env.pop("CLAUDE_CODE_SUBAGENT_MODEL", None)
        # CLAUDE_CODE_MAX_CONTEXT_TOKENS is only read with DISABLE_COMPACT;
        # CLAUDE_CODE_AUTO_COMPACT_WINDOW below does the capping.
        env.pop("CLAUDE_CODE_MAX_CONTEXT_TOKENS", None)
        env["CLAUDE_CODE_AUTO_COMPACT_WINDOW"] = str(
            _int_env(COMPACT_WINDOW_ENV, COMPACT_WINDOW_DEFAULT)
        )
        env["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] = "1"
        env["CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY"] = "1"
        env["DISABLE_TELEMETRY"] = "1"
        env["CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS"] = "1"
        env["FROOD_CC_MODE"] = mode
    # cc: allowlist only, no gateway or tier variables.

    if isolated:
        config_dir = _isolated_config_dir()
        Path(config_dir).mkdir(parents=True, exist_ok=True)
        os.chmod(config_dir, 0o700)
        env["CLAUDE_CONFIG_DIR"] = config_dir

    return env


# --- Frood auto-start ---------------------------------------------------------

FROOD_START_TIMEOUT_S = 15
FROOD_WAIT_S = 60
FROOD_POLL_S = 1


def _systemctl(args, timeout=FROOD_START_TIMEOUT_S):
    """Run a systemd command (systemctl / journalctl / systemd-run argv).

    The seam tests monkeypatch: no test ever starts a real unit through this.
    """
    return subprocess.run(list(args), capture_output=True, text=True, timeout=timeout)


def _health_ok():
    """True when Frood answers the health endpoint (wraps _fetch_json)."""
    try:
        status, _, _ = _fetch_json(HEALTH_URL, {})
    except Exception:
        return False
    return status == 200


def _sleep(seconds):
    time.sleep(seconds)


def _repo_root():
    return str(Path(__file__).resolve().parent)


def _frood_unit_exists():
    """True when `systemctl --user cat frood.service` succeeds (unit exists)."""
    try:
        r = _systemctl(
            ["systemctl", "--user", "cat", "frood.service"],
            timeout=FROOD_START_TIMEOUT_S,
        )
    except Exception:
        return False
    return r.returncode == 0


def _tail_journal(unit, lines=20):
    """Print the last lines of the unit's journal (best effort, never throws)."""
    try:
        r = _systemctl(
            ["journalctl", "--user", "-u", unit, "--no-pager", "-n", str(lines)],
            timeout=FROOD_START_TIMEOUT_S,
        )
    except Exception as exc:
        print(f"could not read {unit} journal: {exc}")
        return
    out = (r.stdout or "").strip()
    if out:
        print(out)
    elif (r.stderr or "").strip():
        print((r.stderr or "").strip())


def _poll_healthy(timeout_s=FROOD_WAIT_S):
    """Poll the health endpoint every 1 s; return (healthy, waited_seconds)."""
    waited = 0
    while True:
        if _health_ok():
            return True, waited
        if waited >= timeout_s:
            return False, waited
        _sleep(FROOD_POLL_S)
        waited += FROOD_POLL_S


class _NoSystemd(Exception):
    """systemctl/systemd-run are absent (e.g. a non-systemd host)."""


def _start_frood():
    """Start Frood and wait up to 60 s. Exits EXIT_PREFAIL when still down."""
    if _frood_unit_exists():
        unit = "frood.service"
        argv = ["systemctl", "--user", "start", unit]
    else:
        # Never a child of the terminal or the app scope: oomd kills those.
        unit = "frood-adhoc"
        repo = _repo_root()
        argv = [
            "systemd-run",
            "--user",
            "--unit=frood-adhoc",
            "--collect",
            "-p",
            f"WorkingDirectory={repo}",
            f"{repo}/.venv/bin/python",
            "frood.py",
            "--port",
            "8000",
        ]
    try:
        _systemctl(argv, timeout=FROOD_START_TIMEOUT_S)
    except FileNotFoundError as exc:
        raise _NoSystemd(f"{argv[0]} is not on PATH") from exc
    except Exception as exc:
        print(f"could not start {unit}: {exc}")
        sys.exit(EXIT_PREFAIL)
    ok, waited = _poll_healthy()
    if ok:
        print(f"starting Frood… ready in {waited}s")
        return
    _tail_journal(unit)
    sys.exit(EXIT_PREFAIL)


def _restart_frood():
    """Restart frood.service after a new token; wait up to 60 s for health."""
    print("restarting Frood to pick up the new gateway token…")
    try:
        _systemctl(
            ["systemctl", "--user", "restart", "frood.service"],
            timeout=FROOD_START_TIMEOUT_S,
        )
    except FileNotFoundError as exc:
        raise _NoSystemd("systemctl is not on PATH") from exc
    except Exception as exc:
        print(f"could not restart frood.service: {exc}")
        sys.exit(EXIT_PREFAIL)
    ok, waited = _poll_healthy()
    if ok:
        print(f"restarted Frood… ready in {waited}s")
        return
    _tail_journal("frood.service")
    sys.exit(EXIT_PREFAIL)


def _ensure_frood(token_new):
    """Start or restart Frood as needed; return when the health check passes."""
    if token_new and _frood_unit_exists():
        _restart_frood()
        return
    if _health_ok():
        return
    _start_frood()


# --- HTTP preflight ------------------------------------------------------------


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Keep gateway requests and their authorization headers on the configured endpoint."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _fetch_json(url: str, headers: dict, timeout: float = 5.0):
    """GET url, return (status, parsed_json_or_None, error_message_or_None)."""
    try:
        req = urllib.request.Request(url, headers=headers, method="GET")
    except ValueError as exc:
        return None, None, str(exc)
    if req.type not in ("http", "https") or not req.host:
        return None, None, "Expected an HTTP or HTTPS gateway URL"
    try:
        with urllib.request.build_opener(_NoRedirect).open(req, timeout=timeout) as response:
            body = response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", "replace")
        return exc.code, None, body
    except (urllib.error.URLError, OSError, TimeoutError) as exc:
        return None, None, str(exc)
    try:
        import json

        return 200, json.loads(body), None
    except (ValueError, TypeError):
        return 200, None, body


def _gateway_error_message(body: str, token: str, status: int | None = None) -> str:
    """Extract error.message from a gateway JSON body, capped and token-redacted.

    Never echoes the raw body: when the JSON carries no error.message, fall back
    to a fixed description naming the HTTP status.
    """
    message = ""
    try:
        import json

        data = json.loads(body)
        if isinstance(data, dict):
            err = data.get("error")
            if isinstance(err, dict):
                message = err.get("message", "") or ""
            elif isinstance(err, str):
                message = err
    except (ValueError, TypeError):
        pass
    if not message:
        message = f"gateway error (HTTP {status})" if status is not None else "gateway error"
    message = message.replace(token, "***")
    return message[:GATEWAY_ERROR_CAP]


def preflight(mode: str, token: str, no_check: bool) -> set[str]:
    """Run gateway preflight for go/zen/nvidia/all. Exits on failure.

    Returns the set of listed gateway model ids. Unless no_check, a failed
    health check starts/restarts Frood as needed.
    """
    token_new = getattr(ensure_token, "just_generated", False) is True
    if no_check:
        if not _health_ok():
            print("Frood is not running: start it with `systemctl --user start frood.service`")
            sys.exit(EXIT_PREFAIL)
    else:
        try:
            _ensure_frood(token_new)
        except _NoSystemd:
            print("Frood is not running: start it with `python frood.py`")
            sys.exit(EXIT_PREFAIL)

    headers = {"Authorization": f"Bearer {token}"}
    status, data, body = _fetch_json(MODELS_URL, headers)

    if status == 401:
        print("gateway token mismatch: restart Frood after the token was generated")
        sys.exit(EXIT_PREFAIL)
    if status == 503:
        print(_gateway_error_message(body or "", token, status))
        sys.exit(EXIT_PREFAIL)
    if status == 404:
        print("this Frood has no gateway (/gw); update and restart Frood")
        sys.exit(EXIT_PREFAIL)
    if status != 200 or not isinstance(data, dict):
        print(f"gateway /gw/v1/models unexpected ({status}); is Frood running?")
        sys.exit(EXIT_PREFAIL)

    listed = {m.get("id") for m in (data.get("data") or []) if isinstance(m, dict)}
    if mode == "all":
        if not listed:
            print("gateway lists no models (no connected providers with keys?)")
            sys.exit(EXIT_PREFAIL)
        return listed
    missing = [tid for tid in _tier_ids(mode) if tid not in listed]
    if missing and not no_check:
        names = ", ".join(missing)
        print(f"gateway does not list tier model id(s): {names}")
        sys.exit(EXIT_PREFAIL)
    return listed


# --- Launch --------------------------------------------------------------------


def find_claude(env: dict) -> str:
    """Find the claude executable on the clean env's PATH. Exit if missing."""
    path = shutil.which("claude", path=env.get("PATH", os.defpath))
    if not path:
        print("claude is not on PATH: install Claude Code and try again")
        sys.exit(EXIT_MISSING_CLAUDE)
    return path


def launch_here(claude: str, claude_args: list, env: dict) -> None:
    """Replace this process with claude in the current terminal."""
    os.execvpe(claude, [claude, *claude_args], env)  # noqa: S606


def launch_new_terminal(
    claude: str, mode: str, flags: list, claude_args: list, env: dict, launcher_path: str
) -> None:
    """Open a new terminal running this launcher with --here."""
    child_env = {
        k: v
        for k, v in env.items()
        if k not in ("ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "FROOD_CC_MODE")
        and not k.startswith("ANTHROPIC_DEFAULT_")
    }
    cmd = ["xdg-terminal-exec", sys.executable, launcher_path, mode, "--here"]
    cmd.extend(flags)
    cmd.extend(["--", *claude_args])
    subprocess.Popen(cmd, env=child_env, start_new_session=True)
    print(f"opened a new terminal: Claude Code on {mode}")
    sys.exit(0)


def print_command(
    mode: str, flags: list, claude_args: list, launcher_path: str, here: bool
) -> None:
    """Print the one-line launch command."""
    parts = ["python3", launcher_path, mode]
    if here:
        parts.append("--here")
    parts.extend(flags)
    if claude_args:
        parts.extend(["--", *claude_args])
    print(" ".join(parts))


def run_handover(handover_mode: str, dry_run: bool, yes: bool, force: bool) -> int:
    """Run the desktop-to-terminal picker; return its exit code.

    Delegates to orchestrator/bin/cc-handover.mjs pick so the launcher stays a
    thin wrapper. Never prints the gateway token (it is not in argv or env).

    From a TTY the picker runs in place, as today. Off a TTY (e.g. OpenCode)
    with a display, the picker is re-spawned detached in a new terminal and this
    process exits 0; off a TTY with no display, the by-hand command is printed
    and this returns EXIT_PREFAIL (a handover that cannot open anything fails,
    on purpose unlike the gateway print path).
    """
    launcher_path = str(Path(__file__).resolve())
    repo = str(Path(__file__).resolve().parent)
    same_flags = ["--mode", handover_mode]
    if dry_run:
        same_flags.append("--dry-run")
    if yes:
        same_flags.append("--yes")
    if force:
        same_flags.append("--force")
    try:
        tty = sys.stdin.isatty()
    except Exception:
        tty = False
    if not tty:
        manual = " ".join(["python3", launcher_path, "handover", *same_flags])
        has_display = bool(os.getenv("WAYLAND_DISPLAY") or os.getenv("DISPLAY"))
        if has_display and shutil.which("xdg-terminal-exec"):
            try:
                subprocess.Popen(
                    [
                        "xdg-terminal-exec",
                        "--title=frood-cc handover",
                        f"--dir={repo}",
                        "--",
                        sys.executable,
                        launcher_path,
                        "handover",
                        *same_flags,
                    ],
                    start_new_session=True,
                )
            except (FileNotFoundError, OSError) as exc:
                print(manual)
                print(f"could not open a terminal: {exc}")
                return EXIT_PREFAIL
            print("opened a new terminal: frood-cc handover")
            return 0
        print(manual)
        return EXIT_PREFAIL
    script = Path(__file__).resolve().parent / "orchestrator" / "bin" / "cc-handover.mjs"
    cmd = ["node", str(script), "pick", "--mode", handover_mode]
    if dry_run:
        cmd.append("--dry-run")
    if yes:
        cmd.append("--yes")
    if force:
        cmd.append("--force")
    try:
        proc = subprocess.run(cmd)
        return proc.returncode
    except FileNotFoundError:
        print("node is not on PATH: install node and try again")
        return 1
    # No timeout: the interactive picker must not be killed mid-prompt.


# --- status --------------------------------------------------------------------


def status() -> None:
    """Print one-line status for health, gateway, tiers and current mode.

    A failed health check starts Frood first (as in preflight, unless no
    systemd user bus exists — then it stays read-only like before); status
    never generates or writes .env and always exits 0.
    """
    # Frood health.
    try:
        h_status, _, _ = _fetch_json(HEALTH_URL, {}, timeout=3.0)
    except Exception:
        h_status = None
    if h_status != 200:
        try:
            _ensure_frood(False)
        except _NoSystemd:
            h_status = None  # no systemd here (e.g. the claude.bat caller)
        else:
            try:
                h_status, _, _ = _fetch_json(HEALTH_URL, {}, timeout=3.0)
            except Exception:
                h_status = None
    if h_status is None:
        health = "unreachable"
    elif h_status == 200:
        health = "ok"
    else:
        health = f"unreachable ({h_status})"
    print(f"frood health: {health}")

    # Gateway reachability + auth (no token shown). Read-only token read only;
    # status never generates or writes .env.
    token = read_token(ENV_PATH)
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    try:
        g_status, _, _ = _fetch_json(MODELS_URL, headers, timeout=5.0)
        if g_status is None:
            gateway = "unreachable"
        elif g_status == 401:
            gateway = "reachable, auth required"
        elif g_status == 200:
            gateway = "reachable, auth ok"
        else:
            gateway = f"reachable ({g_status})"
    except Exception:
        gateway = "unreachable"
    print(f"gateway: {gateway}")

    # Tier ids.
    for tier_mode in ("go", "zen", "nvidia"):
        ids = ", ".join(_tier_ids(tier_mode))
        print(f"{tier_mode} tier ids: {ids}")

    # Providers the gateway can serve right now (dynamic discovery: only
    # providers with keys are listed in /gw/v1/routes).
    try:
        routes = fetch_routes(token) if token else {}
        providers = sorted(
            {
                entry.split(":", 1)[0]
                for entries in routes.values()
                if isinstance(entries, list)
                for entry in entries
                if isinstance(entry, str) and ":" in entry
            }
        )
        print(f"gateway providers: {', '.join(providers) if providers else 'none'}")
    except Exception:
        print("gateway providers: unknown")

    # Current mode.
    mode = os.getenv("FROOD_CC_MODE")
    print(f"current mode: {mode if mode else 'subscription'}")


# --- CLI -----------------------------------------------------------------------


def usage() -> str:
    return __doc__


def parse_args(argv: list):
    """Parse argv into (mode, flags, claude_args).

    flags: dict with here/print_cmd/isolated/no_check/check/dry_run/yes/force
    booleans and handover_mode ("go", "zen" or "nvidia" after validation in main).
    Returns (mode or None, flags, claude_args).
    """
    flags = {
        "here": False,
        "print_cmd": False,
        "isolated": False,
        "no_check": False,
        "check": False,
        "dry_run": False,
        "yes": False,
        "force": False,
        "handover_mode": "go",
    }
    mode = None
    claude_args = []
    after_dash_dash = False
    i = 0
    while i < len(argv):
        token = argv[i]
        if after_dash_dash:
            claude_args.append(token)
            i += 1
            continue
        if token == "--":
            after_dash_dash = True
        elif token == "--here":
            flags["here"] = True
        elif token == "--print-cmd":
            flags["print_cmd"] = True
        elif token == "--isolated":
            flags["isolated"] = True
        elif token == "--no-check":
            flags["no_check"] = True
        elif token == "--check":
            flags["check"] = True
        elif token == "--dry-run":
            flags["dry_run"] = True
        elif token == "--yes":
            flags["yes"] = True
        elif token == "--force":
            flags["force"] = True
        elif token == "--mode":
            # Value flag for handover; validated in main. A missing value is
            # left for main to refuse.
            if i + 1 < len(argv) and not argv[i + 1].startswith("--"):
                flags["handover_mode"] = argv[i + 1]
                i += 1
            else:
                flags["handover_mode"] = ""
        elif token.startswith("--") or token.startswith("-"):
            # Unknown flag: ignore (or could error); treat as claude arg only if after mode.
            # Keep simple: unknown leading flags are errors handled by mode routing below.
            claude_args.append(token)
        elif mode is None:
            mode = token
        else:
            claude_args.append(token)
        i += 1
    return mode, flags, claude_args


OLD_MODES = {"opencode", "cmdcode", "openrouter"}


def main(argv: list | None = None) -> int:
    if argv is None:
        argv = sys.argv[1:]

    if not argv:
        argv = ["all"]

    mode, flags, claude_args = parse_args(argv)

    if mode is None:
        print(usage())
        sys.exit(EXIT_USAGE)

    mode_lower = mode.lower()

    # Old modes: pointer to the new ones, exit 2.
    if mode_lower in OLD_MODES:
        print(
            f"'{mode}' is retired. Use: all | go | zen | nvidia | cc | status  "
            "(targets the Frood gateway at /gw). Run `python frood-cc-launcher.py` for usage."
        )
        sys.exit(EXIT_USAGE)

    if mode_lower not in ("all", "go", "zen", "nvidia", "cc", "status", "handover"):
        print(f"unknown mode: {mode}")
        print(usage())
        sys.exit(EXIT_USAGE)

    if mode_lower == "handover":
        handover_mode = str(flags.get("handover_mode") or "")
        if handover_mode not in ("go", "zen", "nvidia"):
            print(f"handover --mode must be go, zen or nvidia, not {handover_mode!r}")
            print(usage())
            sys.exit(EXIT_USAGE)
        sys.exit(run_handover(handover_mode, flags["dry_run"], flags["yes"], flags["force"]))

    flags_list = []
    if flags["isolated"]:
        flags_list.append("--isolated")
    if flags["no_check"]:
        flags_list.append("--no-check")

    if mode_lower == "status":
        status()
        sys.exit(0)

    # Models starting with claude never go through the gateway (only relevant for pinned tiers).
    if mode_lower in ("go", "zen", "nvidia"):
        for tid in _tier_ids(mode_lower):
            if tid.lower().startswith("claude"):
                print(
                    f"tier model id '{tid}' starts with 'claude' and is refused: "
                    "models starting with claude never go through the gateway"
                )
                sys.exit(EXIT_USAGE)

    token = None
    if mode_lower in ("all", "go", "zen", "nvidia"):
        token = ensure_token(ENV_PATH)

    launcher_path = str(Path(__file__).resolve())

    if flags["print_cmd"]:
        print_command(mode_lower, flags_list, claude_args, launcher_path, here=True)
        sys.exit(0)

    if flags["check"]:
        if mode_lower not in ("all", "go", "zen", "nvidia"):
            print("--check needs all, go, zen or nvidia")
            sys.exit(EXIT_USAGE)
        listed = preflight(mode_lower, token, flags["no_check"])
        if mode_lower == "all":
            print(f"gateway ok: {len(listed)} models listed")
        sys.exit(0)

    listed_ids = None
    if mode_lower in ("all", "go", "zen", "nvidia"):
        listed_ids = preflight(mode_lower, token, flags["no_check"])

    subagent_model = pick_subagent_model(mode_lower, fetch_routes(token))
    base_env = dict(os.environ)
    env = build_env(
        mode_lower,
        token,
        base_env,
        isolated=flags["isolated"],
        subagent_model=subagent_model,
        listed_ids=listed_ids,
    )

    claude = find_claude(env)

    if flags["here"]:
        launch_here(claude, claude_args, env)

    has_display = bool(os.getenv("WAYLAND_DISPLAY") or os.getenv("DISPLAY"))
    if has_display and shutil.which("xdg-terminal-exec"):
        launch_new_terminal(claude, mode_lower, flags_list, claude_args, env, launcher_path)

    print_command(mode_lower, flags_list, claude_args, launcher_path, here=True)
    sys.exit(0)


if __name__ == "__main__":
    sys.exit(main())
