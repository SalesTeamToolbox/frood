#!/usr/bin/env python3
"""
Frood Desktop App — system tray manager for the Frood gateway.

Features:
- System tray icon with gateway status
- Monitors Frood gateway health every 10 s
- Auto-launches Frood if the gateway is down
- Auto-switches OpenCode between gateway and direct mode (api_base only)
- Shows gateway status, connected providers, model routing

The app edits exactly one user config file: the OpenCode config
(~/.config/opencode/opencode.json), key ``api_base``. It never touches
Claude Code settings, never runs ``pip install`` at runtime, and never
writes API keys to disk.
"""

from __future__ import annotations

import fcntl
import json
import logging
import os
import stat
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from pathlib import Path

logger = logging.getLogger(__name__)

FROOD_ROOT = Path(__file__).resolve().parent
GATEWAY_URL = "http://127.0.0.1:8000/gw"
HEALTH_ENDPOINT = "http://127.0.0.1:8000/health"
MODELS_ENDPOINT = "http://127.0.0.1:8000/llm/models"
GATEWAY_MODELS_ENDPOINT = "http://127.0.0.1:8000/gw/v1/models"

# OpenCode config locations. The OpenCode config (api_base key) is the only
# user config file this app edits; Claude Code settings are never touched.
OPENCODE_CONFIG_DIR = Path.home() / ".config" / "opencode"
OPENCODE_CONFIG = OPENCODE_CONFIG_DIR / "opencode.json"

# Frood state + single-instance lock live under the gitignored .frood/ dir.
FROOD_STATE_FILE = FROOD_ROOT / ".frood" / "desktop_state.json"
LOCK_FILE = FROOD_ROOT / ".frood" / "desktop.lock"

# Check interval (seconds).
CHECK_INTERVAL = 10

# The Frood process started by this app, so stop_frood stops exactly one pid.
_started_proc: subprocess.Popen | None = None


# ─── Display detection ──────────────────────────────────────────────────────


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Keep gateway requests and their authorization headers on the configured endpoint."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _runtime_dir() -> Path:
    return Path(os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}")


def get_display_environment() -> dict:
    """Get display environment info for GUI apps."""
    return {
        "display": os.environ.get("DISPLAY"),
        "wayland_display": os.environ.get("WAYLAND_DISPLAY"),
        "xdg_session_type": os.environ.get("XDG_SESSION_TYPE"),
        "xauthority": os.environ.get("XAUTHORITY"),
        "dbus_session_bus": os.environ.get("DBUS_SESSION_BUS_ADDRESS"),
    }


def has_graphical_display() -> bool:
    """Check if we have access to a real graphical display (not just env vars)."""
    env = get_display_environment()

    # Check Wayland
    if env["wayland_display"]:
        wayland_path = _runtime_dir() / env["wayland_display"]
        if wayland_path.is_socket():
            return True

    # Check X11
    if env["display"]:
        try:
            subprocess.run(["xset", "q"], capture_output=True, timeout=2, check=True)
            return True
        except (subprocess.CalledProcessError, FileNotFoundError, subprocess.TimeoutExpired):
            pass

    if env["xdg_session_type"] == "wayland":
        return any(sock.is_socket() for sock in _runtime_dir().glob("wayland-*"))
    if env["xdg_session_type"] == "x11":
        # Only probe the standard X11 socket directory. Never use it as XDG_RUNTIME_DIR.
        x11 = Path("/tmp/.X11-unix")  # nosec B108
        return any(sock.is_socket() for sock in x11.glob("X*"))

    return False


def setup_wayland_x11_env() -> None:
    """Set up environment variables for Wayland/X11 tray support."""
    if os.environ.get("XDG_SESSION_TYPE") == "wayland" and not os.environ.get("WAYLAND_DISPLAY"):
        if (_runtime_dir() / "wayland-0").is_socket():
            os.environ["WAYLAND_DISPLAY"] = "wayland-0"

    if not os.environ.get("XDG_RUNTIME_DIR"):
        os.environ["XDG_RUNTIME_DIR"] = f"/run/user/{os.getuid()}"


