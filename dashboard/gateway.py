"""Claude Code gateway (/gw) — strict per-provider routing over OpenCode
Go, Zen and Nvidia.

Terminal Claude Code talks native Anthropic Messages (streaming + tool use)
to ``POST /gw/v1/messages``. The requested model id is served by exactly the
provider it names — never substituted, never pre-refused. A Go-routed id is
forwarded unchanged (except ``model``, rewritten to the routed upstream id)
to the OpenCode Go endpoint ``<GATEWAY_GO_BASE_URL>/messages``; a Zen- or
Nvidia-routed id is translated to OpenAI Chat Completions
(``dashboard/gateway_translate.py``) and served from its own
``/chat/completions`` endpoint. The subscription is used until it is gone:
Go's own 429/402/5xx answers pass through unchanged, so an exhausted
allowance surfaces as the upstream's refusal (pick another ``/model``).
The pace snapshot (``read_go_state``) is informational only — shown in
``GET /gw/v1/routes`` so callers can see pressure coming — and never blocks
a request. Subagent tiers are pointed at other providers by the launcher
(``CLAUDE_CODE_SUBAGENT_MODEL``), never by silent substitution here.

Security properties (see Mandates gw-t1, gw-t3):
- Fail closed: an empty/non-str token refuses every request with 503.
- Loopback only: served only when DASHBOARD_HOST is loopback, and only to
  loopback clients.
- No secrets are ever logged; httpx/httpcore DEBUG output is suppressed so
  request headers cannot leak through their loggers. Each OpenAI upstream
  (Zen, Nvidia) gets its own header builder so no Go key or
  ``anthropic-*`` header can reach it.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import os
import re
import sqlite3
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import urlparse

import httpx
from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response, StreamingResponse

from core.config import NVIDIA_DEFAULT_MODEL
from dashboard.gateway_translate import (
    StreamTranslator,
    anthropic_to_openai,
    openai_error_to_anthropic,
    openai_to_anthropic,
)

logger = logging.getLogger("frood.gateway")

GATEWAY_VERSION = "0.5.0"

DEFAULT_GO_BASE_URL = "https://opencode.ai/zen/go/v1"
DEFAULT_GO_MODELS = (
    "deepseek-v4.1-flash,glm-5.3-flash,kimi-k3,minimax-m3,qwen3.8-flash,kimi-k2.7-code,glm-5.3"
)
DEFAULT_ZEN_BASE_URL = "https://opencode.ai/zen/v1"
DEFAULT_ZEN_MODELS = "qwen3.6-plus-free,minimax-m2.5-free,nemotron-3-super-free,big-pickle"
DEFAULT_NVIDIA_BASE_URL = "https://integrate.api.nvidia.com/v1"
DEFAULT_NVIDIA_MODELS = (
    f"{NVIDIA_DEFAULT_MODEL},nvidia/nemotron-3.5-lightning-30b-a3b,"
    "nvidia/nemotron-3.5-super-vl-120b-a12b"
)
DEFAULT_GO_PACE_MAX_PCT = 90.0
DEFAULT_GO_USAGE_PATH = "~/.config/orchestrator/go-usage.jsonl"
GO_STATE_CACHE_TTL_S = 60.0
GO_STATE_STALE_S = 6 * 3600.0

# Dynamic model discovery caches (per provider, TTL-bounded).
# Fallback to hardcoded DEFAULT_* lists when the provider API is unreachable.
_GO_MODELS_CACHE: list[str] | None = None
_GO_MODELS_CACHE_TIME: float = 0.0
_ZEN_MODELS_CACHE: list[str] | None = None
_ZEN_MODELS_CACHE_TIME: float = 0.0
_NVIDIA_MODELS_CACHE: list[str] | None = None
_NVIDIA_MODELS_CACHE_TIME: float = 0.0
MODELS_CACHE_TTL_S = 300.0  # 5 minutes
DEFAULT_TIMEOUT_S = 600.0
CONNECT_TIMEOUT_S = 10.0

LOOPBACK_HOSTS = frozenset({"127.0.0.1", "::1", "localhost"})

_ANTHROPIC_VERSION_DEFAULT = "2023-06-01"

# Hosts the key reader consults; mirrors orchestrator/bin/go-usage.mjs.
_CREDENTIAL_SQL = "SELECT value FROM credential WHERE integration_id = ? AND active = 1 LIMIT 1"

# Once-per-process record of hosts already warned about (critical log fires once).
_crit_logged_hosts: set[str] = set()

# Credential keys resolved from the opencode credential db, cached per
# (integration_id, resolved db path); env-provided keys are never cached.
_key_cache: dict[tuple[str, str], str] = {}

# Backward-compatible name: tests clear gw_module._go_key_cache between runs;
# it aliases _key_cache so a single clear() resets both readers.
_go_key_cache = _key_cache


def _as_str(value: object, default: str = "") -> str:
    return value if isinstance(value, str) else default


# Claude Code's /model picker keeps only gateway ids that contain "claude".
# Every routed id is therefore also listed and routed as
# ``<provider>-claude/<id>`` so it shows up there. No ``/`` segment starts
# with "claude", so is_claude_model still refuses real claude-* ids first;
# an alias routes to its own provider only (never a substitute).
GO_PICKER_PREFIX = "go-claude/"
ZEN_PICKER_PREFIX = "zen-claude/"
NVIDIA_PICKER_PREFIX = "nv-claude/"


def picker_aliases(ids: list[str], prefix: str) -> dict[str, str]:
    """{alias: id} for each routed id, in order."""
    return {f"{prefix}{nid}": nid for nid in ids}


def nvidia_picker_aliases(nvidia_ids: list[str]) -> dict[str, str]:
    """{alias: nvidia_id} for each routed Nvidia id, in order."""
    return picker_aliases(nvidia_ids, NVIDIA_PICKER_PREFIX)


def build_route_table(models_csv: str) -> dict[str, str]:
    """Parse the routed Go model list into {model_id: upstream_model_id}.

    In T1 every id maps to itself on Go (pure passthrough).
    """
    table: dict[str, str] = {}
    for part in (models_csv or "").split(","):
        model_id = part.strip()
        if model_id:
            table[model_id] = model_id
    return table


def parse_routed_models(models_csv: object, default: str = DEFAULT_GO_MODELS) -> list[str]:
    """Ordered routed model ids.

    An explicit empty string routes nothing (fail closed); only a non-str
    value (e.g. a mocked settings object) falls back to the default list.
    """
    if not isinstance(models_csv, str):
        models_csv = default
    seen: list[str] = []
    for part in models_csv.split(","):
        model_id = part.strip()
        if model_id and model_id not in seen:
            seen.append(model_id)
    return seen


def is_claude_model(model_id: str) -> bool:
    """True for claude-* ids, which must never be sent to any upstream.

    Refuses when any ``/``-separated segment starts with ``claude``
    (case-insensitive), so ``anthropic/claude-x`` and ``nvidia/Claude-y``
    are refused as well as bare ``claude-*`` ids.
    """
    if not isinstance(model_id, str):
        return False
    return any(seg.lower().startswith("claude") for seg in model_id.split("/"))


# A routing candidate: (provider, upstream_model), provider is
# "go"|"zen"|"nvidia".
Candidate = tuple[str, str]


@dataclass(frozen=True)
class RouteTables:
    """The tables plan_route consults. Built once per router from settings."""

    go: dict[str, str] = field(default_factory=dict)
    zen: dict[str, str] = field(default_factory=dict)
    nvidia: dict[str, str] = field(default_factory=dict)
    zen_key: str = ""
    nvidia_key: str = ""


# Go pace-guard state cache: {(path, max_pct): (now, state)}. The read runs
# in asyncio.to_thread per request and is cached here for 60 s (on the
# injected clock), never re-read per request.
_go_state_cache: dict[tuple[str, float], tuple[float, str]] = {}


def _parse_epoch(value: object) -> float | None:
    """Epoch seconds from a snapshot timestamp (number, numeric string or ISO)."""
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        seconds = float(value)
        return seconds / 1000.0 if seconds > 1e12 else seconds
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        try:
            seconds = float(text)
            return seconds / 1000.0 if seconds > 1e12 else seconds
        except ValueError:
            pass
        try:
            iso = text.replace("Z", "+00:00") if text.endswith("Z") else text
            moment = datetime.fromisoformat(iso)
            if moment.tzinfo is None:
                moment = moment.replace(tzinfo=UTC)
            return moment.timestamp()
        except ValueError:
            return None
    return None


def _read_last_snapshot(path_str: str) -> dict | None:
    """Last non-empty JSON line of the file as a dict, else None.

    Split out from read_go_state so tests can count file reads.
    """
    try:
        with open(path_str, encoding="utf-8") as handle:
            text = handle.read()
    except OSError:
        return None
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    if not lines:
        return None
    try:
        data = json.loads(lines[-1])
    except ValueError:
        return None
    return data if isinstance(data, dict) else None


def _read_go_state_uncached(path_str: str, limit: float, now_s: float) -> str:
    """Evaluate one snapshot: "ok", "over" or "unknown"."""
    snapshot = _read_last_snapshot(os.path.expanduser(path_str))
    if snapshot is None:
        return "unknown"
    taken_at = _parse_epoch(snapshot.get("at"))
    if taken_at is None:
        return "unknown"
    if now_s - taken_at > GO_STATE_STALE_S:
        return "unknown"
    for window in ("rolling", "weekly", "monthly"):
        stats = snapshot.get(window)
        if not isinstance(stats, dict):
            continue
        pct = stats.get("pct")
        if isinstance(pct, bool) or not isinstance(pct, (int, float)):
            continue
        if float(pct) >= limit:
            return "over"
        if stats.get("status", "ok") != "ok":
            resets_at = _parse_epoch(stats.get("resets_at"))
            if resets_at is not None and resets_at > now_s:
                return "over"
    return "ok"


def read_go_state(
    path: object = DEFAULT_GO_USAGE_PATH,
    max_pct: object = DEFAULT_GO_PACE_MAX_PCT,
    now: object = None,
) -> str:
    """Go pace state from the go-usage.jsonl snapshot: "ok"|"over"|"unknown".

    Reads the last JSON line: "over" when a rolling/weekly/monthly ``pct``
    reaches ``max_pct``, or when a window has a non-"ok" status with a
    ``resets_at`` still in the future. "unknown" for a missing/unparsable
    file, a snapshot without a parseable ``at``, or a snapshot older than
    6 h (staleness uses the snapshot's ``at``, not the file mtime).
    "unknown" is just another reading: pace never blocks a request, it
    only feeds the informational ``go_state`` in GET /gw/v1/routes. A window
    with a missing or non-number ``pct`` is skipped. Cached for 60 s on
    the injected clock (``now``); ``now`` defaults to ``time.time()``.
    """
    path_str = _as_str(path, DEFAULT_GO_USAGE_PATH) or DEFAULT_GO_USAGE_PATH
    try:
        limit = float(max_pct)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        limit = DEFAULT_GO_PACE_MAX_PCT
    if isinstance(now, bool) or not isinstance(now, (int, float)):
        now_s = time.time()
    else:
        now_s = float(now)
    cache_key = (path_str, limit)
    cached = _go_state_cache.get(cache_key)
    if cached is not None and now_s - cached[0] < GO_STATE_CACHE_TTL_S:
        return cached[1]
    state = _read_go_state_uncached(path_str, limit, now_s)
    _go_state_cache[cache_key] = (now_s, state)
    return state


# A routing candidate: (provider, upstream_model), provider is
# "go"|"zen"|"nvidia". Strict: exactly one candidate, never substituted.
Candidate = tuple[str, str]


@dataclass(frozen=True)
class PlanError:
    """Terminal routing refusal: no candidate may be attempted."""

    status: int
    kind: str
    message: str
    headers: dict[str, str] = field(default_factory=dict)


def plan_route(model_id: str, tables: RouteTables) -> tuple[list[Candidate], PlanError | None]:
    """Route one model id to its single upstream candidate.

    Pure: no I/O. ``claude*`` is refused (403) before anything else, for
    every provider. Each routed id gives exactly its own provider — a
    Go-routed id always gives ``[go]``; the pace snapshot never blocks, so
    the subscription is used until Go itself refuses (its 429/402/5xx pass
    through unchanged). A Zen-routed id gives ``[zen]`` (503 with an empty
    Zen key); an Nvidia-routed id gives ``[nvidia]`` (503 with an empty
    Nvidia key). Unknown ids give 404 pointing at ``/gw/v1/models``. When an
    id is in more than one table, Go wins, then Zen.
    """
    if is_claude_model(model_id):
        return (
            [],
            PlanError(
                403,
                "permission_error",
                "gateway: claude-* models are never sent to an upstream",
            ),
        )
    go_table = tables.go if isinstance(tables.go, dict) else {}
    zen_table = tables.zen if isinstance(tables.zen, dict) else {}
    nvidia_table = tables.nvidia if isinstance(tables.nvidia, dict) else {}
    # A non-str key counts as empty (e.g. a mocked settings object).
    zen_key = tables.zen_key if isinstance(tables.zen_key, str) else ""
    nv_key = tables.nvidia_key if isinstance(tables.nvidia_key, str) else ""
    if model_id in go_table:
        return ([("go", go_table[model_id])], None)
    if model_id in zen_table:
        if not zen_key:
            return (
                [],
                PlanError(503, "api_error", "gateway: no ZEN_API_KEY"),
            )
        return ([("zen", zen_table[model_id])], None)
    if model_id in nvidia_table:
        if not nv_key:
            return (
                [],
                PlanError(503, "api_error", "gateway: no NVIDIA_API_KEY"),
            )
        return ([("nvidia", nvidia_table[model_id])], None)
    return (
        [],
        PlanError(
            404,
            "not_found_error",
            f"gateway: model '{model_id}' is not routed (see /gw/v1/models)",
        ),
    )


def build_route_view(tables: RouteTables) -> dict[str, list[str]]:
    """Static route table for GET /gw/v1/routes: no secrets, no go_state.

    Each id maps to its single serving provider. Provider sections appear
    only when that provider has a key.
    """
    go_table = tables.go if isinstance(tables.go, dict) else {}
    zen_table = tables.zen if isinstance(tables.zen, dict) else {}
    nvidia_table = tables.nvidia if isinstance(tables.nvidia, dict) else {}
    zen_key = tables.zen_key if isinstance(tables.zen_key, str) else ""
    nv_key = tables.nvidia_key if isinstance(tables.nvidia_key, str) else ""
    view: dict[str, list[str]] = {}
    for model_id, upstream in go_table.items():
        view[model_id] = [f"go:{upstream}"]
    if zen_key:
        for model_id, upstream in zen_table.items():
            if model_id not in view:  # Go wins when an id is in both tables.
                view[model_id] = [f"zen:{upstream}"]
    if nv_key:
        for model_id, upstream in nvidia_table.items():
            if model_id not in view:  # Go, then Zen, wins overlaps.
                view[model_id] = [f"nvidia:{upstream}"]
    return view


def filter_anthropic_beta(value: str | None) -> dict[str, str]:
    """Headers for the upstream anthropic-beta value (T1: passed through unchanged).

    T2/T3 may add a drop list here; callers must keep using this function.
    """
    if value is None:
        return {}
    return {"anthropic-beta": value}


def derive_session_id(body: dict, header_session_id: str | None) -> str:
    """Derive a stable opencode session id for one conversation.

    Precedence: ``x-claude-code-session-id`` header, then the part of
    ``metadata.user_id`` after the last ``session_``, else the sha256 of the
    JSON of the first message. Returned as ``ses_<alnum>`` (a value already
    starting with ``ses_`` is kept as-is).
    """
    raw: str | None = None
    if header_session_id:
        raw = header_session_id
    elif isinstance(body, dict):
        metadata = body.get("metadata")
        if isinstance(metadata, dict):
            user_id = metadata.get("user_id")
            if isinstance(user_id, str) and user_id:
                raw = user_id.split("session_")[-1] if "session_" in user_id else user_id
    if not raw:
        messages = body.get("messages") if isinstance(body, dict) else None
        first = messages[0] if isinstance(messages, list) and messages else body
        try:
            payload = json.dumps(first, sort_keys=True, separators=(",", ":"), default=str)
        except Exception:
            payload = str(first)
        raw = hashlib.sha256(payload.encode("utf-8")).hexdigest()[:32]
    if raw.startswith("ses_"):
        return raw
    return "ses_" + re.sub(r"[^0-9A-Za-z]", "", raw)


def error_response(
    status: int, kind: str, message: str, headers: dict[str, str] | None = None
) -> JSONResponse:
    """Anthropic-shaped error body. Never raised — always returned directly."""
    return JSONResponse(
        status_code=status,
        content={"type": "error", "error": {"type": kind, "message": message}},
        headers=headers,
    )


def check_gateway_auth(request: Request, token: object) -> JSONResponse | None:
    """Validate the gateway token. Returns None when authorized, else a response."""
    configured = token if isinstance(token, str) else ""
    if not configured:
        return error_response(503, "api_error", "gateway disabled: FROOD_GATEWAY_TOKEN not set")
    bearer = request.headers.get("authorization", "")
    provided = bearer[7:].strip() if bearer.lower().startswith("bearer ") else ""
    if not provided:
        provided = request.headers.get("x-api-key", "")
    if not provided or not hmac.compare_digest(
        provided.encode("utf-8", "surrogateescape"), configured.encode("utf-8")
    ):
        return error_response(401, "authentication_error", "gateway: invalid gateway token")
    return None


def resolve_opencode_db_path(explicit: str | Path | None = None) -> Path:
    """Db path for the Go credential row: explicit > OPENCODE_DB > XDG default."""
    if explicit is not None and str(explicit):
        return Path(str(explicit))
    override = os.environ.get("OPENCODE_DB", "")
    if override:
        return Path(override)
    xdg = os.environ.get("XDG_DATA_HOME", "") or str(Path.home() / ".local" / "share")
    return Path(xdg) / "opencode" / "opencode.db"


def read_opencode_key_sync(integration_id: str, db_path: str | Path | None = None) -> str | None:
    """Read-only sqlite read of the active credential row for ``integration_id``.

    Returns ``json.loads(value)["key"]`` or None on any error (missing db,
    missing row, bad JSON, non-str or empty key). Successful reads are cached
    per (integration_id, resolved db path). Never raises and never logs key
    material; env vars are read by the caller's wrapper.
    """
    resolved = str(resolve_opencode_db_path(db_path))
    cache_key = (integration_id, resolved)
    cached = _key_cache.get(cache_key)
    if cached:
        return cached
    try:
        conn = sqlite3.connect(f"file:{resolved}?mode=ro", uri=True, timeout=2.0)
    except Exception:
        return None
    try:
        try:
            conn.execute("PRAGMA busy_timeout=2000;")
        except Exception:
            pass
        try:
            row = conn.execute(_CREDENTIAL_SQL, (integration_id,)).fetchone()
        except Exception:
            return None
        if not row or not isinstance(row[0], str):
            return None
        try:
            parsed = json.loads(row[0])
        except Exception:
            return None
        key = parsed.get("key") if isinstance(parsed, dict) else None
        if not isinstance(key, str) or not key:
            return None
        _key_cache[cache_key] = key
        return key
    finally:
        try:
            conn.close()
        except Exception:
            pass


def read_go_key_sync(db_path: str | Path | None = None) -> str | None:
    """Return the OpenCode Go key, or None when unavailable.

    ``OPENCODE_GO_KEY`` wins; else a read-only sqlite read of the active
    ``opencode-go`` credential row. Any error gives None. Never raises, never
    logs key material. Successful db reads are cached per resolved db path.
    """
    from_env = os.environ.get("OPENCODE_GO_KEY", "")
    if from_env:
        return from_env
    return read_opencode_key_sync("opencode-go", db_path)


def read_zen_key_sync(db_path: str | Path | None = None) -> str | None:
    """Return the Zen key, or None when unavailable.

    ``ZEN_API_KEY`` wins; else a read-only sqlite read of the active
    ``opencode`` credential row. Any error gives None. Never raises, never
    logs key material. Successful db reads are cached per resolved db path.
    """
    from_env = os.environ.get("ZEN_API_KEY", "")
    if from_env:
        return from_env
    return read_opencode_key_sync("opencode", db_path)


def read_nvidia_key_sync(db_path: str | Path | None = None) -> str | None:
    """Return the Nvidia key, or None when unavailable.

    ``NVIDIA_API_KEY`` wins; else a read-only sqlite read of the active
    ``nvidia`` credential row
    (``integration_id = 'nvidia' AND active = 1``,
    ``json.loads(value)["key"]``). Any error gives None. Never raises, never
    logs key material. Successful db reads are cached per resolved db path.
    """
    from_env = os.environ.get("NVIDIA_API_KEY", "")
    if from_env:
        return from_env
    return read_opencode_key_sync("nvidia", db_path)


async def read_go_key(db_path: str | Path | None = None) -> str | None:
    """Async wrapper: the (possibly blocking) sqlite read runs in a thread."""
    return await asyncio.to_thread(read_go_key_sync, db_path)


async def read_zen_key(db_path: str | Path | None = None) -> str | None:
    """Async wrapper: the (possibly blocking) sqlite read runs in a thread."""
    return await asyncio.to_thread(read_zen_key_sync, db_path)


async def read_nvidia_key(db_path: str | Path | None = None) -> str | None:
    """Async wrapper: the (possibly blocking) sqlite read runs in a thread."""
    return await asyncio.to_thread(read_nvidia_key_sync, db_path)


# --- Dynamic model discovery -------------------------------------------------


async def _fetch_provider_models(
    provider: str,
    api_key: str,
    base_url: str,
    fallback: tuple[str, ...],
) -> list[str]:
    """Fetch model ids from a provider's OpenAI-compatible /models endpoint.

    Uses a module-level cache with TTL; falls back to the hardcoded
    ``fallback`` list when the API is unreachable or returns unexpected data.
    Never logs key material.
    """
    global _GO_MODELS_CACHE, _GO_MODELS_CACHE_TIME
    global _ZEN_MODELS_CACHE, _ZEN_MODELS_CACHE_TIME
    global _NVIDIA_MODELS_CACHE, _NVIDIA_MODELS_CACHE_TIME

    now = time.time()

    # Select cache vars by provider.
    if provider == "go":
        cache_var = "_GO_MODELS_CACHE"
        cache_time_var = "_GO_MODELS_CACHE_TIME"
    elif provider == "zen":
        cache_var = "_ZEN_MODELS_CACHE"
        cache_time_var = "_ZEN_MODELS_CACHE_TIME"
    else:
        cache_var = "_NVIDIA_MODELS_CACHE"
        cache_time_var = "_NVIDIA_MODELS_CACHE_TIME"

    cache = globals().get(cache_var)
    cache_time = globals().get(cache_time_var, 0.0)
    if cache and (now - cache_time) < MODELS_CACHE_TTL_S:
        return list(cache)

    models_url = f"{base_url.rstrip('/')}/models"
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            headers = {"Authorization": f"Bearer {api_key}"}
            resp = await client.get(models_url, headers=headers)
            resp.raise_for_status()
            data = resp.json()

        raw = data.get("data", data) if isinstance(data, dict) else data
        if not isinstance(raw, list):
            raise ValueError(f"{provider}: /models did not return a list")

        fetched: list[str] = []
        for m in raw:
            mid = m.get("id") if isinstance(m, dict) else str(m)
            if isinstance(mid, str) and mid:
                fetched.append(mid)

        if fetched:
            globals()[cache_var] = fetched
            globals()[cache_time_var] = now
            return fetched
        raise ValueError(f"{provider}: /models returned no model ids")
    except Exception as exc:
        logger.warning(f"failed to fetch {provider} models, using defaults: {exc}")
        # Fallback is a comma-separated string (or tuple of strings); split into ids.
        if isinstance(fallback, str):
            return [m.strip() for m in fallback.split(",") if m.strip()]
        if isinstance(fallback, tuple):
            out: list[str] = []
            for part in fallback:
                if isinstance(part, str):
                    out.extend(m.strip() for m in part.split(",") if m.strip())
            return out
        return list(fallback)


async def _fetch_go_models(api_key: str, base_url: str = DEFAULT_GO_BASE_URL) -> list[str]:
    return await _fetch_provider_models("go", api_key, base_url, DEFAULT_GO_MODELS)


async def _fetch_zen_models(api_key: str, base_url: str = DEFAULT_ZEN_BASE_URL) -> list[str]:
    return await _fetch_provider_models("zen", api_key, base_url, DEFAULT_ZEN_MODELS)


async def _fetch_nvidia_models(api_key: str, base_url: str = DEFAULT_NVIDIA_BASE_URL) -> list[str]:
    return await _fetch_provider_models("nvidia", api_key, base_url, DEFAULT_NVIDIA_MODELS)


def _upstream_host(base_url: str) -> str:
    try:
        return urlparse(base_url).hostname or base_url
    except Exception:
        return "upstream"


def build_gateway_router(
    token: object = "",
    host: object = "127.0.0.1",
    go_base_url: object = DEFAULT_GO_BASE_URL,
    models: object = DEFAULT_GO_MODELS,
    transport: httpx.AsyncBaseTransport | None = None,
    timeout_s: object = DEFAULT_TIMEOUT_S,
    version: str = GATEWAY_VERSION,
    db_path: str | Path | None = None,
    test_client_host: str | None = None,
    nvidia_base_url: object = DEFAULT_NVIDIA_BASE_URL,
    nvidia_models: object = DEFAULT_NVIDIA_MODELS,
    zen_base_url: object = DEFAULT_ZEN_BASE_URL,
    zen_models: object = DEFAULT_ZEN_MODELS,
    go_pace_max_pct: object = DEFAULT_GO_PACE_MAX_PCT,
    go_usage_path: object = DEFAULT_GO_USAGE_PATH,
    zen_key: object = "",
    nvidia_key: object = "",
    sleeper: Callable[[float], Awaitable[None]] | None = None,
) -> APIRouter:
    """Build the /gw router. All config is passed explicitly (never read from
    a possibly-mocked settings object at request time); non-str values fail
    closed to safe defaults, never to a 500.

    ``test_client_host`` names an extra host treated as loopback (the
    synthetic Starlette TestClient host); it defaults to None so production
    enforces strict loopback — tests pass it explicitly.
    """

    base_url = _as_str(go_base_url, DEFAULT_GO_BASE_URL).rstrip("/") or DEFAULT_GO_BASE_URL
    routed_models = parse_routed_models(models)
    if not routed_models:
        logger.warning(
            "gateway: no Go models routed (GATEWAY_GO_MODELS is empty); every model will 404"
        )
    route_table = build_route_table(",".join(routed_models))
    nvidia_base = (
        _as_str(nvidia_base_url, DEFAULT_NVIDIA_BASE_URL).rstrip("/") or DEFAULT_NVIDIA_BASE_URL
    )
    nvidia_routed = parse_routed_models(nvidia_models, default=DEFAULT_NVIDIA_MODELS)
    if not nvidia_routed:
        logger.warning("gateway: no Nvidia models routed (GATEWAY_NVIDIA_MODELS is empty)")
    nvidia_table = build_route_table(",".join(nvidia_routed))
    for alias, upstream in picker_aliases(nvidia_routed, NVIDIA_PICKER_PREFIX).items():
        nvidia_table.setdefault(alias, upstream)
    zen_base = _as_str(zen_base_url, DEFAULT_ZEN_BASE_URL).rstrip("/") or DEFAULT_ZEN_BASE_URL
    zen_routed = parse_routed_models(zen_models, default=DEFAULT_ZEN_MODELS)
    if not zen_routed:
        logger.warning("gateway: no Zen models routed (GATEWAY_ZEN_MODELS is empty)")
    zen_table = build_route_table(",".join(zen_routed))
    for alias, upstream in picker_aliases(zen_routed, ZEN_PICKER_PREFIX).items():
        zen_table.setdefault(alias, upstream)
    for alias, upstream in picker_aliases(routed_models, GO_PICKER_PREFIX).items():
        route_table.setdefault(alias, upstream)
    try:
        pace_max = float(go_pace_max_pct)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        pace_max = DEFAULT_GO_PACE_MAX_PCT
    usage_path = _as_str(go_usage_path, DEFAULT_GO_USAGE_PATH) or DEFAULT_GO_USAGE_PATH
    # A non-str key counts as empty: no routes for that provider, never a 500.
    zen_key_str = zen_key if isinstance(zen_key, str) else ""
    nvidia_key_str = nvidia_key if isinstance(nvidia_key, str) else ""
    # OpenAI-upstream 429 waits use asyncio.sleep unless a test injects a sleeper.
    sleep = sleeper if sleeper is not None else asyncio.sleep
    tables = RouteTables(
        go=route_table,
        zen=zen_table,
        nvidia=nvidia_table,
        zen_key=zen_key_str,
        nvidia_key=nvidia_key_str,
    )
    try:
        read_timeout = float(timeout_s)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        read_timeout = DEFAULT_TIMEOUT_S

    # httpx/httpcore must not emit DEBUG records carrying request headers.
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("httpcore").setLevel(logging.WARNING)

    state: dict[str, httpx.AsyncClient | None] = {"client": None}

    def _get_client() -> httpx.AsyncClient:
        client = state["client"]
        if client is None:
            client = httpx.AsyncClient(
                transport=transport,
                timeout=httpx.Timeout(
                    connect=CONNECT_TIMEOUT_S,
                    read=read_timeout,
                    write=60.0,
                    pool=10.0,
                ),
            )
            state["client"] = client
        return client

    async def _shutdown() -> None:
        client = state["client"]
        state["client"] = None
        if client is not None:
            try:
                await client.aclose()
            except Exception:
                pass

    router = APIRouter(prefix="/gw", on_shutdown=[_shutdown])

    def _preflight(request: Request) -> JSONResponse | None:
        """Service-level gates: config host, token presence, auth, client host."""
        configured_host = host if isinstance(host, str) else "127.0.0.1"
        if configured_host not in LOOPBACK_HOSTS:
            if configured_host not in _crit_logged_hosts:
                _crit_logged_hosts.add(configured_host)
                logger.critical(
                    "gateway refuses to serve: DASHBOARD_HOST is not loopback (host=%s)",
                    configured_host,
                )
            return error_response(
                503,
                "api_error",
                "gateway refuses to serve: DASHBOARD_HOST is not loopback",
            )
        denied = check_gateway_auth(request, token)
        if denied is not None:
            return denied
        client_host = request.client.host if request.client else ""
        allowed = set(LOOPBACK_HOSTS)
        if test_client_host:
            allowed = allowed | {test_client_host}
        if client_host not in allowed:
            return error_response(403, "permission_error", "gateway refuses non-loopback client")
        return None

    async def _read_go_key() -> str | None:
        return await read_go_key(db_path)

    def _upstream_headers(request: Request, go_key: str, session_id: str) -> dict[str, str]:
        headers: dict[str, str] = {
            "content-type": "application/json",
            "accept": request.headers.get("accept", "application/json"),
            # Identity only: the relay forwards aiter_raw() bytes verbatim and
            # never forwards content-encoding, so the upstream must not compress.
            "accept-encoding": "identity",
            "anthropic-version": request.headers.get(
                "anthropic-version", _ANTHROPIC_VERSION_DEFAULT
            ),
            "x-api-key": go_key,
            "user-agent": f"frood-gateway/{version}",
            "x-opencode-session": session_id,
        }
        headers.update(filter_anthropic_beta(request.headers.get("anthropic-beta")))
        return headers

    def _openai_headers(openai_key: str) -> dict[str, str]:
        """Headers for an OpenAI-compatible endpoint (Zen, Nvidia).

        Separate from _upstream_headers on purpose: no Go key, no
        ``anthropic-*`` headers and no session header may ever reach an
        OpenAI upstream.
        """
        return {
            "content-type": "application/json",
            "accept": "application/json",
            "accept-encoding": "identity",
            "authorization": f"Bearer {openai_key}",
            "user-agent": f"frood-gateway/{version}",
        }

    def _error_passthrough(status: int, raw: bytes, upstream_headers: httpx.Headers) -> Response:
        headers: dict[str, str] = {}
        if status == 429:
            headers["x-should-retry"] = "false"
            retry_after = upstream_headers.get("retry-after")
            if retry_after is not None:
                headers["retry-after"] = retry_after
        # The upstream content-type passes through unchanged (parameters kept),
        # set as an explicit header so Starlette keeps it verbatim.
        headers["content-type"] = upstream_headers.get("content-type", "application/json")
        return Response(content=raw, status_code=status, headers=headers)

    def _upstream_failure(exc: Exception, host: str | None = None) -> JSONResponse:
        host = host or _upstream_host(base_url)
        if isinstance(exc, httpx.ConnectError):
            return error_response(502, "api_error", f"gateway: upstream unreachable ({host})")
        return error_response(504, "api_error", f"gateway: upstream timed out ({host})")

    def _openai_error(
        provider: str, status: int, raw: bytes, upstream_headers: httpx.Headers
    ) -> JSONResponse:
        """Map an OpenAI-style error body with its status code.

        A 429 keeps ``retry-after`` when present but never carries
        ``x-should-retry``: 429s are retried inside the gateway first, and
        the survivor is left for Claude Code's own backoff.
        """
        content = openai_error_to_anthropic(status, raw)
        headers: dict[str, str] = {}
        if status == 429:
            retry_after = upstream_headers.get("retry-after")
            if retry_after is not None:
                headers["retry-after"] = retry_after
        return JSONResponse(status_code=status, content=content, headers=headers)

    # OpenAI-upstream 429 handling: wait and retry the same model (at most
    # 3 retries, at most 30 s of waiting in total) before any response byte
    # reaches the client. ``retry-after`` wins when present (capped at 20 s),
    # else the 2/4/8 s backoff.
    OPENAI_429_MAX_RETRIES = 3
    OPENAI_429_MAX_WAIT_S = 30.0
    OPENAI_429_RETRY_AFTER_CAP_S = 20.0
    OPENAI_429_BACKOFF_S = (2.0, 4.0, 8.0)

    def _openai_429_wait_s(upstream_headers: httpx.Headers, retry_index: int) -> float:
        """Wait before the OpenAI-upstream 429 retry ``retry_index`` (1-based)."""
        raw = upstream_headers.get("retry-after") if upstream_headers is not None else None
        if raw is not None:
            try:
                parsed = float(str(raw).strip())
            except (TypeError, ValueError):
                parsed = None
            if parsed is not None and parsed >= 0:
                return min(parsed, OPENAI_429_RETRY_AFTER_CAP_S)
        if 1 <= retry_index <= len(OPENAI_429_BACKOFF_S):
            return OPENAI_429_BACKOFF_S[retry_index - 1]
        return OPENAI_429_BACKOFF_S[-1]

    def _with_route(response: Response, provider: str, upstream_model: str) -> Response:
        """Stamp every served response with its route. Never raises."""
        response.headers["x-frood-route"] = f"{provider}:{upstream_model}"
        return response

    async def _attempt_go(
        candidate_upstream: str,
        out_body: dict,
        headers: dict[str, str],
        url: str,
        stream: bool,
        client: httpx.AsyncClient,
    ):
        """Try the Go candidate once; return the starlette response to send.

        Strict: every outcome is terminal — errors are passed through
        unchanged (429 keeps ``x-should-retry: false``), never substituted.
        """
        if stream:
            try:
                upstream = await client.send(
                    client.build_request("POST", url, headers=headers, json=out_body),
                    stream=True,
                )
            except httpx.TransportError as exc:
                return _upstream_failure(exc)
            except Exception:
                return error_response(
                    502,
                    "api_error",
                    f"gateway: upstream unreachable ({_upstream_host(base_url)})",
                )
            if upstream.status_code >= 400:
                status = upstream.status_code
                upstream_headers = upstream.headers
                try:
                    raw = await upstream.aread()
                except Exception:
                    try:
                        await upstream.aclose()
                    except Exception:
                        pass
                    return error_response(
                        502,
                        "api_error",
                        f"gateway: upstream error body unreadable ({_upstream_host(base_url)})",
                    )
                try:
                    await upstream.aclose()
                except Exception:
                    pass
                terminal = _error_passthrough(status, raw, upstream_headers)
                if status not in (429, 402) and not 500 <= status <= 599:
                    logger.warning(
                        "gateway upstream error status=%s host=%s",
                        status,
                        _upstream_host(base_url),
                    )
                return terminal

            async def _relay():
                try:
                    async for chunk in upstream.aiter_raw():
                        yield chunk
                finally:
                    try:
                        await upstream.aclose()
                    except Exception:
                        pass

            content_type = upstream.headers.get("content-type", "text/event-stream")
            return StreamingResponse(
                _relay(),
                status_code=upstream.status_code,
                headers={
                    "content-type": content_type,
                    "cache-control": "no-cache",
                    "x-accel-buffering": "no",
                },
            )
        try:
            upstream = await client.post(url, headers=headers, json=out_body)
        except httpx.TransportError as exc:
            return _upstream_failure(exc)
        except Exception:
            return error_response(
                502,
                "api_error",
                f"gateway: upstream unreachable ({_upstream_host(base_url)})",
            )
        if upstream.status_code >= 400:
            terminal = _error_passthrough(upstream.status_code, upstream.content, upstream.headers)
            if upstream.status_code not in (429, 402) and not 500 <= upstream.status_code <= 599:
                logger.warning(
                    "gateway upstream error status=%s host=%s",
                    upstream.status_code,
                    _upstream_host(base_url),
                )
            return terminal
        content_type = upstream.headers.get("content-type", "application/json")
        return Response(
            content=upstream.content,
            status_code=upstream.status_code,
            headers={"content-type": content_type},
        )

    async def _attempt_openai(
        provider: str,
        openai_base: str,
        requested_model: str,
        candidate_upstream: str,
        body: dict,
        stream: bool,
        client: httpx.AsyncClient,
        openai_key: str,
    ):
        """Try one OpenAI-compatible candidate (``provider`` is zen|nvidia).

        Same terminal contract as _attempt_go: a 429 waits and retries the
        same model (at most 3 retries, at most 30 s of waiting) before any
        response byte reaches the client; the survivor keeps
        ``retry-after`` but never ``x-should-retry``.
        """
        openai_body, warnings = anthropic_to_openai(body, candidate_upstream)
        logger.debug("gateway %s translation warnings=%d", provider, len(warnings))
        headers = _openai_headers(openai_key)
        url = openai_base + "/chat/completions"
        host = _upstream_host(openai_base)
        if stream:
            waited = 0.0
            attempt = 0
            while True:
                attempt += 1
                try:
                    upstream = await client.send(
                        client.build_request("POST", url, headers=headers, json=openai_body),
                        stream=True,
                    )
                except httpx.TransportError as exc:
                    return _upstream_failure(exc, host)
                except Exception:
                    return error_response(
                        502, "api_error", f"gateway: upstream unreachable ({host})"
                    )
                if upstream.status_code != 429:
                    break
                upstream_headers = upstream.headers
                try:
                    raw = await upstream.aread()
                except Exception:
                    try:
                        await upstream.aclose()
                    except Exception:
                        pass
                    return error_response(
                        502,
                        "api_error",
                        f"gateway: upstream error body unreadable ({host})",
                    )
                try:
                    await upstream.aclose()
                except Exception:
                    pass
                if attempt > OPENAI_429_MAX_RETRIES:
                    return _openai_error(provider, 429, raw, upstream_headers)
                wait = _openai_429_wait_s(upstream_headers, attempt)
                if waited + wait > OPENAI_429_MAX_WAIT_S:
                    return _openai_error(provider, 429, raw, upstream_headers)
                logger.info(
                    "gateway %s retry status=%s provider=%s attempt=%s",
                    provider,
                    upstream.status_code,
                    provider,
                    attempt,
                )
                await sleep(wait)
                waited += wait
            if upstream.status_code >= 400:
                status = upstream.status_code
                upstream_headers = upstream.headers
                try:
                    raw = await upstream.aread()
                except Exception:
                    try:
                        await upstream.aclose()
                    except Exception:
                        pass
                    return error_response(
                        502,
                        "api_error",
                        f"gateway: upstream error body unreadable ({host})",
                    )
                try:
                    await upstream.aclose()
                except Exception:
                    pass
                return _openai_error(provider, status, raw, upstream_headers)
            translator = StreamTranslator(requested_model)

            async def _openai_relay():
                try:
                    async for chunk in upstream.aiter_bytes():
                        out = translator.feed(chunk)
                        if out:
                            yield out
                except Exception:
                    tail = translator.error(f"gateway: {provider} stream interrupted")
                    if tail:
                        yield tail
                else:
                    tail = translator.finish()
                    if tail:
                        yield tail
                finally:
                    try:
                        await upstream.aclose()
                    except Exception:
                        pass

            return StreamingResponse(
                _openai_relay(),
                status_code=200,
                headers={
                    "content-type": "text/event-stream",
                    "cache-control": "no-cache",
                    "x-accel-buffering": "no",
                },
            )
        waited = 0.0
        attempt = 0
        while True:
            attempt += 1
            try:
                upstream = await client.post(url, headers=headers, json=openai_body)
            except httpx.TransportError as exc:
                return _upstream_failure(exc, host)
            except Exception:
                return error_response(502, "api_error", f"gateway: upstream unreachable ({host})")
            if upstream.status_code != 429:
                break
            if attempt > OPENAI_429_MAX_RETRIES:
                return _openai_error(
                    provider, upstream.status_code, upstream.content, upstream.headers
                )
            wait = _openai_429_wait_s(upstream.headers, attempt)
            if waited + wait > OPENAI_429_MAX_WAIT_S:
                return _openai_error(
                    provider, upstream.status_code, upstream.content, upstream.headers
                )
            logger.info(
                "gateway %s retry status=%s provider=%s attempt=%s",
                provider,
                upstream.status_code,
                provider,
                attempt,
            )
            await sleep(wait)
            waited += wait
        if upstream.status_code >= 400:
            return _openai_error(provider, upstream.status_code, upstream.content, upstream.headers)
        try:
            data = upstream.json()
        except Exception:
            return error_response(
                502, "api_error", f"gateway: invalid {provider} response ({host})"
            )
        if isinstance(data, dict) and "error" in data:
            mapped = openai_error_to_anthropic(502, upstream.content)
            return JSONResponse(status_code=502, content=mapped)
        return JSONResponse(status_code=200, content=openai_to_anthropic(data, requested_model))

    @router.post("/v1/messages")
    async def gateway_messages(request: Request):
        denied = _preflight(request)
        if denied is not None:
            return denied
        try:
            body = await request.json()
        except Exception:
            return error_response(400, "invalid_request_error", "gateway: invalid JSON body")
        if not isinstance(body, dict):
            return error_response(400, "invalid_request_error", "gateway: invalid JSON body")
        model_id = body.get("model", "")
        if not isinstance(model_id, str) or not model_id:
            return error_response(400, "invalid_request_error", "gateway: missing model")
        # The pace snapshot never gates: Go itself refuses when the
        # allowance is really spent, and its answer passes through unchanged.
        # Resolve the OpenAI-upstream keys lazily at request time, once, then
        # cached: configured value (build-time) > env *_API_KEY > credential
        # db row (``integration_id`` 'opencode' for Zen, 'nvidia' for
        # Nvidia, ``AND active = 1``). Never logged.
        zen_configured = tables.zen_key if isinstance(tables.zen_key, str) else ""
        effective_zen_key = zen_configured or await read_zen_key(db_path)
        nvidia_configured = tables.nvidia_key if isinstance(tables.nvidia_key, str) else ""
        effective_nvidia_key = nvidia_configured or await read_nvidia_key(db_path)
        keyed = RouteTables(
            go=tables.go,
            zen=tables.zen,
            nvidia=tables.nvidia,
            zen_key=effective_zen_key or "",
            nvidia_key=effective_nvidia_key or "",
        )
        candidates, plan_error = plan_route(model_id, keyed)
        if plan_error is not None:
            # Pre-route refusals name no provider or upstream.
            headers = dict(plan_error.headers or {})
            headers["x-frood-route"] = "none"
            return error_response(
                plan_error.status,
                plan_error.kind,
                plan_error.message,
                headers=headers,
            )
        # Strict: exactly one candidate, served as named, never substituted.
        provider, candidate_upstream = candidates[0]
        stream = body.get("stream") is True
        session_id = derive_session_id(body, request.headers.get("x-claude-code-session-id"))
        client = _get_client()
        if provider == "go":
            go_key = await _read_go_key()
            if not go_key:
                return error_response(
                    503,
                    "api_error",
                    "gateway: no OpenCode Go key",
                    headers={"x-frood-route": "none"},
                )
            out_body = dict(body)
            out_body["model"] = candidate_upstream
            response = await _attempt_go(
                candidate_upstream,
                out_body,
                _upstream_headers(request, go_key, session_id),
                base_url + "/messages",
                stream,
                client,
            )
        elif provider == "zen":
            zen_key = effective_zen_key or ""
            if not zen_key:  # Defensive: plan_route already refused keyless Zen.
                return error_response(
                    503, "api_error", "gateway: no ZEN_API_KEY", headers={"x-frood-route": "none"}
                )
            response = await _attempt_openai(
                "zen", zen_base, model_id, candidate_upstream, body, stream, client, zen_key
            )
        else:
            nvidia_key = effective_nvidia_key or ""
            if not nvidia_key:  # Defensive: plan_route already refused keyless Nvidia.
                return error_response(
                    503,
                    "api_error",
                    "gateway: no NVIDIA_API_KEY",
                    headers={"x-frood-route": "none"},
                )
            response = await _attempt_openai(
                "nvidia",
                nvidia_base,
                model_id,
                candidate_upstream,
                body,
                stream,
                client,
                nvidia_key,
            )
        return _with_route(response, provider, candidate_upstream)

    @router.post("/v1/messages/count_tokens")
    async def gateway_count_tokens(request: Request):
        denied = _preflight(request)
        if denied is not None:
            return denied
        return error_response(404, "not_found_error", "gateway: count_tokens is not supported")

    @router.get("/v1/models")
    async def gateway_models(request: Request):
        denied = _preflight(request)
        if denied is not None:
            return denied
        # Dynamic provider discovery: fetch each connected provider's full model
        # catalog from its API, so CC's /model picker shows every model OpenCode
        # can serve — not just a hardcoded subset. Falls back to the DEFAULT_*
        # lists when a provider API is unreachable. Route tables are updated so
        # discovered models are routable (plan_route can find them).
        listed: list[str] = []
        names: dict[str, str] = {}

        def _add_models(provider: str, model_ids: list[str], table: dict, prefix: str, label: str):
            # Store just the upstream model id; build_route_view adds the
            # provider prefix when rendering /gw/v1/routes.
            for model_id in model_ids:
                if model_id not in listed:
                    listed.append(model_id)
                    names[model_id] = model_id
                    table[model_id] = model_id
            for mid in model_ids:
                alias = f"{prefix}{mid}"
                if alias not in listed:
                    listed.append(alias)
                    names[alias] = f"{label} {mid}"
                    table[alias] = mid

        # --- Go (fail-closed: only list/fetch when routed_models is non-empty) ---
        go_key = await _read_go_key()
        if go_key and routed_models:
            go_models = await _fetch_go_models(go_key)
            _add_models("go", go_models, tables.go, GO_PICKER_PREFIX, "Go")

        # --- Zen (fail-closed: only list/fetch when zen_routed is non-empty) ---
        zen_effective = tables.zen_key if isinstance(tables.zen_key, str) else ""
        if not zen_effective:
            zen_effective = await read_zen_key(db_path) or ""
        if zen_effective and zen_routed:
            zen_models = await _fetch_zen_models(zen_effective)
            _add_models("zen", zen_models, tables.zen, ZEN_PICKER_PREFIX, "Zen")

        # --- Nvidia (fail-closed: only list/fetch when nvidia_routed is non-empty) ---
        nvidia_effective = tables.nvidia_key if isinstance(tables.nvidia_key, str) else ""
        if not nvidia_effective:
            nvidia_effective = await read_nvidia_key(db_path) or ""
        if nvidia_effective and nvidia_routed:
            nvidia_models = await _fetch_nvidia_models(nvidia_effective)
            _add_models("nvidia", nvidia_models, tables.nvidia, NVIDIA_PICKER_PREFIX, "Nvidia")
        data = [
            {
                "type": "model",
                "id": model_id,
                "display_name": names.get(model_id, model_id),
                "created_at": "1970-01-01T00:00:00Z",
            }
            for model_id in listed
        ]
        content: dict[str, object] = {
            "data": data,
            "has_more": False,
            "first_id": listed[0] if listed else None,
            "last_id": listed[-1] if listed else None,
        }
        return JSONResponse(status_code=200, content=content)

    @router.get("/v1/routes")
    async def gateway_routes(request: Request):
        denied = _preflight(request)
        if denied is not None:
            return denied
        go_state = await asyncio.to_thread(read_go_state, usage_path, pace_max, time.time())
        zen_effective = tables.zen_key if isinstance(tables.zen_key, str) else ""
        if not zen_effective:
            zen_effective = await read_zen_key(db_path) or ""
        nvidia_effective = tables.nvidia_key if isinstance(tables.nvidia_key, str) else ""
        if not nvidia_effective:
            nvidia_effective = await read_nvidia_key(db_path) or ""
        keyed = RouteTables(
            go=tables.go,
            zen=tables.zen,
            nvidia=tables.nvidia,
            zen_key=zen_effective,
            nvidia_key=nvidia_effective,
        )
        # The table only: no keys, no tokens, no other secrets.
        return JSONResponse(
            status_code=200,
            content={"go_state": go_state, "routes": build_route_view(keyed)},
        )

    return router
