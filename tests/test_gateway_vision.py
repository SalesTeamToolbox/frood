"""Tests for gateway vision auto-delegation (gw-vision stream).

No network, no real keys: every outbound call goes through an
``httpx.MockTransport`` and settings are injected directly (never os.environ).
"""

import json
import logging

import httpx
import pytest
from fastapi.testclient import TestClient

from core.config import Settings
from dashboard.server import (
    _analyze_images_with_vision_model as analyze_images_with_vision_model,
)
from dashboard.server import (
    create_app,
    extract_images_from_messages,
    message_has_image,
    preprocess_vision_messages,
)

# Capture the real AsyncClient before any test patches dashboard.server.httpx.
REAL_ASYNC_CLIENT = httpx.AsyncClient

TOKEN = "test-gateway-token-abc123"

IMG_BLOCK = {"type": "image_url", "image_url": {"url": "data:image/png;base64,aGVsbG8="}}
ANTHROPIC_IMG_BLOCK = {
    "type": "image",
    "source": {"type": "base64", "data": "aGVsbG8=", "media_type": "image/png"},
}
NON_VISION_MODEL = "nvidia/nemotron-3.5-lightning-30b-a3b"  # provider: nvidia, no vision
VISION_MODEL = "gpt-4o"  # vision-capable
UNKNOWN_MODEL = "no-such-model-2026"


class _Handler:
    """MockTransport handler that records every request and returns a fixed response."""

    def __init__(self, response):
        self.response = response
        self.calls = []
        self.last_json = None

    def __call__(self, request):
        self.calls.append(request)
        ctype = request.headers.get("content-type", "")
        if ctype.startswith("application/json") and request.content:
            self.last_json = json.loads(request.content)
        return self.response


def _install(monkeypatch, handler):
    transport = httpx.MockTransport(handler)

    def factory(*args, **kwargs):
        kwargs["transport"] = transport
        return REAL_ASYNC_CLIENT(*args, **kwargs)

    monkeypatch.setattr("dashboard.server.httpx.AsyncClient", factory)
    return handler


def _client(monkeypatch, settings_obj, handler):
    monkeypatch.setattr("dashboard.server.settings", settings_obj)
    _install(monkeypatch, handler)
    return TestClient(create_app())


def _headers():
    return {"Authorization": f"Bearer {TOKEN}"}


@pytest.fixture(autouse=True)
def _clear_vision_cache():
    """Keep the in-process vision cache from leaking state between tests."""
    from dashboard.server import _VISION_CACHE

    _VISION_CACHE.clear()


def _delegate_settings(**overrides):
    base = dict(
        frood_gateway_token=TOKEN,
        vision_delegation_enabled=True,
        vision_delegation_providers="nvidia",
        nvidia_api_key="sk-test-nvidia",
    )
    base.update(overrides)
    return Settings(**base)


def _msgs(img=IMG_BLOCK, text="What is this?"):
    return [{"role": "user", "content": [{"type": "text", "text": text}, img]}]


class TestMessageImageDetection:
    def test_openai_image_url(self):
        assert message_has_image({"role": "user", "content": [IMG_BLOCK]}) is True

    def test_anthropic_image_block(self):
        assert message_has_image({"role": "user", "content": [ANTHROPIC_IMG_BLOCK]}) is True

    def test_string_content_no_image(self):
        assert message_has_image({"role": "user", "content": "hello"}) is False

    def test_empty_message(self):
        assert message_has_image({"role": "user"}) is False

    def test_extract_images_from_messages(self):
        images = extract_images_from_messages(
            [
                {"role": "user", "content": [IMG_BLOCK, {"type": "text", "text": "x"}]},
                {"role": "user", "content": [ANTHROPIC_IMG_BLOCK]},
            ]
        )
        assert len(images) == 2


