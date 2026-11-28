"""Tests for LLM proxy endpoints."""

from unittest.mock import MagicMock

from fastapi.testclient import TestClient

from core.config import Settings
from dashboard.server import create_app


def _make_client(**kwargs) -> TestClient:
    defaults = {
        "tool_registry": None,
        "skill_loader": None,
        "heartbeat": None,
        "key_store": None,
        "app_manager": MagicMock(),
        "memory_store": None,
        "effectiveness_store": None,
    }
    defaults.update(kwargs)
    app = create_app(**defaults)
    return TestClient(app)


def _token_client(monkeypatch) -> tuple[TestClient, str]:
    """Client with a configured gateway token (mirrors tests/test_gateway.py _client_for).

    The legacy /llm/models routes require FROOD_GATEWAY_TOKEN; patch
    dashboard.server.settings with a token before create_app, then send it.
    Never set the token via os.environ.
    """
    token = "test-legacy-models-token"
    monkeypatch.setattr("dashboard.server.settings", Settings(frood_gateway_token=token))
    return _make_client(), token


def test_llm_models_endpoint(monkeypatch):
    """LLM-01: GET /llm/models returns available models."""
    client, token = _token_client(monkeypatch)
    resp = client.get("/llm/models", headers={"Authorization": f"Bearer {token}"})
    assert resp.status_code == 200
    data = resp.json()
    assert "data" in data
    assert len(data["data"]) > 0
    model_ids = [m["id"] for m in data["data"]]
    assert "qwen3.6-plus-free" in model_ids
    print(f"✓ LLM-01: /llm/models returns {len(data['data'])} models")


def test_llm_models_v1_endpoint(monkeypatch):
    """LLM-02: GET /llm/v1/models works as alias."""
    client, token = _token_client(monkeypatch)
    resp = client.get("/llm/v1/models", headers={"Authorization": f"Bearer {token}"})
    assert resp.status_code == 200
    data = resp.json()
    assert "data" in data
    print("✓ LLM-02: /llm/v1/models works as alias")


def test_llm_config_endpoint(monkeypatch):
    """LLM-03: GET /llm/config returns proxy configuration (gateway token required)."""
    client, token = _token_client(monkeypatch)
    resp = client.get("/llm/config", headers={"Authorization": f"Bearer {token}"})
    assert resp.status_code == 200
    data = resp.json()
    assert "endpoint" in data
    assert "default_model" in data
    assert "available_models" in data
    assert data["auth_type"] == "bearer"
    assert token not in resp.text
    print("✓ LLM-03: /llm/config returns proxy config")


def test_llm_chat_completions_requires_json(monkeypatch):
    """LLM-04: POST /llm/chat/completions validates JSON body (gateway token required)."""
    client, token = _token_client(monkeypatch)
    resp = client.post(
        "/llm/chat/completions",
        data="not json",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert resp.status_code == 200
    data = resp.json()
    assert "error" in data
    print("✓ LLM-04: /llm/chat/completions validates JSON")


def test_llm_chat_completions_no_model(monkeypatch):
    """LLM-05: POST /llm/chat/completions handles missing model gracefully (token required)."""
    client, token = _token_client(monkeypatch)
    resp = client.post(
        "/llm/chat/completions",
        json={"messages": [{"role": "user", "content": "hi"}]},
        headers={"Authorization": f"Bearer {token}"},
    )
    assert resp.status_code == 200
    data = resp.json()
    assert "error" in data or "choices" in data
    print("✓ LLM-05: /llm/chat/completions handles missing model")


if __name__ == "__main__":
    print("run under pytest: python -m pytest tests/test_llm_proxy.py -v")
