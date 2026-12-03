"""
Model capability registry — tracks which models support vision, tool calling, etc.

Used by the LLM proxy to decide whether a request that carries images can be
handled by the requested model directly, or whether the images must first be
described by a vision-capable model (gateway vision auto-delegation).

The static capability table lists only models the gateway can reach directly for
vision delegation: providers with a configured API key and a direct HTTP path
(nvidia, openai, anthropic). opencode-go vision models (e.g. muse-spark-*) are
vision-capable per the orchestrator router, but the gateway never delegates to
them, so they are intentionally absent from ``_VISION_MODEL_PREFERENCES`` and
from ``find_vision_model``'s provider loop. ``has_vision()`` reports them
truthfully so their images are never misdelegated to a different provider.

``find_vision_model`` honours ``settings.vision_model`` (the ``VISION_MODEL``
override) first, then auto-detects from the configured API keys.
"""

from __future__ import annotations

from dataclasses import dataclass

from core.config import settings


@dataclass(frozen=True)
class ModelCapabilities:
    """Capabilities of a specific model."""

    model_id: str
    vision: bool = False
    tool_calling: bool = False
    streaming: bool = True
    max_tokens: int = 4096
    provider: str = ""


# Static registry of known model capabilities.
# Model ids here are checked against the gateway catalog (/gw/v1/models); ids
# that are no longer served (stale Claude 3.x, etc.) are dropped rather than
# kept as dead entries. ``nvidia/nemotron-3.5-super-vl-120b-a12b`` appears once
# (a previous duplicate was removed).
_KNOWN_CAPABILITIES: dict[str, ModelCapabilities] = {
    # NVIDIA models (build.nvidia.com)
    "nvidia/nemotron-3.5-super-vl-120b-a12b": ModelCapabilities(
        model_id="nvidia/nemotron-3.5-super-vl-120b-a12b",
        vision=True,
        tool_calling=True,
        provider="nvidia",
    ),
    "nvidia/nemotron-3.5-lightning-30b-a3b": ModelCapabilities(
        model_id="nvidia/nemotron-3.5-lightning-30b-a3b",
        vision=False,
        tool_calling=True,
        provider="nvidia",
    ),
    "nvidia/nemotron-3-ultra-550b-a55b": ModelCapabilities(
        model_id="nvidia/nemotron-3-ultra-550b-a55b",
        vision=False,
        tool_calling=True,
        provider="nvidia",
    ),
    "nvidia/nemotron-3.5-super-120b-a12b": ModelCapabilities(
        model_id="nvidia/nemotron-3.5-super-120b-a12b",
        vision=False,
        tool_calling=True,
        provider="nvidia",
    ),
    "nvidia/nemotron-3.5-lightning-15b-a2b": ModelCapabilities(
        model_id="nvidia/nemotron-3.5-lightning-15b-a2b",
        vision=False,
        tool_calling=True,
        provider="nvidia",
    ),
    "minimaxai/minimax-m3.1-flash": ModelCapabilities(
        model_id="minimaxai/minimax-m3.1-flash",
        vision=False,
        tool_calling=True,
        provider="nvidia",
    ),
    "meta/llama-3.2-90b-vision-instruct": ModelCapabilities(
        model_id="meta/llama-3.2-90b-vision-instruct",
        vision=True,
        tool_calling=True,
        provider="nvidia",
    ),
    "meta/llama-3.2-11b-vision-instruct": ModelCapabilities(
        model_id="meta/llama-3.2-11b-vision-instruct",
        vision=True,
        tool_calling=True,
        provider="nvidia",
    ),
    "microsoft/phi-3.5-vision-instruct": ModelCapabilities(
        model_id="microsoft/phi-3.5-vision-instruct",
        vision=True,
        tool_calling=True,
        provider="nvidia",
    ),
    # OpenAI models
    "gpt-4o": ModelCapabilities(
        model_id="gpt-4o",
        vision=True,
        tool_calling=True,
        provider="openai",
    ),
    "gpt-4o-mini": ModelCapabilities(
        model_id="gpt-4o-mini",
        vision=True,
        tool_calling=True,
        provider="openai",
    ),
    "gpt-4-turbo": ModelCapabilities(
        model_id="gpt-4-turbo",
        vision=True,
        tool_calling=True,
        provider="openai",
    ),
    "o1": ModelCapabilities(
        model_id="o1",
        vision=False,
        tool_calling=True,
        provider="openai",
    ),
    "o3": ModelCapabilities(
        model_id="o3",
        vision=False,
        tool_calling=True,
        provider="openai",
    ),
    # Anthropic models
    "claude-opus-4-6-20260205": ModelCapabilities(
        model_id="claude-opus-4-6-20260205",
        vision=True,
        tool_calling=True,
        provider="anthropic",
    ),
    "claude-sonnet-4-6-20260217": ModelCapabilities(
        model_id="claude-sonnet-4-6-20260217",
        vision=True,
        tool_calling=True,
        provider="anthropic",
    ),
    "claude-haiku-4-5-20251001": ModelCapabilities(
        model_id="claude-haiku-4-5-20251001",
        vision=True,
        tool_calling=True,
        provider="anthropic",
    ),
    # Zen models (OpenCode) — none have vision currently
    "qwen3.6-plus-free": ModelCapabilities(
        model_id="qwen3.6-plus-free",
        vision=False,
        tool_calling=True,
        provider="zen",
    ),
    "minimax-m2.5-free": ModelCapabilities(
        model_id="minimax-m2.5-free",
        vision=False,
        tool_calling=True,
        provider="zen",
    ),
    "nemotron-3-super-free": ModelCapabilities(
        model_id="nemotron-3-super-free",
        vision=False,
        tool_calling=True,
        provider="zen",
    ),
    "big-pickle": ModelCapabilities(
        model_id="big-pickle",
        vision=False,
        tool_calling=True,
        provider="zen",
    ),
    # Go models (OpenCode Go)
    "opencode-go/mimo-v2.6-flash": ModelCapabilities(
        model_id="opencode-go/mimo-v2.6-flash",
        vision=False,
        tool_calling=True,
        provider="opencode-go",
    ),
    "opencode-go/muse-spark-1.3-contributor": ModelCapabilities(
        model_id="opencode-go/muse-spark-1.3-contributor",
        vision=True,
        tool_calling=True,
        provider="opencode-go",
    ),
    "opencode-go/muse-spark-1.2-contributor": ModelCapabilities(
        model_id="opencode-go/muse-spark-1.2-contributor",
        vision=True,
        tool_calling=True,
        provider="opencode-go",
    ),
    "opencode-go/deepseek-v4.1-flash": ModelCapabilities(
        model_id="opencode-go/deepseek-v4.1-flash",
        vision=False,
        tool_calling=True,
        provider="opencode-go",
    ),
    "opencode-go/glm-5.3-flash": ModelCapabilities(
        model_id="opencode-go/glm-5.3-flash",
        vision=False,
        tool_calling=True,
        provider="opencode-go",
    ),
    "opencode-go/qwen3.8-flash": ModelCapabilities(
        model_id="opencode-go/qwen3.8-flash",
        vision=False,
        tool_calling=True,
        provider="opencode-go",
    ),
    "opencode-go/kimi-k2.7-code": ModelCapabilities(
        model_id="opencode-go/kimi-k2.7-code",
        vision=False,
        tool_calling=True,
        provider="opencode-go",
    ),
    "opencode-go/minimax-m3": ModelCapabilities(
        model_id="opencode-go/minimax-m3",
        vision=False,
        tool_calling=True,
        provider="opencode-go",
    ),
    "opencode-go/longcat-2.5": ModelCapabilities(
        model_id="opencode-go/longcat-2.5",
        vision=False,
        tool_calling=True,
        provider="opencode-go",
    ),
}