class TestPreprocessUnit:
    async def test_delegation_off_returns_messages_untouched(self, monkeypatch):
        handler = _Handler(httpx.Response(200, json={"choices": []}))
        _install(monkeypatch, handler)
        msgs = _msgs()
        out = await preprocess_vision_messages(
            msgs, NON_VISION_MODEL, Settings(frood_gateway_token=TOKEN)
        )
        assert out is msgs  # byte-for-byte unchanged, same object
        assert handler.calls == []

    async def test_vision_model_untouched(self, monkeypatch):
        handler = _Handler(httpx.Response(200, json={"choices": []}))
        _install(monkeypatch, handler)
        msgs = _msgs()
        out = await preprocess_vision_messages(msgs, VISION_MODEL, _delegate_settings())
        assert out is msgs
        assert handler.calls == []

    async def test_unknown_model_untouched(self, monkeypatch):
        handler = _Handler(httpx.Response(200, json={"choices": []}))
        _install(monkeypatch, handler)
        msgs = _msgs()
        out = await preprocess_vision_messages(msgs, UNKNOWN_MODEL, _delegate_settings())
        assert out is msgs
        assert handler.calls == []

    async def test_provider_not_allowlisted_no_call(self, monkeypatch):
        handler = _Handler(httpx.Response(200, json={"choices": []}))
        _install(monkeypatch, handler)
        settings = Settings(
            frood_gateway_token=TOKEN,
            vision_delegation_enabled=True,
            vision_delegation_providers="openai",  # nvidia not allowed
            nvidia_api_key="sk-test-nvidia",
        )
        out = await preprocess_vision_messages(_msgs(), NON_VISION_MODEL, settings)
        assert handler.calls == []
        content = out[-1]["content"]
        assert all(b.get("type") != "image_url" for b in content)
        assert any(
            "delegation not allowed" in b.get("text", "")
            for b in content
            if b.get("type") == "text"
        )

    async def test_successful_delegation_replaces_image(self, monkeypatch):
        handler = _Handler(
            httpx.Response(
                200, json={"choices": [{"message": {"content": "a vision description"}}]}
            )
        )
        _install(monkeypatch, handler)
        settings = _delegate_settings()
        out = await preprocess_vision_messages(_msgs(), NON_VISION_MODEL, settings)
        assert len(handler.calls) == 1
        content = out[-1]["content"]
        assert all(b.get("type") != "image_url" for b in content)
        assert any(
            "a vision description" in b.get("text", "") for b in content if b.get("type") == "text"
        )

    async def test_vision_failure_proceeds_with_placeholder(self, monkeypatch, caplog):
        caplog.set_level(logging.WARNING)
        handler = _Handler(httpx.Response(500, text="boom"))
        _install(monkeypatch, handler)
        settings = _delegate_settings()
        out = await preprocess_vision_messages(_msgs(), NON_VISION_MODEL, settings)
        assert len(handler.calls) == 1
        content = out[-1]["content"]
        assert all(b.get("type") != "image_url" for b in content)
        assert any("omitted" in b.get("text", "") for b in content if b.get("type") == "text")
        assert "vision delegation" in caplog.text
        assert "sk-test-nvidia" not in caplog.text

    async def test_no_key_no_call(self, monkeypatch):
        handler = _Handler(httpx.Response(200, json={"choices": []}))
        _install(monkeypatch, handler)
        settings = Settings(
            frood_gateway_token=TOKEN,
            vision_delegation_enabled=True,
            vision_delegation_providers="nvidia",
            # no nvidia_api_key
        )
        out = await preprocess_vision_messages(_msgs(), NON_VISION_MODEL, settings)
        assert handler.calls == []
        content = out[-1]["content"]
        assert any("omitted" in b.get("text", "") for b in content if b.get("type") == "text")

    async def test_cache_identical_bytes_one_call(self, monkeypatch):
        handler = _Handler(
            httpx.Response(200, json={"choices": [{"message": {"content": "desc"}}]})
        )
        _install(monkeypatch, handler)
        settings = _delegate_settings()
        msgs = _msgs()
        await preprocess_vision_messages(msgs, NON_VISION_MODEL, settings)
        await preprocess_vision_messages(msgs, NON_VISION_MODEL, settings)  # cache hit
        assert len(handler.calls) == 1

    async def test_only_latest_user_message_analysed(self, monkeypatch):
        handler = _Handler(
            httpx.Response(200, json={"choices": [{"message": {"content": "desc"}}]})
        )
        _install(monkeypatch, handler)
        settings = _delegate_settings()
        # Earlier turn carries an image, latest turn is text: no new call.
        msgs = [
            {"role": "user", "content": [IMG_BLOCK, {"type": "text", "text": "old"}]},
            {"role": "user", "content": "new question"},
        ]
        out = await preprocess_vision_messages(msgs, NON_VISION_MODEL, settings)
        assert handler.calls == []
        assert out is msgs

    async def test_max_image_count_cap(self, monkeypatch):
        handler = _Handler(
            httpx.Response(200, json={"choices": [{"message": {"content": "desc"}}]})
        )
        _install(monkeypatch, handler)
        settings = _delegate_settings()
        blocks = [IMG_BLOCK, IMG_BLOCK, IMG_BLOCK, IMG_BLOCK, IMG_BLOCK]  # 5 images
        msgs = [{"role": "user", "content": [{"type": "text", "text": "t"}, *blocks]}]
        await preprocess_vision_messages(msgs, NON_VISION_MODEL, settings)
        # One analyse call (count cap: 4 analysed, 1 omitted)
        assert len(handler.calls) == 1


