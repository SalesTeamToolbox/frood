# Changelog — Frood

## [Unreleased] — Gateway, orchestrator streams and a docs refresh

### Added
- **Claude Code gateway** (`/gw`): strict per-provider routing over OpenCode Go, Zen and NVIDIA, typed SSE translation, and `frood-cc-launcher.py` modes `all`, `go`, `zen`, `nvidia`, `cc`, `status`, `handover`. See `docs/gateway.md`.
- **Vision delegation** for text-only models (off by default, `VISION_DELEGATION_ENABLED`), and the `frood-vision` OpenCode plugin.
- **Tray app** (`frood_desktop.py`) and persistence of provider keys from the environment into `.env`.
- **Orchestrator**: repo-scoped streams, the desk daemon (notices, escalation digest, orphan notices, `status.json`), `/frood-ticket`, nested sessions, the batched train (`train-batch.mjs`), router and pool health, Claude and Go pace models, and a `/frood-learn` sweep. See `orchestrator/README.md`.
- **Budget guardrails**: one senior pass per ticket, Sonnet for Mandate sessions, Haiku for EGM reviewers, a context-size guard, and a pace gate for subagents.
- **Experimental**: VS Code Copilot runner over the Agent Host Protocol (milestone 1: transport, host selection, runner CLI).
- **Workstation guards** (Linux): priority guard, box-wide suite lock, worker slot caps.
- **Codex as a first-class harness**: `bash setup.sh` writes `.codex/config.toml` and `.codex/hooks.json`; hooks
  understand Codex payloads (`apply_patch` edits, no `CLAUDE_PROJECT_DIR`); Stop hooks learn from Claude Code and Codex
  transcripts via `hook_compat.load_session`; Codex sessions get a peer-mail id; native Codex stream leases, board
  ticket ownership and review evidence; `oc-worker` commits for sandboxed Codex writers.
- **Subscription-first routing**: Codex writes and Claude Code reviews first (crossed when Claude Code wrote it), with
  OpenCode Go → Zen free → NVIDIA as the fallback; per-run (`ORCH_POOL_PROFILE`) and per-stream (`handoff.mjs pool`)
  pool profiles.
- **Desk housekeeping**: zombie-ticket sweep, least-recently-tried start queue with backoff, escalation ledger pruning,
  and `handoff.mjs tombstone` for streams that are already gone.
- **Auto-train** (opt-in, `"auto_train": true` in the repo adapter): the desk starts `train-batch.mjs` for signed,
  ready tickets; `daemon auto-train --pause|--resume <repo>` and `ORCH_AUTO_TRAIN=0` stop it. Unanswered sign-offs
  get up to four reminders (`ORCH_SIGNOFF_REPAGE_H`, default 3 hours apart).
- **Test isolation**: orchestrator tests run in a sandbox home through every entry point, `ops/train.sh` included, and
  the desk refuses to write real state from a test run. The hourly `/tmp` sweep covers the orchestrator's temp folders.
- **Board**: sign-off eligibility comes from critic bake-off evidence (`orchestrator/bakeoffs.json`) instead of price or
  name; per-repo `test_suffixes` for blast-radius tests; worker fences for `branch-switched` and `done-uncommitted`.
- **Models**: Qwen4 agents on NVIDIA (`worker-qwen4-free`, `critic-qwen4-free`, `scout-qwen4-free`, vision-capable) and
  the opt-in Kaggle box (`worker-kaggle`, `critic-kaggle`).

### Changed
- **Desk notices go to the repo's orchestrator session**, not the desktop; they wait if no session is live. Restore
  popups with `ORCH_DESKTOP_NOTIFY=1` or `settings.mjs set desk_desktop_notify true`.
- A ticket waiting for its owner blocks as stale after `awaiting_owner_hours` (72 by default), not two missed sweeps.
- Tickets waiting their turn no longer page the owner; a sign-off for an older commit no longer counts as finished;
  resumed workers stay attached to their ticket; process identity survives laptop suspends.
- Docs corrected to match the code: the MCP server registers 6 tools and serves 27 skills as prompts (earlier docs said 41-59 tools and 43-46 skills); five direct providers rather than nine; Opus 5.5 is vision-capable, so no vision helper is needed for a Claude orchestrator.
- `CONTRIBUTING.md` and `ROADMAP.md` rewritten to describe what exists.
- Gateway: chat-completions tool passthrough routes through `provider_for_model` (an `opencode-go/*` id no longer goes
  to NVIDIA), vision delegation writes one description per image, and the launcher no longer sets
  `CLAUDE_CODE_MAX_CONTEXT_TOKENS`.