# ─── GUI imports (lazy) ─────────────────────────────────────────────────────


def _import_gui():
    """Import pystray and PIL lazily.

    Returns ``(pystray, Image, ImageDraw)`` or ``(None, None, None)`` when
    unavailable, so the suite and headless runs never need them.
    """
    try:
        import pystray
        from PIL import Image, ImageDraw

        return pystray, Image, ImageDraw
    except ImportError:
        return None, None, None


# ─── Icon generation ────────────────────────────────────────────────────────


def create_icon(color: str = "#6366f1"):
    """Create a simple Frood icon (PIL imported lazily)."""
    _, Image, ImageDraw = _import_gui()
    if Image is None:
        raise RuntimeError("PIL is not installed")
    size = 64
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    margin = 4
    draw.ellipse([margin, margin, size - margin, size - margin], fill=color)

    try:
        from PIL import ImageFont

        font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", 36)
    except Exception:
        font = ImageFont.load_default()

    text = "F"
    bbox = draw.textbbox((0, 0), text, font=font)
    text_width = bbox[2] - bbox[0]
    text_height = bbox[3] - bbox[1]
    x = (size - text_width) // 2
    y = (size - text_height) // 2 - 2
    draw.text((x, y), text, fill="white", font=font)
    return img


def create_status_icon(status: str = "down"):
    """Create icon with status indicator."""
    _, Image, ImageDraw = _import_gui()
    if Image is None:
        raise RuntimeError("PIL is not installed")
    base = create_icon()
    draw = ImageDraw.Draw(base)
    size = 64

    colors = {
        "healthy": "#22c55e",  # green
        "degraded": "#f59e0b",  # amber
        "down": "#ef4444",  # red
        "starting": "#3b82f6",  # blue
    }
    color = colors.get(status, "#6b7280")  # gray default

    draw.ellipse([size - 20, size - 20, size - 4, size - 4], fill=color, outline="white", width=2)
    return base


# ─── Gateway health ─────────────────────────────────────────────────────────


def check_gateway_health() -> dict:
    """Check Frood gateway health and return status info."""
    result = {
        "healthy": False,
        "gateway_up": False,
        "models_endpoint_up": False,
        "gateway_models_up": False,
        "providers": [],
        "models_count": 0,
        "error": None,
    }

    try:
        req = urllib.request.Request(HEALTH_ENDPOINT, method="GET")
        with urllib.request.build_opener(_NoRedirect).open(req, timeout=3) as resp:
            if resp.status == 200:
                result["gateway_up"] = True
    except Exception as exc:
        result["error"] = f"Health check failed: {exc}"
        return result

    # Try LLM models endpoint (proxy - may require auth)
    try:
        req = urllib.request.Request(MODELS_ENDPOINT, method="GET")
        with urllib.request.build_opener(_NoRedirect).open(req, timeout=5) as resp:
            if resp.status == 200:
                data = json.loads(resp.read().decode())
                result["models_endpoint_up"] = True
                result["models_count"] = len(data.get("data", []))
                for model in data.get("data", []):
                    provider = _provider_for_model(model)
                    if provider and provider not in result["providers"]:
                        result["providers"].append(provider)
    except Exception:
        pass

    # Try with gateway token if available
    gateway_token = os.environ.get("FROOD_GATEWAY_TOKEN", "")
    if gateway_token:
        if not result["models_endpoint_up"]:
            try:
                req = urllib.request.Request(MODELS_ENDPOINT, method="GET")
                req.add_header("Authorization", f"Bearer {gateway_token}")
                with urllib.request.build_opener(_NoRedirect).open(req, timeout=5) as resp:
                    if resp.status == 200:
                        data = json.loads(resp.read().decode())
                        result["models_endpoint_up"] = True
                        result["models_count"] = len(data.get("data", []))
                        for model in data.get("data", []):
                            provider = _provider_for_model(model)
                            if provider and provider not in result["providers"]:
                                result["providers"].append(provider)
            except Exception:
                pass

        try:
            req = urllib.request.Request(GATEWAY_MODELS_ENDPOINT, method="GET")
            req.add_header("Authorization", f"Bearer {gateway_token}")
            with urllib.request.build_opener(_NoRedirect).open(req, timeout=5) as resp:
                if resp.status == 200:
                    data = json.loads(resp.read().decode())
                    result["gateway_models_up"] = True
                    for model in data.get("data", []):
                        owned_by = model.get("owned_by", "")
                        if owned_by and owned_by not in result["providers"]:
                            result["providers"].append(owned_by)
        except Exception:
            pass

    result["healthy"] = result["gateway_up"]
    return result