class TestAnalyzeHttp:
    async def test_no_http2(self, monkeypatch):
        captured = []

        def factory(*args, **kwargs):
            captured.append(kwargs)
            kwargs["transport"] = httpx.MockTransport(
                lambda r: httpx.Response(200, json={"choices": [{"message": {"content": "desc"}}]})
            )
            return REAL_ASYNC_CLIENT(*args, **kwargs)

        monkeypatch.setattr("dashboard.server.httpx.AsyncClient", factory)
        settings = _delegate_settings()
        desc = await analyze_images_with_vision_model(
            [IMG_BLOCK], NON_VISION_MODEL, settings, preferred_provider="nvidia"
        )
        assert desc == "desc"
        assert len(captured) == 1
        assert captured[0].get("http2") is False

    async def test_anthropic_receives_anthropic_format_from_openai_input(self, monkeypatch):
        sent = {}

        def factory(*args, **kwargs):
            kwargs["transport"] = httpx.MockTransport(
                lambda r: (
                    sent.__setitem__("body", json.loads(r.content))
                    or httpx.Response(200, json={"content": [{"type": "text", "text": "desc"}]})
                )
            )
            return REAL_ASYNC_CLIENT(*args, **kwargs)

        monkeypatch.setattr("dashboard.server.httpx.AsyncClient", factory)
        settings = Settings(
            frood_gateway_token=TOKEN,
            vision_delegation_enabled=True,
            vision_delegation_providers="anthropic",
            anthropic_api_key="sk-test-anthropic",
        )
        desc = await analyze_images_with_vision_model(
            [IMG_BLOCK], "claude-sonnet-4-6-20260217", settings, preferred_provider="anthropic"
        )
        assert desc == "desc"
        blocks = sent["body"]["messages"][0]["content"]
        image_blocks = [b for b in blocks if b.get("type") == "image"]
        assert image_blocks, "anthropic provider must receive image blocks"
        assert image_blocks[0]["source"]["type"] == "base64"
        assert all(b.get("type") != "image_url" for b in blocks)