# Provider-specific vision model preferences used for auto-delegation.
# Only providers the gateway can call directly for vision (nvidia, openai,
# anthropic) appear here; opencode-go has no direct key path in the gateway.
_VISION_MODEL_PREFERENCES: dict[str, list[str]] = {
    "nvidia": [
        "nvidia/nemotron-3.5-super-vl-120b-a12b",
        "meta/llama-3.2-90b-vision-instruct",
        "meta/llama-3.2-11b-vision-instruct",
        "microsoft/phi-3.5-vision-instruct",
    ],
    "openai": [
        "gpt-4o-mini",
        "gpt-4o",
        "gpt-4-turbo",
    ],
    "anthropic": [
        "claude-haiku-4-5-20251001",
        "claude-sonnet-4-6-20260217",
        "claude-opus-4-6-20260205",
    ],
    "zen": [],  # Zen free models don't have vision currently
}


class ModelCapabilityRegistry:
    """Registry for model capabilities backed by the static capability table."""

    def __init__(self) -> None:
        self._capabilities: dict[str, ModelCapabilities] = dict(_KNOWN_CAPABILITIES)
        self._vision_preferences: dict[str, list[str]] = dict(_VISION_MODEL_PREFERENCES)

    def get_capabilities(self, model_id: str) -> ModelCapabilities | None:
        """Get capabilities for a model ID. Returns None if unknown.

        Accepts an explicit ``provider:model`` prefix form (e.g.
        ``zen:qwen3.6-plus-free``) by stripping the prefix before lookup.
        Returns None for any model id not in the static table — unknown models
        are never assumed to have (or lack) vision by this registry.
        """
        if model_id in self._capabilities:
            return self._capabilities[model_id]

        # Try stripping provider prefix (e.g. "zen:qwen3.6-plus-free" ->
        # "qwen3.6-plus-free").
        if ":" in model_id:
            _, model_name = model_id.split(":", 1)
            if model_name in self._capabilities:
                return self._capabilities[model_name]

        return None

    def has_vision(self, model_id: str) -> bool:
        """Check if a model supports vision. Unknown models report False."""
        caps = self.get_capabilities(model_id)
        return caps.vision if caps else False

    def has_tool_calling(self, model_id: str) -> bool:
        """Check if a model supports tool calling."""
        caps = self.get_capabilities(model_id)
        return caps.tool_calling if caps else False

    def get_vision_model_preference(self, provider: str) -> list[str]:
        """Get preferred vision models for a provider, in order of preference."""
        return list(self._vision_preferences.get(provider, []))

    def find_vision_model(
        self,
        preferred_provider: str = "",
        available_keys: set[str] | None = None,
        settings=None,
    ) -> str | None:
        """
        Find a suitable vision model based on available API keys.

        ``settings.vision_model`` (the ``VISION_MODEL`` override) is honoured
        first; otherwise the first provider with a configured key that offers a
        vision-capable model wins.

        Args:
            preferred_provider: Preferred provider (e.g. "nvidia", "openai",
                "anthropic").
            available_keys: Set of provider names that have API keys configured.
            settings: Settings object; falls back to the module-level settings.

        Returns:
            Model ID of a vision-capable model, or None if none available.
        """
        if settings is None:
            settings = _registry_settings

        # User override wins over auto-detect.
        override = getattr(settings, "vision_model", "") or ""
        if override:
            return override

        providers: list[str] = []
        if preferred_provider:
            providers.append(preferred_provider)
        for provider in ("nvidia", "openai", "anthropic"):
            if provider != preferred_provider and provider not in providers:
                providers.append(provider)

        for provider in providers:
            if available_keys is not None and provider not in available_keys:
                continue
            for model_id in self.get_vision_model_preference(provider):
                caps = self.get_capabilities(model_id)
                if caps and caps.vision:
                    return model_id

        return None