def _provider_for_model(model: dict) -> str | None:
    model_id = model.get("id", "")
    if "/" in model_id:
        return model_id.split("/", 1)[0]
    if model_id.startswith(("gpt-", "o1", "o3")):
        return "openai"
    if model_id.startswith("claude-"):
        return "anthropic"
    return "zen"


# ─── Frood process ──────────────────────────────────────────────────────────


# pgrep pattern for a frood.py process, including forms started with arguments
# (e.g. `frood.py --port 8000`). The leading anchor excludes `test_frood.py`
# and `frood_desktop.py` themselves; the trailing anchor requires the script
# name to end the token (space or end of command line).
FROOD_PGREP_PATTERN = r"(^|[ /])frood\.py( |$)"


def is_frood_running() -> bool:
    """Check if *this* Frood (`frood.py`) is running.

    Matches command lines where ``frood.py`` is the script name, including when
    it is launched with arguments (``frood.py --port 8000``). The leading
    ``(^|[ /])`` anchor excludes ``test_frood.py`` and similar, and the trailing
    ``( |$)`` excludes ``frood_desktop.py``. Bracketing is unnecessary because
    the pattern is passed as a single argv element to pgrep, so pgrep cannot
    match itself.
    """
    try:
        result = subprocess.run(
            ["pgrep", "-f", FROOD_PGREP_PATTERN],
            capture_output=True,
            text=True,
        )
        return result.returncode == 0 and bool(result.stdout.strip())
    except Exception:
        return False


def start_frood() -> bool:
    """Start Frood in the background and record the process (exactly one pid)."""
    global _started_proc
    try:
        env = os.environ.copy()
        env["PYTHONPATH"] = str(FROOD_ROOT)
        venv_python = FROOD_ROOT / ".venv" / "bin" / "python"
        python_exe = str(venv_python) if venv_python.exists() else sys.executable
        proc = subprocess.Popen(
            [python_exe, "frood.py"],
            cwd=FROOD_ROOT,
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        _started_proc = proc
        time.sleep(3)
        return is_frood_running()
    except Exception:  # noqa: BLE001
        logger.exception("Failed to start Frood")
        return False


def stop_frood() -> bool:
    """Stop the Frood process this app started (exactly one pid, never pkill)."""
    global _started_proc
    proc = _started_proc
    _started_proc = None
    if proc is None:
        return False
    try:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)
        return not is_frood_running()
    except Exception:  # noqa: BLE001
        logger.exception("Failed to stop Frood")
        return False


# ─── OpenCode config (the only user config the app edits) ───────────────────


def get_opencode_config() -> dict | None:
    """Read OpenCode config. ``{}`` when absent, ``None`` when unparseable."""
    if not OPENCODE_CONFIG.exists():
        return {}
    try:
        return json.loads(OPENCODE_CONFIG.read_text(encoding="utf-8"))
    except Exception:
        return None


