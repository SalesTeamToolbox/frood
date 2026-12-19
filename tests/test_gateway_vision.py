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
from core.model_capabilities import find_vision_model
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


def _bodies(handler):
    """Parse the JSON body of every MockTransport call, in order."""
    bodies = []
    for r in handler.calls:
        ctype = r.headers.get("content-type", "")
        if ctype.startswith("application/json") and r.content:
            try:
                bodies.append(json.loads(r.content))
            except Exception:
                bodies.append(None)
        else:
            bodies.append(None)
    return bodies


def _body_has_image_block(body) -> bool:
    """True if an OpenAI/Anthropic request body forwards an image block.

    Also looks inside a ``tool_result`` block's ``content`` list so a test
    cannot pass for the wrong reason.
    """
    if not isinstance(body, dict):
        return False
    for msg in body.get("messages") or []:
        content = msg.get("content")
        if isinstance(content, list):
            for block in content:
                if not isinstance(block, dict):
                    continue
                if block.get("type") in ("image_url", "image"):
                    return True
                if block.get("type") == "tool_result" and isinstance(block.get("content"), list):
                    for inner in block["content"]:
                        if isinstance(inner, dict) and inner.get("type") in (
                            "image_url",
                            "image",
                        ):
                            return True
    return False


def _vision_model_id(settings) -> str:
    """The vision model the gateway would delegate to for the nvidia provider."""
    return find_vision_model("nvidia", {"nvidia"}, settings=settings)


def _headers():
    return {"Authorization": f"Bearer {TOKEN}"}