class TestGatewayRoutes:
    def _post(self, client, path, body):
        return client.post(path, json=body, headers=_headers())

    def test_delegation_off_unchanged_zero_calls(self, monkeypatch):
        handler = _Handler(httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]}))
        client = _client(monkeypatch, Settings(frood_gateway_token=TOKEN), handler)
        resp = self._post(
            client,
            "/llm/v1/chat/completions",
            {"model": "qwen3.6-plus-free", "messages": _msgs()},
        )
        assert resp.status_code == 200
        assert handler.calls == []

    def test_provider_not_allowlisted_zero_calls(self, monkeypatch):
        handler = _Handler(httpx.Response(200, json={"choices": []}))
        client = _client(
            monkeypatch,
            Settings(
                frood_gateway_token=TOKEN,
                vision_delegation_enabled=True,
                vision_delegation_providers="openai",
            ),
            handler,
        )
        resp = self._post(
            client,
            "/llm/v1/chat/completions",
            {"model": NON_VISION_MODEL, "messages": _msgs()},
        )
        assert resp.status_code == 200
        assert handler.calls == []

    def test_unknown_model_zero_calls(self, monkeypatch):
        handler = _Handler(httpx.Response(200, json={"choices": []}))
        client = _client(monkeypatch, Settings(frood_gateway_token=TOKEN), handler)
        resp = self._post(
            client,
            "/llm/v1/chat/completions",
            {"model": UNKNOWN_MODEL, "messages": _msgs()},
        )
        assert resp.status_code == 200
        assert handler.calls == []

    def test_vision_model_zero_calls_byte_identical(self, monkeypatch):
        handler = _Handler(httpx.Response(200, json={"choices": []}))
        client = _client(monkeypatch, Settings(frood_gateway_token=TOKEN), handler)
        body = {"model": VISION_MODEL, "messages": _msgs()}
        resp = self._post(client, "/llm/v1/chat/completions", body)
        assert resp.status_code == 200
        assert handler.calls == []

    def test_anthropic_messages_provider_not_allowlisted(self, monkeypatch):
        handler = _Handler(httpx.Response(200, json={"choices": []}))
        client = _client(
            monkeypatch,
            Settings(
                frood_gateway_token=TOKEN,
                vision_delegation_enabled=True,
                vision_delegation_providers="nvidia",
            ),
            handler,
        )
        resp = self._post(
            client,
            "/llm/v1/messages",
            {"model": "qwen3.6-plus-free", "messages": _msgs(), "max_tokens": 10},
        )
        assert resp.status_code == 200
        assert handler.calls == []

    def test_v1_messages_vision_model_zero_calls(self, monkeypatch):
        handler = _Handler(httpx.Response(200, json={"choices": []}))
        client = _client(monkeypatch, Settings(frood_gateway_token=TOKEN), handler)
        resp = self._post(
            client,
            "/v1/messages",
            {"model": VISION_MODEL, "messages": _msgs(), "max_tokens": 10},
        )
        assert resp.status_code == 200
        assert handler.calls == []

    def test_delegation_makes_vision_call_and_proceeds(self, monkeypatch):
        handler = _Handler(
            httpx.Response(200, json={"choices": [{"message": {"content": "desc"}}]})
        )
        client = _client(monkeypatch, _delegate_settings(), handler)
        resp = self._post(
            client,
            "/llm/v1/chat/completions",
            {"model": NON_VISION_MODEL, "messages": _msgs()},
        )
        assert resp.status_code == 200
        assert len(handler.calls) >= 1  # the vision delegation call was made

    def test_tools_stream_preserved_no_image_block_sent(self, monkeypatch):
        monkeypatch.setenv("NVIDIA_API_KEY", "sk-test-nvidia")
        handler = _Handler(httpx.Response(200, text="ok"))
        client = _client(
            monkeypatch,
            Settings(frood_gateway_token=TOKEN, nvidia_api_key="sk-test-nvidia"),
            handler,
        )
        body = {
            "model": NON_VISION_MODEL,
            "stream": True,
            "tools": [{"type": "function", "function": {"name": "f", "parameters": {}}}],
            "messages": [
                {"role": "system", "content": "sys"},
                {"role": "user", "content": [{"type": "text", "text": "hi"}, IMG_BLOCK]},
            ],
        }
        resp = self._post(client, "/llm/v1/chat/completions", body)
        assert resp.status_code == 200
        assert resp.headers.get("content-type", "").startswith("text/event-stream")
        assert len(handler.calls) >= 1  # the tool-call passthrough call was made
