"""Tests for core/model_capabilities.py (gw-vision stream).

These tests never touch the network or real API keys: the registry is static
and every function is exercised with an explicit, fake Settings object.
"""

import ast
from pathlib import Path

from core.config import Settings
from core.model_capabilities import (
    find_vision_model,
    get_capabilities,
    get_registry,
    has_vision,
    provider_for_model,
)

ROOT = Path(__file__).resolve().parents[1]


def _known_keys() -> list[str]:
    """Collect the string keys of the _KNOWN_CAPABILITIES dict literal."""
    tree = ast.parse((ROOT / "core" / "model_capabilities.py").read_text())
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign) and isinstance(node.value, ast.Dict):
            targets = [t for t in node.targets if isinstance(t, ast.Name)]
        elif isinstance(node, ast.AnnAssign) and isinstance(node.value, ast.Dict):
            targets = [node.target] if isinstance(node.target, ast.Name) else []
        else:
            continue
        if any(t.id == "_KNOWN_CAPABILITIES" for t in targets):
            keys: list[str] = []
            for key in node.value.keys:
                if isinstance(key, ast.Constant) and isinstance(key.value, str):
                    keys.append(key.value)
            return keys
    raise AssertionError("_KNOWN_CAPABILITIES not found in core/model_capabilities.py")


class TestKnownCapabilities:
    def test_no_duplicate_keys(self):
        keys = _known_keys()
        dupes = sorted({k for k in keys if keys.count(k) > 1})
        assert not dupes, f"duplicate keys in _KNOWN_CAPABILITIES: {dupes}"

    def test_nemotron_vl_registered_once(self):
        keys = _known_keys()
        assert keys.count("nvidia/nemotron-3.5-super-vl-120b-a12b") == 1

    def test_stale_claude_3_ids_dropped(self):
        keys = _known_keys()
        for stale in (
            "claude-3-5-sonnet-20241022",
            "claude-3-5-haiku-20241022",
            "claude-3-opus-20240229",
        ):
            assert stale not in keys, f"stale id {stale} should be removed"


class TestHasVision:
    def test_vision_models(self):
        assert has_vision("nvidia/nemotron-3.5-super-vl-120b-a12b") is True
        assert has_vision("gpt-4o") is True
        assert has_vision("claude-sonnet-4-6-20260217") is True
        assert has_vision("meta/llama-3.2-90b-vision-instruct") is True

    def test_non_vision_models(self):
        assert has_vision("qwen3.6-plus-free") is False
        assert has_vision("deepseek-v4.1-flash") is False
        assert has_vision("minimaxai/minimax-m3.1-flash") is False

    def test_unknown_models(self):
        assert has_vision("no-such-model-2026") is False
        assert has_vision("") is False
        assert has_vision("o1") is False
        assert has_vision("o3") is False


class TestFindVisionModel:
    def test_preferred_provider(self):
        settings = Settings(nvidia_api_key="sk-test-nvidia")
        assert (
            find_vision_model("nvidia", {"nvidia"}, settings=settings)
            == "nvidia/nemotron-3.5-super-vl-120b-a12b"
        )

    def test_available_keys_filtering(self):
        settings = Settings(nvidia_api_key="sk-n", openai_api_key="sk-o")
        assert (
            find_vision_model("", {"nvidia"}, settings=settings)
            == "nvidia/nemotron-3.5-super-vl-120b-a12b"
        )
        assert find_vision_model("", {"openai"}, settings=settings) == "gpt-4o-mini"
        assert find_vision_model("", set(), settings=settings) is None

    def test_settings_override_honoured_first(self):
        settings = Settings(vision_model="gpt-4o", nvidia_api_key="sk-test-nvidia")
        # The explicit override wins even though a keyed nvidia vision model exists.
        assert find_vision_model("nvidia", {"nvidia"}, settings=settings) == "gpt-4o"

    def test_no_vision_preference_for_provider(self):
        settings = Settings(zen_api_key="sk-test-zen")
        assert find_vision_model("zen", {"zen"}, settings=settings) is None


class TestProviderForModel:
    def test_mapping(self):
        assert provider_for_model("nvidia/nemotron-3.5-super-vl-120b-a12b") == "nvidia"
        assert provider_for_model("meta/llama-3.2-90b-vision-instruct") == "nvidia"
        assert provider_for_model("claude-sonnet-4-6-20260217") == "anthropic"
        assert provider_for_model("gpt-4o") == "openai"
        assert provider_for_model("o1") == "openai"
        assert provider_for_model("zen:qwen3.6-plus-free") == "opencode-go"
        assert provider_for_model("qwen3.6-plus-free") == "opencode-go"
        assert provider_for_model("opencode-go/muse-spark-1.3-contributor") == "opencode-go"
        assert provider_for_model("opencode-go:x") == "opencode-go"

    def test_unknown_returns_none(self):
        assert provider_for_model("no-such-model") is None
        assert provider_for_model("") is None
        assert provider_for_model("deepseek-v4.1-flash") is None


class TestGetCapabilities:
    def test_provider_prefix_form(self):
        caps = get_capabilities("zen:qwen3.6-plus-free")
        assert caps is not None
        assert caps.model_id == "qwen3.6-plus-free"
        assert caps.vision is False

    def test_unknown(self):
        assert get_capabilities("no-such-model") is None


class TestRegistry:
    def test_get_registry_singleton(self):
        assert get_registry() is get_registry()

    def test_has_vision_consistent_with_find_vision_model_scope(self):
        # opencode-go vision models report vision (so their images are not
        # misdelegated) but are never delegation targets of the gateway.
        assert has_vision("opencode-go/muse-spark-1.3-contributor") is True
        settings = Settings()
        assert (
            find_vision_model("", set(), settings=settings)
            != "opencode-go/muse-spark-1.3-contributor"
        )