- An expired Claude Code login is booked as an auth failure, not a usage limit, so it no longer holds every Claude role
  down for an hour.

## [v1.1.0] — Skills Migration & Orchestrator Integration

### Skills Audit & Cleanup
- **Archived 20 obsolete skills** (moved to `skills/archive/`):
  - Redundant with native harnesses (CC/OC): `git-workflow`, `github`, `ci-cd`, `docker-deploy`, `server-management`, `deployment`, `cms-deploy`, `wordpress`, `email-marketing`, `email-writing`, `social-media`, `seo`, `weather`
  - Replaced by Orchestrator: `project-planning`, `qa-team`, `code-review`, `testing`, `release-notes`, `standup-report`, `dependency-management`, `n8n-automation`
- **Condensed 6 overlapping skills to reference checklists** (`skills/reference/`):
  - `debugging` → `debugging-checklist.md`
  - `refactoring` → `refactoring-checklist.md`
  - `security-audit` → `security-audit-checklist.md`
  - `performance` → `performance-checklist.md`
  - `data-analysis` → `data-analysis-checklist.md`
  - `documentation` → `documentation-checklist.md`
- **Retained 28 active skills** (14 domain + 14 infra):
  - Domain: `api-design`, `app-builder`, `app-tester`, `database-migration`, `design-review`, `monitoring`, `research`, `strategy-analysis`, `competitive-analysis`, `content-writing`, `presentation`, `project-interview`
  - Infra: `add-tool`, `add-provider`, `add-pitfall`, `test-coverage`, `deploy`, `prod-check`, `skill-creator`, `brand-guidelines`, `browser-load-test`, `cowork`, `platform-identity`, `geo`, `n8n-automation`, `memory`

### Technical Changes
- **SkillLoader** updated with `include_archived` parameter (default `False`)
- **mcp_server.py** explicitly passes `include_archived=False`
- **Frood MCP** now exposes 33 skills (down from 54)
- **Orchestrator `/orchestrator-learn` command** created with Frood integration
- **Orchestrator project** configured with Frood MCP, memory hooks, and project memory

### Migration Path
- Archived skills available in `skills/archive/` for reference
- Reference checklists in `skills/reference/` for condensed patterns
- No breaking changes — archived skills loadable via `SkillLoader(..., include_archived=True)`

## [v1.0.0] — Public release

Frood v1.0.0 is the first public release of the Frood intelligence layer — an AI agent platform that operates across 9 LLM providers with tiered routing (L1 workhorse → free fallback → L2 premium), per-agent model configuration, and graceful degradation so no single provider outage stops your agents.

### What's included

- **Tiered provider routing** — L1 workhorse → free-tier fallback (Zen / NVIDIA) → L2 premium (Claude / GPT-4o). Missing API keys never crash Frood.
- **Semantic memory** — ONNX embeddings with Qdrant vector search (falls back to local JSON). Memories surface before the model thinks.
- **Tool effectiveness & learning** — Every invocation tracked; structured learnings extracted, quarantined, validated, then proactively injected into future sessions.
- **48 MCP tools** — memory, context, code intel, security, browser automation, n8n, vision, content, orchestration.
- **46 built-in skills** — development, DevOps, content, analysis, marketing, meta.
- **8-layer security** — sandbox, command filter, approval gate, rate limiter, URL policy, browser-gateway token, spending tracker, login rate limiting.
- **Web dashboard** (FastAPI + WebSocket) — auth, setup wizard, settings, API keys, provider status, tools/skills, reports, activity, agent apps.
- **HTTP API + MCP server** — OpenAI/Anthropic-compatible LLM proxy, health, memory, effectiveness, settings, agent apps platform.
- **CLI setup** — wire Frood MCP into Claude Code and OpenCode (`python frood.py cli-setup ...`).
- **Docker** — `python:3.12-slim` image, non-root user, health check on `/api/health`.

### Install

See `ops/install-from-zero.md` (clone → venv → install-dev → lint → test → docker build) or `docs/frood-st/docs/installation.md`.

### Backward compatible

Users without new API keys keep existing routing. Graceful degradation: Redis, Qdrant, and MCP are optional — handle absence, never crash.
