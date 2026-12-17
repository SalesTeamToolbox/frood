---
name: add-provider
description: Scaffold a complete LLM provider integration (routing, configuration, discovery and tests)
always: false
task_types: [coding]
---

# /add-provider

Identify the provider, its API shape, model IDs, authentication method and the intended client. Confirm
which of the following paths the change should support before editing anything. Reuse an existing adapter
when the provider already exists.

## Agent models and dashboard

1. Inspect `core/agent_manager.py`. `PROVIDER_MODELS` maps a provider and task category to a default model.
   Check `resolve_model` and `get_fallback_models` for unsupported categories and failure behavior.
2. For live discovery, follow the relevant adapter in `providers/` and the corresponding refresh function
   in `core/agent_manager.py`. `PROVIDER_TIERS` stores discovered free and paid IDs separately from defaults.
   Test missing credentials and failed refreshes with mocked responses.
3. Trace the intended request through `dashboard/server.py`. Listing a model alone cannot send it requests.
   For image input, check `core/model_capabilities.py` and the provider support in the proxy.
4. If the provider needs a new setting, update `Settings` and `Settings.from_env()` in `core/config.py`.
   Document the variable with an empty value in `.env.example`. Check `core/key_store.py` if the dashboard
   manages the key. Keep credentials out of code, output and fixtures.

## Claude Code gateway

For a new `/gw` provider, trace model discovery, credential checks, aliases and strict routing in
`dashboard/gateway.py`. Review `dashboard/gateway_translate.py` if upstream messages need translation.
Only change `frood-cc-launcher.py` when the picker or a launcher mode needs to change.

## Verification

Add tests for the changed path, including an unknown model, missing credentials and provider errors.
Start with `tests/test_provider_ui.py` for discovery, `tests/test_gateway_routing.py` for strict routing,
`tests/test_gateway_translate.py` for streaming or tools, and `tests/test_gateway_vision.py` for proxy images.
Run the relevant tests and update `docs/ATLAS.md` when route behavior changes. Report the supported clients,
configuration and test results without including credentials.
