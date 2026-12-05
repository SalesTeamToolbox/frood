"""tests/test_nvidia_defaults.py — gw-stale-defaults retired-id checks.

Verifies the Nvidia retired-model default was replaced and that the retired
Windows launcher scripts no longer point at the old /llm/v1 proxy or set any
ANTHROPIC_* variable. Reads the Windows scripts as text from the repo root.
"""

from pathlib import Path

from core.agent_manager import PROVIDER_MODELS
from providers.nvidia_api import _DEFAULT_FREE_MODELS

ROOT = Path(__file__).resolve().parents[1]
RETIRED_ID = "qwen3-coder-480b-a35b-instruct"
NEW_ID = "minimaxai/minimax-m3.1-flash"

# The eight Windows scripts covered by Changes 2–5.
WIN_SCRIPTS = [
    "agent42-env.bat",
    "agent42-proxy.ps1",
    "run-agent42-proxy.bat",
    "zen-claude.bat",
    "zen-claude.ps1",
    "frood-cc-launcher.ps1",
    "install-agent42-service.bat",
    "install-agent42-service.ps1",
]


def _script_text(name: str) -> str:
    return (ROOT / name).read_text()


# ---------------------------------------------------------------------------
# Nvidia default id
# ---------------------------------------------------------------------------


def test_nvidia_coding_default_is_minimax_m3_1_flash():
    """PROVIDER_MODELS["nvidia"]["coding"] must name the replacement model."""
    assert PROVIDER_MODELS["nvidia"]["coding"] == NEW_ID


def test_nvidia_provider_has_no_retired_id():
    """No nvidia provider model value may reference the retired id."""
    for value in PROVIDER_MODELS["nvidia"].values():
        assert RETIRED_ID not in value, f"retired id still present: {value!r}"


def test_nvidia_default_free_models_contain_replacement():
    """_DEFAULT_FREE_MODELS must contain minimaxai/minimax-m3.1-flash."""
    assert NEW_ID in _DEFAULT_FREE_MODELS


def test_nvidia_default_free_models_exclude_retired_id():
    """_DEFAULT_FREE_MODELS must not contain the retired id."""
    assert RETIRED_ID not in _DEFAULT_FREE_MODELS


def test_nvidia_default_free_models_have_no_duplicates():
    """_DEFAULT_FREE_MODELS must not list any id twice."""
    assert len(_DEFAULT_FREE_MODELS) == len(set(_DEFAULT_FREE_MODELS)), (
        f"duplicate model ids in _DEFAULT_FREE_MODELS: {_DEFAULT_FREE_MODELS}"
    )


# ---------------------------------------------------------------------------
# Windows script text checks (Changes 2–5)
# ---------------------------------------------------------------------------


def test_windows_scripts_avoid_llm_v1_proxy():
    """None of the eight Windows scripts references the retired /llm/v1 proxy."""
    for name in WIN_SCRIPTS:
        assert "/llm/v1" not in _script_text(name), f"{name} still references /llm/v1"


def test_windows_scripts_avoid_setx_anthropic():
    """None of the eight Windows scripts setx's an ANTHROPIC_* variable."""
    for name in WIN_SCRIPTS:
        assert "setx ANTHROPIC" not in _script_text(name), f"{name} still setx's ANTHROPIC"


def test_windows_scripts_avoid_anthropic_api_key():
    """None of the eight Windows scripts names ANTHROPIC_API_KEY."""
    for name in WIN_SCRIPTS:
        assert "ANTHROPIC_API_KEY" not in _script_text(name), (
            f"{name} still names ANTHROPIC_API_KEY"
        )


def test_windows_scripts_avoid_anthropic_auth_token():
    """None of the eight Windows scripts names ANTHROPIC_AUTH_TOKEN."""
    for name in WIN_SCRIPTS:
        assert "ANTHROPIC_AUTH_TOKEN" not in _script_text(name), (
            f"{name} still names ANTHROPIC_AUTH_TOKEN"
        )


def test_launcher_and_zen_scripts_forward_to_python_launcher():
    """frood-cc-launcher.ps1, zen-claude.bat and zen-claude.ps1 forward to the launcher."""
    for name in ("frood-cc-launcher.ps1", "zen-claude.bat", "zen-claude.ps1"):
        assert "frood-cc-launcher.py" in _script_text(name), f"{name} does not forward to launcher"