def _write_json_atomic(path: Path, data: dict) -> None:
    """Write JSON atomically: one-time .bak, temp file + os.replace, preserve mode."""
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        mode = stat.S_IMODE(path.stat().st_mode)
        bak = path.with_suffix(path.suffix + ".bak")
        if not bak.exists():
            bak.write_text(path.read_text(encoding="utf-8"), encoding="utf-8")
            os.chmod(bak, mode)
    else:
        mode = 0o600

    text = json.dumps(data, indent=2) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(text)
        os.chmod(tmp_name, mode)
        os.replace(tmp_name, path)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def set_gateway_mode(enabled: bool) -> dict:
    """Enable/disable gateway mode for OpenCode (api_base only).

    Returns ``{"opencode": bool}``. Claude Code settings are never touched.
    """
    results = {"opencode": False}
    config = get_opencode_config()
    if config is None:
        logger.error("OpenCode config %s is unparseable; refusing to write", OPENCODE_CONFIG)
        return results
    if enabled:
        config["api_base"] = GATEWAY_URL
    else:
        config.pop("api_base", None)
    try:
        _write_json_atomic(OPENCODE_CONFIG, config)
        results["opencode"] = True
    except Exception:  # noqa: BLE001
        logger.exception("OpenCode config write error")
    return results


def get_current_mode() -> bool:
    """Check if currently in gateway mode (OpenCode api_base points at the gateway)."""
    config = get_opencode_config()
    if config is None:
        return False
    return config.get("api_base") == GATEWAY_URL


# ─── OpenCode credentials ───────────────────────────────────────────────────


def get_opencode_credentials() -> dict:
    """Fetch API keys from OpenCode's auth system (best-effort, never fails hard)."""
    try:
        result = subprocess.run(
            ["opencode", "auth", "export"],
            capture_output=True,
            text=True,
            timeout=10,
        )
        if result.returncode != 0:
            return {}
        creds = json.loads(result.stdout)
    except Exception:
        return {}

    # Best-effort map from OpenCode integration ids to env var names.
    mapping = {
        "opencode-go": "ZEN_API_KEY",
        "nvidia": "NVIDIA_API_KEY",
        "opencode": "OPENROUTER_API_KEY",
    }

    found: dict[str, str] = {}
    for cred in creds:
        if not isinstance(cred, dict):
            continue
        if not cred.get("active"):
            continue
        integration = cred.get("integrationID")
        key_value = (
            (cred.get("value") or {}).get("key") if isinstance(cred.get("value"), dict) else None
        )
        if integration in mapping and key_value:
            found[mapping[integration]] = key_value
    return found


# ─── State persistence ──────────────────────────────────────────────────────


