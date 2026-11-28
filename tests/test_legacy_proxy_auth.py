"""tests/test_legacy_proxy_auth.py — gateway token on legacy Anthropic-style routes.

Module T5 of plan-desktop-3p-gateway: POST /v1/messages, POST /llm/v1/messages
and GET /llm/models + /llm/v1/models require FROOD_GATEWAY_TOKEN via
dashboard.gateway.check_gateway_auth (bearer or x-api-key; empty token => 503
fail closed). Module T6 extends the same gate to POST /llm/chat/completions,
POST /llm/v1/chat/completions, POST /llm/embeddings, POST /llm/v1/embeddings
and GET /llm/config. The provider call is faked at httpx.AsyncClient so no
network is used, and the tests assert it is never reached on 401/503.
"""

import json
import logging
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from core.config import Settings
from dashboard.server import create_app

TOKEN = "test-legacy-gateway-token-xyz"
AUTH_BEARER = {"Authorization": f"Bearer {TOKEN}"}
AUTH_KEY = {"x-api-key": TOKEN}
WRONG_BEARER = {"Authorization": "Bearer wrong-token-value"}
WRONG_KEY = {"x-api-key": "wrong-token-value"}
FAKE_UPSTREAM_KEY = "fake-anthropic-key"

MODEL = "claude-sonnet-4-6-20260217"

_PROVIDER_KEYS = (
    "ANTHROPIC_API_KEY",
    "OPENROUTER_API_KEY",
    "NVIDIA_API_KEY",
    "ZEN_API_KEY",
    "OPENAI_API_KEY",
)

MESSAGE_ROUTES = ["/llm/v1/messages", "/v1/messages"]
MODEL_ROUTES = ["/llm/models", "/llm/v1/models"]
ALL_ROUTES = MESSAGE_ROUTES + MODEL_ROUTES

# T6: remaining open LLM proxy routes, now gated with the same token.
CHAT_ROUTES = ["/llm/chat/completions", "/llm/v1/chat/completions"]
EMBED_ROUTES = ["/llm/embeddings", "/llm/v1/embeddings"]
CONFIG_ROUTES = ["/llm/config"]
NEW_ROUTES = CHAT_ROUTES + EMBED_ROUTES + CONFIG_ROUTES


def _msg_body():
    return {
        "model": MODEL,
        "max_tokens": 64,
        "messages": [{"role": "user", "content": "hello"}],
    }


def _chat_body():
    return {"messages": [{"role": "user", "content": "hello"}]}


def _embed_body():
    # Unroutable model id: exercises the pre-network 400 path with a token.
    return {"model": "bogus-no-slash-model", "input": "hello"}


class _FakeAnthropicResp:
    """Minimal stand-in for the httpx response _chat_complete parses."""

    status_code = 200

    def __init__(self, calls, url):
        calls.append(url)
        self.text = json.dumps({"content": [{"type": "text", "text": "hello from provider"}]})

    def json(self):
        return json.loads(self.text)


class _FakeAsyncClient:
    """Records upstream POST urls; never touches the network."""

    def __init__(self, calls, *args, **kwargs):
        self._calls = calls

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def post(self, url, **kwargs):
        return _FakeAnthropicResp(self._calls, str(url))