# Global registry instance
_registry = ModelCapabilityRegistry()

# Module-level settings fallback for find_vision_model (tests pass settings
# explicitly; the fallback keeps callers that omit it working).
_registry_settings = settings


def get_registry() -> ModelCapabilityRegistry:
    """Get the global model capability registry."""
    return _registry


def has_vision(model_id: str) -> bool:
    """Convenience function to check if a model has vision."""
    return _registry.has_vision(model_id)


def find_vision_model(
    preferred_provider: str = "",
    available_keys: set[str] | None = None,
    settings=None,
) -> str | None:
    """Convenience function to find a vision model."""
    return _registry.find_vision_model(preferred_provider, available_keys, settings)


def get_capabilities(model_id: str) -> ModelCapabilities | None:
    """Convenience function to get model capabilities."""
    return _registry.get_capabilities(model_id)


def provider_for_model(model_id: str) -> str | None:
    """Infer the provider for a model ID (single source used by all routes).

    Mirrors the inference the three gateway routes apply when choosing a
    vision provider, so provider allowlisting is consistent across routes.
    Returns None for ids the gateway cannot assign to a provider.
    """
    if not model_id:
        return None
    m = model_id
    # Explicit provider: prefix form.
    if ":" in m:
        prefix = m.split(":", 1)[0]
        if prefix in ("nvidia", "openai", "anthropic"):
            return prefix
        if prefix == "zen":
            return "opencode-go"
        return None
    if m.startswith("nvidia/") or "/" in m:
        return "nvidia"
    if m.startswith("gpt-") or m in ("o1", "o3"):
        return "openai"
    if m.startswith("claude-"):
        return "anthropic"
    if m in (
        "qwen3.6-plus-free",
        "minimax-m2.5-free",
        "nemotron-3-super-free",
        "big-pickle",
    ):
        return "opencode-go"
    return None