def load_state() -> dict:
    """Load desktop app state."""
    if FROOD_STATE_FILE.exists():
        try:
            return json.loads(FROOD_STATE_FILE.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {"auto_start": True, "auto_switch": True, "last_mode": None}


def save_state(state: dict) -> None:
    """Save desktop app state."""
    FROOD_STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
    FROOD_STATE_FILE.write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")


# ─── Desktop app class ──────────────────────────────────────────────────────


class FroodDesktopApp:
    def __init__(self) -> None:
        self.state = load_state()
        self.icon = None  # pystray.Icon, set in setup_icon
        self.running = True
        self.monitor_thread: threading.Thread | None = None
        self.last_health = {}
        self.gateway_was_up = False
        self._icon_error: BaseException | None = None
        self._pystray = None

    # ── setup ──
    def setup_icon(self) -> None:
        """Create system tray icon with menu."""
        pystray = self._pystray
        self.icon = pystray.Icon(
            "frood",
            create_status_icon("starting"),
            "Frood Desktop App",
            menu=self.create_menu(),
        )

    def create_menu(self):
        """Create tray menu."""
        pystray = self._pystray
        return pystray.Menu(
            pystray.MenuItem("Frood Gateway", None, enabled=False),
            pystray.MenuItem("Status: Checking...", None, enabled=False),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("Open Dashboard", self.open_dashboard),
            pystray.MenuItem("Open Gateway Models", self.open_gateway_models),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem(
                "Start Frood",
                self.start_frood_action,
                enabled=lambda item: not is_frood_running(),
            ),
            pystray.MenuItem(
                "Stop Frood",
                self.stop_frood_action,
                enabled=lambda item: is_frood_running(),
            ),
            pystray.MenuItem("Restart Frood", self.restart_frood_action),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem(
                f"Gateway Mode: {'ON' if get_current_mode() else 'OFF'}",
                self.toggle_gateway_mode,
            ),
            pystray.MenuItem(
                "Auto-start Frood",
                self.toggle_auto_start,
                checked=lambda item: self.state.get("auto_start", True),
            ),
            pystray.MenuItem(
                "Auto-switch on failure",
                self.toggle_auto_switch,
                checked=lambda item: self.state.get("auto_switch", True),
            ),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("Providers: —", None, enabled=False),
            pystray.MenuItem("Models: —", None, enabled=False),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("Quit", self.quit_app),
        )

    def update_menu(self, health: dict) -> None:
        """Update menu items with current status."""
        if not self.icon or not self._pystray:
            return
        pystray = self._pystray

        if health.get("healthy"):
            status = "healthy"
        elif health.get("gateway_up"):
            status = "degraded"
        else:
            status = "down"
        self.icon.icon = create_status_icon(status)
        self.icon.title = f"Frood: {'●' if health.get('healthy') else '○'} Gateway"

        pystray = self._pystray
        menu = self.icon.menu
        items = list(menu)

        if health.get("healthy"):
            status_text = "Status: Connected ✓"
        elif health.get("gateway_up"):
            status_text = "Status: Degraded ⚠"
        else:
            status_text = "Status: Disconnected ✗"
        items[1] = pystray.MenuItem(status_text, None, enabled=False)

        providers = ", ".join(health.get("providers", [])) or "—"
        for i, item in enumerate(items):
            if hasattr(item, "text") and str(item.text).startswith("Providers:"):
                items[i] = pystray.MenuItem(f"Providers: {providers}", None, enabled=False)
                break

        models = health.get("models_count", 0)
        for i, item in enumerate(items):
            if hasattr(item, "text") and str(item.text).startswith("Models:"):
                items[i] = pystray.MenuItem(f"Models: {models}", None, enabled=False)
                break

        for i, item in enumerate(items):
            if hasattr(item, "text") and str(item.text).startswith("Gateway Mode:"):
                items[i] = pystray.MenuItem(
                    f"Gateway Mode: {'ON' if get_current_mode() else 'OFF'}",
                    self.toggle_gateway_mode,
                )
                break

        for i, item in enumerate(items):
            if hasattr(item, "text") and item.text == "Auto-start Frood":
                items[i] = pystray.MenuItem(
                    "Auto-start Frood",
                    self.toggle_auto_start,
                    checked=lambda item: self.state.get("auto_start", True),
                )
                break

        for i, item in enumerate(items):
            if hasattr(item, "text") and item.text == "Auto-switch on failure":
                items[i] = pystray.MenuItem(
                    "Auto-switch on failure",
                    self.toggle_auto_switch,
                    checked=lambda item: self.state.get("auto_switch", True),
                )
                break

        self.icon.menu = pystray.Menu(*items)

    # ── monitoring ──
    def monitor_loop(self) -> None:
        """Background monitoring loop."""
        while self.running:
            try:
                health = check_gateway_health()
                self.last_health = health
                if self.icon:
                    self.update_menu(health)
                if self.state.get("auto_switch", True):
                    self.handle_auto_switch(health)
                if (
                    self.state.get("auto_start", True)
                    and not health.get("gateway_up")
                    and not is_frood_running()
                ):
                    logger.info("Auto-starting Frood")
                    start_frood()
                self.gateway_was_up = health.get("gateway_up", False)
            except Exception:
                logger.exception("Monitor error")
            time.sleep(CHECK_INTERVAL)

    def handle_auto_switch(self, health: dict) -> None:
        """Auto-switch between gateway and direct mode based on health."""
        gateway_up = health.get("gateway_up", False)
        current_mode = get_current_mode()
        if gateway_up and not current_mode:
            logger.info("Gateway detected, switching to gateway mode")
            set_gateway_mode(True)
        elif not gateway_up and current_mode:
            logger.info("Gateway down, switching to direct mode")
            set_gateway_mode(False)

    # ── menu actions ──
    def open_dashboard(self, icon, item) -> None:
        import webbrowser

        webbrowser.open("http://localhost:8000")

    def open_gateway_models(self, icon, item) -> None:
        import webbrowser

        webbrowser.open("http://localhost:8000/gw/v1/models")

    def start_frood_action(self, icon, item) -> None:
        if start_frood():
            self.show_notification("Frood started", "Gateway is starting up...")
        else:
            self.show_notification("Failed to start Frood", "Check logs for details")

    def stop_frood_action(self, icon, item) -> None:
        if stop_frood():
            self.show_notification("Frood stopped", "Gateway is down")
        else:
            self.show_notification("Failed to stop Frood", "Process may not exist")

    def restart_frood_action(self, icon, item) -> None:
        stop_frood()
        time.sleep(1)
        if start_frood():
            self.show_notification("Frood restarted", "Gateway is starting up...")
        else:
            self.show_notification("Failed to restart Frood", "Check logs for details")

    def toggle_gateway_mode(self, icon, item) -> None:
        current = get_current_mode()
        new_mode = not current
        result = set_gateway_mode(new_mode)
        if result["opencode"]:
            self.show_notification(
                f"Gateway mode {'enabled' if new_mode else 'disabled'}",
                f"OpenCode: {'✓' if result['opencode'] else '✗'}",
            )
        if self.icon:
            health = self.last_health or check_gateway_health()
            self.update_menu(health)

    def toggle_auto_start(self, icon, item) -> None:
        self.state["auto_start"] = not self.state.get("auto_start", True)
        save_state(self.state)

    def toggle_auto_switch(self, icon, item) -> None:
        self.state["auto_switch"] = not self.state.get("auto_switch", True)
        save_state(self.state)

    def show_notification(self, title: str, message: str) -> None:
        try:
            subprocess.run(["notify-send", title, message], capture_output=True)
        except Exception:
            pass

    def quit_app(self, icon, item) -> None:
        self.running = False
        if self.icon:
            self.icon.stop()

    def run(self) -> None:
        """Run the desktop app."""
        pystray, _Image, _ImageDraw = _import_gui()
        if pystray is None:
            sys.stderr.write("Frood Desktop App: pystray/PIL not installed; exiting\n")
            sys.exit(0)
        self._pystray = pystray

        def handle_thread_exception(args):
            self._icon_error = args.exc_value

        threading.excepthook = handle_thread_exception
        self.setup_icon()
        self.monitor_thread = threading.Thread(target=self.monitor_loop, daemon=True)
        self.monitor_thread.start()
        try:
            self.icon.run()
        except Exception as exc:
            self._icon_error = exc
        if self._icon_error is not None:
            err_msg = str(self._icon_error)
            if any(
                sig in err_msg.lower()
                for sig in ("systray_manager", "failed to dock", "cannot open display")
            ):
                sys.stderr.write("Frood Desktop App: cannot create system tray icon; exiting\n")
                sys.exit(0)
            sys.stderr.write(f"Frood Desktop App: tray icon error: {self._icon_error}\n")
            sys.exit(1)


# ─── Main ───────────────────────────────────────────────────────────────────


def main() -> None:
    """Main entry point."""
    setup_wayland_x11_env()

    if not has_graphical_display():
        sys.stderr.write("Frood Desktop App: no graphical display detected; exiting\n")
        sys.exit(0)

    # Single-instance lock (flock, race-free).
    LOCK_FILE.parent.mkdir(parents=True, exist_ok=True)
    lock_fd = os.open(str(LOCK_FILE), os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        pid = 0
        try:
            pid = int(os.read(lock_fd, 64).strip() or b"0")
        except (OSError, ValueError):
            pass
        os.close(lock_fd)
        sys.stderr.write(f"Frood Desktop App already running (pid {pid}); exiting\n")
        sys.exit(0)
    try:
        os.write(lock_fd, f"{os.getpid()}\n".encode())
    except OSError:
        pass
    try:
        app = FroodDesktopApp()
        app.run()
    finally:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_UN)
        finally:
            os.close(lock_fd)
            try:
                LOCK_FILE.unlink()
            except OSError:
                pass


if __name__ == "__main__":
    main()