@pytest.fixture(autouse=True)
def _clear_vision_cache():
    """Keep the in-process vision caches from leaking state between tests."""
    from dashboard.server import _VISION_CACHE, _VISION_FAIL_CACHE

    _VISION_CACHE.clear()
    _VISION_FAIL_CACHE.clear()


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

    async def test_unknown_model_not_vision_capable(self, monkeypatch):
        # Unknown models are treated as NOT vision-capable: they follow the
        # allowlist path. This one's provider is None, so no image leaves the
        # gateway and no vision call is made.
        handler = _Handler(httpx.Response(200, json={"choices": []}))
        _install(monkeypatch, handler)
        msgs = _msgs()
        out = await preprocess_vision_messages(msgs, UNKNOWN_MODEL, _delegate_settings())
        assert handler.calls == []
        assert out is not msgs  # the image was placeholdered
        content = out[-1]["content"]
        assert all(b.get("type") != "image_url" for b in content)
        assert any(
            "delegation not allowed" in b.get("text", "")
            for b in content
            if b.get("type") == "text"
        )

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
        # Earlier turn carries an image, latest turn is text: the earlier image
        # is replaced by a placeholder and no vision call is made.
        handler = _Handler(
            httpx.Response(200, json={"choices": [{"message": {"content": "desc"}}]})
        )
        _install(monkeypatch, handler)
        settings = _delegate_settings()
        msgs = [
            {"role": "user", "content": [IMG_BLOCK, {"type": "text", "text": "old"}]},
            {"role": "user", "content": "new question"},
        ]
        out = await preprocess_vision_messages(msgs, NON_VISION_MODEL, settings)
        assert handler.calls == []  # no vision call when latest turn has no image
        assert out is not msgs  # earlier turn was placeholdered
        earlier = out[0]
        assert all(b.get("type") != "image_url" for b in earlier["content"])
        assert any(
            "from an earlier turn omitted" in b.get("text", "")
            for b in earlier["content"]
            if b.get("type") == "text"
        )
        latest = out[1]
        assert latest == {"role": "user", "content": "new question"}  # untouched

    async def test_earlier_turn_placeholder_not_double_wrapped(self, monkeypatch):
        # The placeholder must appear exactly once: "[image 1: from an earlier turn omitted]",
        # never "[image 1: [image 1: from an earlier turn omitted]]".
        handler = _Handler(
            httpx.Response(200, json={"choices": [{"message": {"content": "desc"}}]})
        )
        _install(monkeypatch, handler)
        settings = _delegate_settings()
        msgs = [
            {"role": "user", "content": [IMG_BLOCK, {"type": "text", "text": "old"}]},
            {"role": "user", "content": [IMG_BLOCK, {"type": "text", "text": "new"}]},
        ]
        out = await preprocess_vision_messages(msgs, NON_VISION_MODEL, settings)
        earlier = out[0]
        texts = [b.get("text", "") for b in earlier["content"] if b.get("type") == "text"]
        assert any("from an earlier turn omitted" in t for t in texts), texts
        assert not any("[image 1: [image" in t for t in texts), (
            f"placeholder is double-wrapped: {texts}"
        )
        omitted_count = sum(1 for t in texts if "from an earlier turn omitted" in t)
        assert omitted_count == 1, f"duplicate placeholder: {texts}"

    async def test_guard_returns_unchanged_on_malformed_input(self, monkeypatch):
        # Malformed envelopes must return the same as flag OFF (no 500).
        handler = _Handler(httpx.Response(200, json={"choices": []}))
        _install(monkeypatch, handler)
        settings = _delegate_settings()

        # messages: None
        out = await preprocess_vision_messages(None, NON_VISION_MODEL, settings)
        assert out is None

        # model: not a str (list)
        out = await preprocess_vision_messages(_msgs(), ["not", "a", "string"], settings)
        assert out == _msgs()

        # non-dict element before an image-bearing user message
        msgs = ["not a dict", {"role": "user", "content": [IMG_BLOCK]}]
        out = await preprocess_vision_messages(msgs, NON_VISION_MODEL, settings)
        assert out == msgs
        assert handler.calls == []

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

    async def test_malformed_image_block_degrades_to_placeholder(self, monkeypatch):
        # A malformed block (image_url as a string) must degrade to a placeholder,
        # never raise a 500, and must not trigger a vision call.
        handler = _Handler(
            httpx.Response(200, json={"choices": [{"message": {"content": "desc"}}]})
        )
        _install(monkeypatch, handler)
        settings = _delegate_settings()
        msgs = [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "x"},
                    {"type": "image_url", "image_url": "data:not-an-object"},
                ],
            }
        ]
        out = await preprocess_vision_messages(msgs, NON_VISION_MODEL, settings)
        assert handler.calls == []  # not analysable: no vision call
        content = out[-1]["content"]
        assert all(b.get("type") != "image_url" for b in content)
        assert any("omitted" in b.get("text", "") for b in content if b.get("type") == "text")

    async def test_earlier_turn_images_omitted_not_reanalysed(self, monkeypatch):
        # Images in earlier turns are replaced by a placeholder and never
        # re-analysed (no re-billing); only the latest user message is described.
        handler = _Handler(
            httpx.Response(200, json={"choices": [{"message": {"content": "desc"}}]})
        )
        _install(monkeypatch, handler)
        settings = _delegate_settings()
        msgs = [
            {"role": "user", "content": [{"type": "text", "text": "old"}, IMG_BLOCK]},
            {"role": "user", "content": [{"type": "text", "text": "new"}, IMG_BLOCK]},
        ]
        out = await preprocess_vision_messages(msgs, NON_VISION_MODEL, settings)
        assert len(handler.calls) == 1  # only the latest turn is analysed
        latest = out[-1]
        assert all(b.get("type") != "image_url" for b in latest["content"])
        assert any(
            "desc" in b.get("text", "") for b in latest["content"] if b.get("type") == "text"
        )
        earlier = out[0]
        assert all(b.get("type") != "image_url" for b in earlier["content"])
        assert any(
            "from an earlier turn omitted" in b.get("text", "")
            for b in earlier["content"]
            if b.get("type") == "text"
        )

    async def test_description_only_in_analysed_slots(self, monkeypatch):
        # The vision description is written only into slots that were actually
        # analysed; a remote-URL image gets its own omission placeholder.
        handler = _Handler(
            httpx.Response(200, json={"choices": [{"message": {"content": "desc"}}]})
        )
        _install(monkeypatch, handler)
        settings = _delegate_settings()
        remote = {"type": "image_url", "image_url": {"url": "https://example.com/img.png"}}
        msgs = [{"role": "user", "content": [{"type": "text", "text": "t"}, remote, IMG_BLOCK]}]
        out = await preprocess_vision_messages(msgs, NON_VISION_MODEL, settings)
        assert len(handler.calls) == 1  # only the inline image was sent to vision
        content = out[-1]["content"]
        assert all(b.get("type") != "image_url" for b in content)
        texts = [b.get("text", "") for b in content if b.get("type") == "text"]
        assert any("omitted" in t for t in texts), f"remote slot missing placeholder: {texts}"
        assert any("desc" in t for t in texts), f"analysed slot missing description: {texts}"

    # ── Item 2: images nested in tool results / tool-role messages ──
    async def test_tool_result_list_image_latest_analysed(self, monkeypatch):
        # Anthropic tool_result (inside a user message) with a list content
        # carrying an image: detected, described once, image replaced in place,
        # tool_use_id/is_error preserved.
        handler = _Handler(
            httpx.Response(200, json={"choices": [{"message": {"content": "desc"}}]})
        )
        _install(monkeypatch, handler)
        settings = _delegate_settings()
        msgs = [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "look"},
                    {
                        "type": "tool_result",
                        "tool_use_id": "toolu_123",
                        "is_error": False,
                        "content": [ANTHROPIC_IMG_BLOCK],
                    },
                ],
            }
        ]
        out = await preprocess_vision_messages(msgs, NON_VISION_MODEL, settings)
        assert len(handler.calls) == 1
        block = out[-1]["content"][1]
        assert block["type"] == "tool_result"
        assert block["tool_use_id"] == "toolu_123"
        assert block["is_error"] is False
        inner = block["content"]
        assert all(b.get("type") not in ("image_url", "image") for b in inner)
        assert any("desc" in b.get("text", "") for b in inner if b.get("type") == "text")

    async def test_tool_result_string_content_untouched(self, monkeypatch):
        # A tool_result whose content is a string holds no image: unchanged.
        handler = _Handler(httpx.Response(200, json={"choices": []}))
        _install(monkeypatch, handler)
        settings = _delegate_settings()
        msgs = [
            {
                "role": "user",
                "content": [
                    {"type": "tool_result", "tool_use_id": "toolu_1", "content": "just text"}
                ],
            }
        ]
        out = await preprocess_vision_messages(msgs, NON_VISION_MODEL, settings)
        assert handler.calls == []
        assert out == msgs

    async def test_earlier_turn_tool_result_image_placeholdered(self, monkeypatch):
        # An earlier-turn tool_result image is placeholdered, never re-analysed.
        handler = _Handler(
            httpx.Response(200, json={"choices": [{"message": {"content": "desc"}}]})
        )
        _install(monkeypatch, handler)
        settings = _delegate_settings()
        msgs = [
            {
                "role": "user",
                "content": [
                    {
                        "type": "tool_result",
                        "tool_use_id": "toolu_old",
                        "content": [ANTHROPIC_IMG_BLOCK],
                    }
                ],
            },
            {"role": "user", "content": "new question"},
        ]
        out = await preprocess_vision_messages(msgs, NON_VISION_MODEL, settings)
        assert handler.calls == []
        block = out[0]["content"][0]
        assert block["type"] == "tool_result"
        assert block["tool_use_id"] == "toolu_old"
        assert all(b.get("type") not in ("image_url", "image") for b in block["content"])
        assert any(
            "from an earlier turn omitted" in b.get("text", "")
            for b in block["content"]
            if b.get("type") == "text"
        )

    async def test_openai_tool_message_image_current_turn(self, monkeypatch):
        # An OpenAI role:"tool" message after the latest user turn is part of the
        # current turn: its image is described once and tool_call_id preserved.
        handler = _Handler(
            httpx.Response(200, json={"choices": [{"message": {"content": "desc"}}]})
        )
        _install(monkeypatch, handler)
        settings = _delegate_settings()
        msgs = [
            {"role": "user", "content": "read the image please"},
            {
                "role": "tool",
                "tool_call_id": "call_abc",
                "content": [{"type": "text", "text": "result"}, IMG_BLOCK],
            },
        ]
        out = await preprocess_vision_messages(msgs, NON_VISION_MODEL, settings)
        assert len(handler.calls) == 1
        tool_msg = out[1]
        assert tool_msg["role"] == "tool"
        assert tool_msg["tool_call_id"] == "call_abc"
        assert all(b.get("type") != "image_url" for b in tool_msg["content"])
        assert any(
            "desc" in b.get("text", "") for b in tool_msg["content"] if b.get("type") == "text"
        )

    async def test_current_turn_labels_numbered_across_messages(self, monkeypatch):
        # One image in the latest user message, another in a later role:"tool"
        # message: both are described by a single vision call, both slots are
        # replaced, and the labels run 1..N across the whole current turn (not
        # restarting at 1 per message).
        handler = _Handler(
            httpx.Response(200, json={"choices": [{"message": {"content": "desc"}}]})
        )
        _install(monkeypatch, handler)
        settings = _delegate_settings()
        msgs = [
            {
                "role": "user",
                "content": [{"type": "text", "text": "look at this"}, IMG_BLOCK],
            },
            {
                "role": "tool",
                "tool_call_id": "call_xyz",
                "content": [{"type": "text", "text": "tool result"}, IMG_BLOCK],
            },
        ]
        out = await preprocess_vision_messages(msgs, NON_VISION_MODEL, settings)
        assert len(handler.calls) == 1  # one call for the whole turn

        user_texts = [b.get("text", "") for b in out[0]["content"] if b.get("type") == "text"]
        assert any(t.startswith("[image 1:") and "desc" in t for t in user_texts), user_texts

        tool_msg = out[1]
        assert tool_msg["role"] == "tool"
        assert tool_msg["tool_call_id"] == "call_xyz"
        tool_texts = [b.get("text", "") for b in tool_msg["content"] if b.get("type") == "text"]
        assert any(t.startswith("[image 2:") and "desc" in t for t in tool_texts), tool_texts

        # No image block is left in either message.
        for msg in out:
            for block in msg["content"]:
                assert block.get("type") not in ("image_url", "image"), block

    async def test_current_turn_remote_tool_image_gets_omission_labelled_2(self, monkeypatch):
        # Latest user message has one analysable image; the later tool message
        # has a remote-URL image (not analysable). The user slot gets the
        # description, the tool slot its own omission placeholder labelled
        # image 2, and still exactly one vision call.
        handler = _Handler(
            httpx.Response(200, json={"choices": [{"message": {"content": "desc"}}]})
        )
        _install(monkeypatch, handler)
        settings = _delegate_settings()
        remote = {"type": "image_url", "image_url": {"url": "https://example.com/img.png"}}
        msgs = [
            {"role": "user", "content": [{"type": "text", "text": "look"}, IMG_BLOCK]},
            {
                "role": "tool",
                "tool_call_id": "call_remote",
                "content": [{"type": "text", "text": "result"}, remote],
            },
        ]
        out = await preprocess_vision_messages(msgs, NON_VISION_MODEL, settings)
        assert len(handler.calls) == 1  # only the inline image was sent to vision

        user_texts = [b.get("text", "") for b in out[0]["content"] if b.get("type") == "text"]
        assert any(t.startswith("[image 1:") and "desc" in t for t in user_texts), user_texts

        tool_msg = out[1]
        assert tool_msg["tool_call_id"] == "call_remote"
        tool_texts = [b.get("text", "") for b in tool_msg["content"] if b.get("type") == "text"]
        assert any(t.startswith("[image 2:") and "omitted" in t for t in tool_texts), tool_texts
        assert not any("desc" in t for t in tool_texts), tool_texts

        for msg in out:
            for block in msg["content"]:
                assert block.get("type") not in ("image_url", "image"), block

    # ── Item 3: unknown models are not vision-capable ──
    async def test_unknown_model_o1_openai_allowlisted_analysed(self, monkeypatch):
        # o1 is unknown to the registry, but it maps to openai; with openai in the
        # allowlist and an openai key it follows the delegation path: one call.
        handler = _Handler(
            httpx.Response(200, json={"choices": [{"message": {"content": "desc"}}]})
        )
        _install(monkeypatch, handler)
        settings = Settings(
            frood_gateway_token=TOKEN,
            vision_delegation_enabled=True,
            vision_delegation_providers="openai",
            openai_api_key="sk-test-openai",
        )
        out = await preprocess_vision_messages(_msgs(), "o1", settings)
        assert len(handler.calls) == 1
        content = out[-1]["content"]
        assert all(b.get("type") != "image_url" for b in content)
        assert any("desc" in b.get("text", "") for b in content if b.get("type") == "text")

    async def test_unknown_model_o1_nvidia_not_allowlisted(self, monkeypatch):
        # o1 maps to openai; with only nvidia allowlisted, no image leaves.
        handler = _Handler(httpx.Response(200, json={"choices": []}))
        _install(monkeypatch, handler)
        out = await preprocess_vision_messages(_msgs(), "o1", _delegate_settings())
        assert handler.calls == []
        content = out[-1]["content"]
        assert any(
            "delegation not allowed" in b.get("text", "")
            for b in content
            if b.get("type") == "text"
        )

    # ── Item 5: failure cache + model-scoped cache key ──
    async def test_failure_cached_short_ttl(self, monkeypatch):
        # A 500 is an upstream failure: identical bytes again within the TTL make
        # no second call.
        handler = _Handler(httpx.Response(500, text="boom"))
        _install(monkeypatch, handler)
        settings = _delegate_settings()
        msgs = _msgs()
        await preprocess_vision_messages(msgs, NON_VISION_MODEL, settings)
        assert len(handler.calls) == 1
        await preprocess_vision_messages(msgs, NON_VISION_MODEL, settings)
        assert len(handler.calls) == 1

    async def test_failure_cache_expires(self, monkeypatch):
        handler = _Handler(httpx.Response(500, text="boom"))
        _install(monkeypatch, handler)
        settings = _delegate_settings()
        clock = {"t": 1000.0}
        monkeypatch.setattr("dashboard.server._vision_now", lambda: clock["t"])
        msgs = _msgs()
        await preprocess_vision_messages(msgs, NON_VISION_MODEL, settings)
        assert len(handler.calls) == 1
        await preprocess_vision_messages(msgs, NON_VISION_MODEL, settings)
        assert len(handler.calls) == 1  # still cached
        clock["t"] += 31.0  # past _VISION_FAIL_TTL_S (30 s)
        await preprocess_vision_messages(msgs, NON_VISION_MODEL, settings)
        assert len(handler.calls) == 2  # expired entry deleted, call proceeds

    async def test_failure_key_includes_vision_model(self, monkeypatch):
        # One vision model's failure must not block a different vision model.
        handler = _Handler(httpx.Response(500, text="boom"))
        _install(monkeypatch, handler)
        msgs = _msgs()
        await preprocess_vision_messages(msgs, NON_VISION_MODEL, _delegate_settings())
        assert len(handler.calls) == 1  # nvidia vision model failed, cached
        openai_settings = Settings(
            frood_gateway_token=TOKEN,
            vision_delegation_enabled=True,
            vision_delegation_providers="openai",
            openai_api_key="sk-test-openai",
        )
        await preprocess_vision_messages(msgs, "o1", openai_settings)
        assert len(handler.calls) == 2  # different vision model: not blocked

    async def test_config_returns_not_cached(self, monkeypatch):
        # No key is a config return, never a cached failure.
        from dashboard.server import _VISION_FAIL_CACHE

        handler = _Handler(httpx.Response(200, json={"choices": []}))
        _install(monkeypatch, handler)
        settings = Settings(
            frood_gateway_token=TOKEN,
            vision_delegation_enabled=True,
            vision_delegation_providers="nvidia",
            # no nvidia_api_key
        )
        await preprocess_vision_messages(_msgs(), NON_VISION_MODEL, settings)
        assert handler.calls == []
        assert _VISION_FAIL_CACHE == {}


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

    def test_chat_completions_no_messages_key_stays_absent(self, monkeypatch):
        # Flag OFF, a body with tools and no messages key: the forwarded request
        # must stay byte-identical — no synthetic "messages": [] field.
        monkeypatch.setenv("NVIDIA_API_KEY", "sk-test-nvidia")
        handler = _Handler(httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]}))
        client = _client(monkeypatch, Settings(frood_gateway_token=TOKEN), handler)
        body = {
            "model": NON_VISION_MODEL,
            "tools": [{"type": "function", "function": {"name": "f", "parameters": {}}}],
        }
        resp = self._post(client, "/llm/v1/chat/completions", body)
        assert resp.status_code == 200
        bodies = _bodies(handler)
        assert bodies, "no upstream request captured"
        assert all("messages" not in b for b in bodies if b is not None), bodies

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
        # Provider not in the allowlist: no vision delegation call, and no image
        # block may leak through to the text model. Fails without the hook because
        # the image block would be forwarded to _chat_complete intact.
        monkeypatch.setenv("NVIDIA_API_KEY", "sk-test-nvidia")
        handler = _Handler(httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]}))
        settings = Settings(
            frood_gateway_token=TOKEN,
            vision_delegation_enabled=True,
            vision_delegation_providers="nvidia",
            nvidia_api_key="sk-test-nvidia",
        )
        vision_model_id = _vision_model_id(settings)
        client = _client(monkeypatch, settings, handler)
        resp = self._post(
            client,
            "/llm/v1/messages",
            {"model": "qwen3.6-plus-free", "messages": _msgs(), "max_tokens": 10},
        )
        assert resp.status_code == 200
        bodies = _bodies(handler)
        vision_calls = [b for b in bodies if b and b.get("model") == vision_model_id]
        assert not vision_calls, "vision delegation call made though provider not allowlisted"
        text_calls = [b for b in bodies if b and b.get("model") != vision_model_id]
        assert text_calls, "no text-model call was forwarded"
        assert all(not _body_has_image_block(b) for b in text_calls), (
            "text model received an image block though delegation is not allowed"
        )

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

    def test_llm_messages_vision_call_and_no_image_in_text_body(self, monkeypatch):
        # Flag ON: /llm/v1/messages must describe the image and forward a
        # text-only body to the text model. Fails without the hook.
        monkeypatch.setenv("NVIDIA_API_KEY", "sk-test-nvidia")
        handler = _Handler(httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]}))
        settings = _delegate_settings()
        vision_model_id = _vision_model_id(settings)
        client = _client(monkeypatch, settings, handler)
        resp = self._post(
            client,
            "/llm/v1/messages",
            {"model": NON_VISION_MODEL, "messages": _msgs(), "max_tokens": 10},
        )
        assert resp.status_code == 200
        bodies = _bodies(handler)
        vision_calls = [b for b in bodies if b and b.get("model") == vision_model_id]
        assert len(vision_calls) >= 1, f"vision delegation call not made; bodies={bodies}"
        text_calls = [b for b in bodies if b and b.get("model") == NON_VISION_MODEL]
        assert text_calls, "no text-model call was forwarded"
        assert all(not _body_has_image_block(b) for b in text_calls), (
            f"text model received an image block: {text_calls}"
        )

    def test_v1_messages_vision_call_and_no_image_in_text_body(self, monkeypatch):
        # Flag ON: /v1/messages must describe the image and forward a text-only
        # body to the text model. Fails without the hook.
        monkeypatch.setenv("NVIDIA_API_KEY", "sk-test-nvidia")
        handler = _Handler(httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]}))
        settings = _delegate_settings()
        vision_model_id = _vision_model_id(settings)
        client = _client(monkeypatch, settings, handler)
        resp = self._post(
            client,
            "/v1/messages",
            {"model": NON_VISION_MODEL, "messages": _msgs(), "max_tokens": 10},
        )
        assert resp.status_code == 200
        bodies = _bodies(handler)
        vision_calls = [b for b in bodies if b and b.get("model") == vision_model_id]
        assert len(vision_calls) >= 1, f"vision delegation call not made; bodies={bodies}"
        text_calls = [b for b in bodies if b and b.get("model") == NON_VISION_MODEL]
        assert text_calls, "no text-model call was forwarded"
        assert all(not _body_has_image_block(b) for b in text_calls), (
            f"text model received an image block: {text_calls}"
        )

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
        # Flag ON with tools + stream: the vision delegation runs first, then the
        # tool-call passthrough forwards a body with no image block. Fails without
        # the hook because the image block would be forwarded intact.
        monkeypatch.setenv("NVIDIA_API_KEY", "sk-test-nvidia")
        handler = _Handler(httpx.Response(200, text="ok"))
        client = _client(monkeypatch, _delegate_settings(), handler)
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
        bodies = _bodies(handler)
        settings = _delegate_settings()
        vision_model_id = _vision_model_id(settings)
        vision_calls = [b for b in bodies if b and b.get("model") == vision_model_id]
        passthrough = [b for b in bodies if b and b.get("model") == NON_VISION_MODEL]
        assert len(vision_calls) >= 1, f"vision delegation call not made; bodies={bodies}"
        assert passthrough, "no tool-call passthrough call was forwarded"
        assert all(not _body_has_image_block(b) for b in passthrough), (
            f"passthrough body carried an image block: {passthrough}"
        )

    # ── Finding 1: latest turn text-only → zero vision calls, no image block ──
    def test_chat_completions_latest_text_only_zero_vision_calls(self, monkeypatch):
        # Earlier turn has an image, latest turn is text-only: no vision call,
        # no image block forwarded to the text model.
        monkeypatch.setenv("NVIDIA_API_KEY", "sk-test-nvidia")
        handler = _Handler(httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]}))
        settings = _delegate_settings()
        vision_model_id = _vision_model_id(settings)
        client = _client(monkeypatch, settings, handler)
        body = {
            "model": NON_VISION_MODEL,
            "messages": [
                {"role": "user", "content": [{"type": "text", "text": "old"}, IMG_BLOCK]},
                {"role": "user", "content": "new question"},
            ],
        }
        resp = self._post(client, "/llm/v1/chat/completions", body)
        assert resp.status_code == 200
        bodies = _bodies(handler)
        vision_calls = [b for b in bodies if b and b.get("model") == vision_model_id]
        assert not vision_calls, f"vision call made though latest turn is text-only: {bodies}"
        text_calls = [b for b in bodies if b and b.get("model") == NON_VISION_MODEL]
        assert text_calls, "no text-model call was forwarded"
        assert all(not _body_has_image_block(b) for b in text_calls), (
            f"text model received an image block: {text_calls}"
        )

    def test_llm_messages_latest_text_only_zero_vision_calls(self, monkeypatch):
        monkeypatch.setenv("NVIDIA_API_KEY", "sk-test-nvidia")
        handler = _Handler(httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]}))
        settings = _delegate_settings()
        vision_model_id = _vision_model_id(settings)
        client = _client(monkeypatch, settings, handler)
        body = {
            "model": NON_VISION_MODEL,
            "messages": [
                {"role": "user", "content": [{"type": "text", "text": "old"}, IMG_BLOCK]},
                {"role": "user", "content": "new question"},
            ],
            "max_tokens": 10,
        }
        resp = self._post(client, "/llm/v1/messages", body)
        assert resp.status_code == 200
        bodies = _bodies(handler)
        vision_calls = [b for b in bodies if b and b.get("model") == vision_model_id]
        assert not vision_calls, f"vision call made though latest turn is text-only: {bodies}"
        text_calls = [b for b in bodies if b and b.get("model") == NON_VISION_MODEL]
        assert text_calls, "no text-model call was forwarded"
        assert all(not _body_has_image_block(b) for b in text_calls), (
            f"text model received an image block: {text_calls}"
        )

    def test_v1_messages_latest_text_only_zero_vision_calls(self, monkeypatch):
        monkeypatch.setenv("NVIDIA_API_KEY", "sk-test-nvidia")
        handler = _Handler(httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]}))
        settings = _delegate_settings()
        vision_model_id = _vision_model_id(settings)
        client = _client(monkeypatch, settings, handler)
        body = {
            "model": NON_VISION_MODEL,
            "messages": [
                {"role": "user", "content": [{"type": "text", "text": "old"}, IMG_BLOCK]},
                {"role": "user", "content": "new question"},
            ],
            "max_tokens": 10,
        }
        resp = self._post(client, "/v1/messages", body)
        assert resp.status_code == 200
        bodies = _bodies(handler)
        vision_calls = [b for b in bodies if b and b.get("model") == vision_model_id]
        assert not vision_calls, f"vision call made though latest turn is text-only: {bodies}"
        text_calls = [b for b in bodies if b and b.get("model") == NON_VISION_MODEL]
        assert text_calls, "no text-model call was forwarded"
        assert all(not _body_has_image_block(b) for b in text_calls), (
            f"text model received an image block: {text_calls}"
        )

    # ── Finding 2: malformed envelopes return the same as flag OFF (no 500) ──
    def _make_client(self):
        """Create a test client; ``raise_server_exceptions=False`` so a malformed
        envelope that crashes downstream in ``_chat_complete`` surfaces as a 500
        response instead of being re-raised, allowing a flag-ON vs flag-OFF
        status-code comparison.
        """
        return TestClient(create_app(), raise_server_exceptions=False)

    def _on_settings(self):
        return Settings(
            frood_gateway_token=TOKEN,
            vision_delegation_enabled=True,
            vision_delegation_providers="nvidia",
            nvidia_api_key="sk-test-nvidia",
        )

    def _off_settings(self):
        return Settings(frood_gateway_token=TOKEN)

    def _post_flagged(self, monkeypatch, path, body, flag_on):
        """Install transport + settings immediately before one request.

        ``dashboard.server.settings`` and the patched ``httpx.AsyncClient`` are
        read at request time, so each request must install its own settings and
        transport right before it runs (an ON request then an OFF request must
        each be patched right before their own ``_post``).
        """
        handler = _Handler(httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]}))
        # Patch settings BEFORE create_app(): it captures _legacy_gateway_token
        # from settings at construction time.
        monkeypatch.setattr(
            "dashboard.server.settings",
            self._on_settings() if flag_on else self._off_settings(),
        )
        client = self._make_client()
        _install(monkeypatch, handler)
        resp = self._post(client, path, dict(body))
        return resp, handler

    def test_chat_completions_malformed_envelopes(self, monkeypatch):
        # Flag ON vs flag OFF must return the same status code for each malformed envelope.
        envelopes = [
            {"model": NON_VISION_MODEL, "messages": None},
            {"model": ["not", "a", "string"], "messages": _msgs()},
            {
                "model": NON_VISION_MODEL,
                "messages": ["not a dict", {"role": "user", "content": [IMG_BLOCK]}],
            },
        ]
        for env in envelopes:
            resp_on, _ = self._post_flagged(
                monkeypatch, "/llm/v1/chat/completions", env, flag_on=True
            )
            resp_off, _ = self._post_flagged(
                monkeypatch, "/llm/v1/chat/completions", env, flag_on=False
            )
            assert resp_on.status_code == resp_off.status_code, (
                f"flag ON {resp_on.status_code} != flag OFF {resp_off.status_code} for {env}"
            )

        # A VALID flagged envelope: the latest user message carries a tool_result
        # image. Flag ON makes the vision call; flag OFF makes none; both return
        # the same status.
        valid = {
            "model": NON_VISION_MODEL,
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": "toolu_valid",
                            "content": [ANTHROPIC_IMG_BLOCK],
                        }
                    ],
                }
            ],
        }
        resp_on, handler_on = self._post_flagged(
            monkeypatch, "/llm/v1/chat/completions", valid, flag_on=True
        )
        resp_off, handler_off = self._post_flagged(
            monkeypatch, "/llm/v1/chat/completions", valid, flag_on=False
        )
        assert resp_on.status_code == resp_off.status_code
        vision_model_id = _vision_model_id(self._on_settings())
        on_bodies = _bodies(handler_on)
        off_bodies = _bodies(handler_off)
        assert any(b and b.get("model") == vision_model_id for b in on_bodies), (
            f"flag ON made no vision call: {on_bodies}"
        )
        assert not any(b and b.get("model") == vision_model_id for b in off_bodies), (
            f"flag OFF made a vision call: {off_bodies}"
        )

    def test_llm_messages_malformed_envelopes(self, monkeypatch):
        envelopes = [
            {"model": NON_VISION_MODEL, "messages": None, "max_tokens": 10},
            {"model": ["not", "a", "string"], "messages": _msgs(), "max_tokens": 10},
            {
                "model": NON_VISION_MODEL,
                "messages": ["not a dict", {"role": "user", "content": [IMG_BLOCK]}],
                "max_tokens": 10,
            },
        ]
        for env in envelopes:
            resp_on, _ = self._post_flagged(monkeypatch, "/llm/v1/messages", env, flag_on=True)
            resp_off, _ = self._post_flagged(monkeypatch, "/llm/v1/messages", env, flag_on=False)
            assert resp_on.status_code == resp_off.status_code, (
                f"flag ON {resp_on.status_code} != flag OFF {resp_off.status_code} for {env}"
            )

    def test_v1_messages_malformed_envelopes(self, monkeypatch):
        envelopes = [
            {"model": NON_VISION_MODEL, "messages": None, "max_tokens": 10},
            {"model": ["not", "a", "string"], "messages": _msgs(), "max_tokens": 10},
            {
                "model": NON_VISION_MODEL,
                "messages": ["not a dict", {"role": "user", "content": [IMG_BLOCK]}],
                "max_tokens": 10,
            },
        ]
        for env in envelopes:
            resp_on, _ = self._post_flagged(monkeypatch, "/v1/messages", env, flag_on=True)
            resp_off, _ = self._post_flagged(monkeypatch, "/v1/messages", env, flag_on=False)
            assert resp_on.status_code == resp_off.status_code, (
                f"flag ON {resp_on.status_code} != flag OFF {resp_off.status_code} for {env}"
            )


class TestMimeCarriedWithEntry:
    async def test_skipped_remote_image_does_not_shift_mime(self, monkeypatch):
        remote = {"type": "image_url", "image_url": {"url": "https://example.com/a.png"}}
        handler = _Handler(
            httpx.Response(200, json={"choices": [{"message": {"content": "desc"}}]})
        )
        _install(monkeypatch, handler)
        settings = _delegate_settings()
        out = await analyze_images_with_vision_model(
            [remote, ANTHROPIC_IMG_BLOCK], NON_VISION_MODEL, settings, "nvidia"
        )
        assert out == "desc"
        sent = handler.last_json["messages"][0]["content"]
        urls = [b["image_url"]["url"] for b in sent if b.get("type") == "image_url"]
        assert urls == ["data:image/png;base64,aGVsbG8="]