def _make_client(monkeypatch, token):
    for key in _PROVIDER_KEYS:
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("ANTHROPIC_API_KEY", FAKE_UPSTREAM_KEY)
    monkeypatch.setattr("dashboard.server.settings", Settings(frood_gateway_token=token))
    calls: list = []

    def factory(*args, **kwargs):
        return _FakeAsyncClient(calls, *args, **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", factory)
    return TestClient(create_app()), calls


@pytest.fixture
def authed(monkeypatch):
    """Real create_app with a configured token and a faked provider."""
    return _make_client(monkeypatch, TOKEN)


@pytest.fixture
def no_token(monkeypatch):
    """Real create_app with an empty token (fail closed) and a faked provider."""
    return _make_client(monkeypatch, "")


def _request(client, path, headers=None):
    if path in MESSAGE_ROUTES:
        return client.post(path, json=_msg_body(), headers=headers)
    if path in CHAT_ROUTES:
        return client.post(path, json=_chat_body(), headers=headers)
    if path in EMBED_ROUTES:
        return client.post(path, json=_embed_body(), headers=headers)
    return client.get(path, headers=headers)


@pytest.mark.parametrize("path", ALL_ROUTES)
def test_no_credentials_401(authed, path):
    client, calls = authed
    resp = _request(client, path)
    assert resp.status_code == 401
    assert resp.json()["error"]["type"] == "authentication_error"
    assert TOKEN not in resp.text
    assert calls == []


@pytest.mark.parametrize("path", ALL_ROUTES)
def test_wrong_bearer_401(authed, path):
    client, calls = authed
    resp = _request(client, path, headers=WRONG_BEARER)
    assert resp.status_code == 401
    assert resp.json()["type"] == "error"
    assert TOKEN not in resp.text
    assert "wrong-token-value" not in resp.text
    assert calls == []


@pytest.mark.parametrize("path", ALL_ROUTES)
def test_wrong_key_401(authed, path):
    client, calls = authed
    resp = _request(client, path, headers=WRONG_KEY)
    assert resp.status_code == 401
    assert resp.json()["error"]["type"] == "authentication_error"
    assert TOKEN not in resp.text
    assert "wrong-token-value" not in resp.text
    assert calls == []


@pytest.mark.parametrize("path", ALL_ROUTES)
def test_empty_token_503_even_with_header(no_token, path):
    client, calls = no_token
    resp = _request(client, path, headers=AUTH_BEARER)
    assert resp.status_code == 503
    assert "FROOD_GATEWAY_TOKEN" in resp.json()["error"]["message"]
    assert TOKEN not in resp.text
    assert calls == []


@pytest.mark.parametrize("headers", [AUTH_BEARER, AUTH_KEY])
@pytest.mark.parametrize("path", MODEL_ROUTES)
def test_models_ok_with_token(authed, path, headers):
    client, calls = authed
    resp = _request(client, path, headers=headers)
    assert resp.status_code == 200
    data = resp.json()
    assert data["object"] == "list"
    assert len(data["data"]) > 0
    assert TOKEN not in resp.text
    assert calls == []


@pytest.mark.parametrize("headers", [AUTH_BEARER, AUTH_KEY])
@pytest.mark.parametrize("path", MESSAGE_ROUTES)
def test_messages_ok_with_token(authed, path, headers):
    client, calls = authed
    resp = _request(client, path, headers=headers)
    assert resp.status_code == 200
    data = resp.json()
    assert data["type"] == "message"
    assert data["role"] == "assistant"
    assert data["content"][0]["text"] == "hello from provider"
    assert data["model"] == MODEL
    assert data["stop_reason"] == "end_turn"
    assert "usage" in data
    assert TOKEN not in resp.text
    assert FAKE_UPSTREAM_KEY not in resp.text
    assert len(calls) == 1
    assert "api.anthropic.com" in calls[0]


@pytest.mark.parametrize("path", MESSAGE_ROUTES)
def test_auth_before_json_parsing(authed, path):
    """Auth is the first statement: bad JSON without creds is 401, not 400."""
    client, calls = authed
    resp = client.post(path, content=b"not json", headers={"content-type": "application/json"})
    assert resp.status_code == 401
    resp = client.post(
        path, content=b"not json", headers={**AUTH_BEARER, "content-type": "application/json"}
    )
    assert resp.status_code == 400
    assert resp.json()["error"]["type"] == "invalid_request_error"
    assert calls == []


def test_no_token_in_logs_or_bodies(authed, no_token, caplog):
    """The configured and provided tokens never appear in logs or error bodies."""
    authed_client, _ = authed
    empty_client, _ = no_token
    bodies: list[str] = []
    with caplog.at_level(logging.DEBUG):
        for path in ALL_ROUTES:
            bodies.append(_request(authed_client, path).text)
            bodies.append(_request(authed_client, path, headers=WRONG_KEY).text)
            bodies.append(_request(empty_client, path, headers=AUTH_BEARER).text)
        for path in MESSAGE_ROUTES:
            bodies.append(_request(authed_client, path, headers=AUTH_BEARER).text)
    for record in caplog.records:
        text = record.getMessage()
        try:
            args_text = str(record.args)
        except Exception:
            args_text = ""
        for secret in (TOKEN, "wrong-token-value", FAKE_UPSTREAM_KEY):
            assert secret not in text, record.name
            assert secret not in args_text, record.name
    for body in bodies:
        for secret in (TOKEN, "wrong-token-value", FAKE_UPSTREAM_KEY):
            assert secret not in body


# ── T6: chat completions, embeddings, config — same gate ─────────────────────


@pytest.mark.parametrize("path", NEW_ROUTES)
def test_t6_no_credentials_401(authed, path):
    client, calls = authed
    resp = _request(client, path)
    assert resp.status_code == 401
    assert TOKEN not in resp.text
    assert calls == []


@pytest.mark.parametrize("path", NEW_ROUTES)
def test_t6_wrong_bearer_401(authed, path):
    client, calls = authed
    resp = _request(client, path, headers=WRONG_BEARER)
    assert resp.status_code == 401
    assert TOKEN not in resp.text
    assert "wrong-token-value" not in resp.text
    assert calls == []


@pytest.mark.parametrize("path", NEW_ROUTES)
def test_t6_wrong_key_401(authed, path):
    client, calls = authed
    resp = _request(client, path, headers=WRONG_KEY)
    assert resp.status_code == 401
    assert TOKEN not in resp.text
    assert "wrong-token-value" not in resp.text
    assert calls == []


@pytest.mark.parametrize("path", NEW_ROUTES)
def test_t6_empty_token_503_even_with_header(no_token, path):
    client, calls = no_token
    resp = _request(client, path, headers=AUTH_BEARER)
    assert resp.status_code == 503
    assert "FROOD_GATEWAY_TOKEN" in resp.json()["error"]["message"]
    assert TOKEN not in resp.text
    assert calls == []


@pytest.mark.parametrize("headers", [AUTH_BEARER, AUTH_KEY])
@pytest.mark.parametrize("path", CHAT_ROUTES)
def test_t6_chat_ok_with_token(authed, path, headers):
    """With a token the chat route returns exactly what it returned open."""
    client, calls = authed
    resp = _request(client, path, headers=headers)
    assert resp.status_code == 200
    data = resp.json()
    assert data["object"] == "chat.completion"
    assert data["choices"][0]["message"]["content"] == "hello from provider"
    assert TOKEN not in resp.text
    assert FAKE_UPSTREAM_KEY not in resp.text
    assert len(calls) == 1
    assert "api.anthropic.com" in calls[0]


@pytest.mark.parametrize("path", CHAT_ROUTES + EMBED_ROUTES)
def test_t6_auth_before_json_parsing(authed, path):
    """Auth is the first statement: bad JSON without creds is 401."""
    client, calls = authed
    resp = client.post(path, content=b"not json", headers={"content-type": "application/json"})
    assert resp.status_code == 401
    assert calls == []
    resp = client.post(
        path, content=b"not json", headers={**AUTH_BEARER, "content-type": "application/json"}
    )
    if path in CHAT_ROUTES:
        # Chat returns a plain 200 dict on invalid JSON (pre-existing shape).
        assert resp.status_code == 200
        assert resp.json()["error"]["type"] == "invalid_request_error"
    else:
        assert resp.status_code == 400
        assert resp.json()["error"]["type"] == "invalid_request_error"


@pytest.mark.parametrize("headers", [AUTH_BEARER, AUTH_KEY])
@pytest.mark.parametrize("path", EMBED_ROUTES)
def test_t6_embeddings_bad_input_400_with_token(authed, path, headers):
    """With a token, bad embeddings input returns the old 400 shape (pre-network)."""
    client, calls = authed
    resp = _request(client, path, headers=headers)
    assert resp.status_code == 400
    assert resp.json()["error"]["type"] == "invalid_request_error"
    assert TOKEN not in resp.text
    assert calls == []
    resp = client.post(path, json={"model": "bogus-no-slash-model"}, headers=headers)
    assert resp.status_code == 400
    assert resp.json()["error"]["type"] == "invalid_request_error"
    assert calls == []


def test_t6_embeddings_ok_with_token(authed, monkeypatch):
    """With a token, a routable embeddings call proxies upstream (faked, no network)."""
    client, calls = authed
    monkeypatch.setenv("NVIDIA_API_KEY", "fake-nvidia-key")
    resp = client.post(
        "/llm/embeddings",
        json={"model": "nvidia/nv-embedqa-mistral-7b-v2", "input": "hello"},
        headers=AUTH_BEARER,
    )
    assert resp.status_code == 200
    assert TOKEN not in resp.text
    assert "fake-nvidia-key" not in resp.text
    assert len(calls) == 1
    assert "nvidia" in calls[0]


def test_t6_chat_tools_passthrough_ok_with_token(authed, monkeypatch):
    """With a token, a tool-calling chat request proxies upstream (faked, no network)."""
    client, calls = authed
    monkeypatch.setenv("NVIDIA_API_KEY", "fake-nvidia-key")
    resp = client.post(
        "/llm/chat/completions",
        json={
            "model": "meta/llama-3.1-8b-instruct",
            "messages": [{"role": "user", "content": "hi"}],
            "tools": [{"type": "function", "function": {"name": "f"}}],
        },
        headers=AUTH_BEARER,
    )
    assert resp.status_code == 200
    assert TOKEN not in resp.text
    assert "fake-nvidia-key" not in resp.text
    assert len(calls) == 1
    assert "nvidia" in calls[0]


@pytest.mark.parametrize("headers", [AUTH_BEARER, AUTH_KEY])
def test_t6_config_ok_with_token(authed, headers):
    """GET /llm/config with a token returns bearer discovery (never the token)."""
    client, calls = authed
    resp = client.get("/llm/config", headers=headers)
    assert resp.status_code == 200
    data = resp.json()
    assert data["auth_type"] == "bearer"
    assert "FROOD_GATEWAY_TOKEN" in data["auth_header"]
    assert "endpoint" in data
    assert "available_models" in data
    assert TOKEN not in resp.text
    assert calls == []


def test_t6_no_token_in_logs_or_bodies(authed, no_token, caplog):
    """T6 routes: configured and provided tokens never appear in logs or bodies."""
    authed_client, _ = authed
    empty_client, _ = no_token
    bodies: list[str] = []
    with caplog.at_level(logging.DEBUG):
        for path in NEW_ROUTES:
            bodies.append(_request(authed_client, path).text)
            bodies.append(_request(authed_client, path, headers=WRONG_KEY).text)
            bodies.append(_request(empty_client, path, headers=AUTH_BEARER).text)
        for path in CHAT_ROUTES:
            bodies.append(_request(authed_client, path, headers=AUTH_BEARER).text)
    for record in caplog.records:
        text = record.getMessage()
        try:
            args_text = str(record.args)
        except Exception:
            args_text = ""
        for secret in (TOKEN, "wrong-token-value", FAKE_UPSTREAM_KEY):
            assert secret not in text, record.name
            assert secret not in args_text, record.name
    for body in bodies:
        for secret in (TOKEN, "wrong-token-value", FAKE_UPSTREAM_KEY):
            assert secret not in body


def test_t6_opencode_example_reads_token_from_env():
    """opencode.json.example wires the frood provider apiKey to FROOD_GATEWAY_TOKEN."""
    example = json.loads(
        (Path(__file__).resolve().parent.parent / "opencode.json.example").read_text()
    )
    assert example["providers"]["frood"]["settings"]["apiKey"] == "{env:FROOD_GATEWAY_TOKEN}"
