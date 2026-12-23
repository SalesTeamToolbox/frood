# docs/ATLAS.md — Frood checked map

Screen → route → handler → outcome-function map for Frood.

This is reference documentation infrastructure (M6). It is checked by
`tests/test_atlas.py`, which resolves every route, handler, sibling-trap, and
topic-file reference below. A handler rename must be reflected in the same
commit's `docs/ATLAS.md` — a renamed symbol without a same-commit map update is
a critic major.

Each section is one route group:

```
### <route>
handler: <function>
decides: <outcome>
sibling traps: <related routes>
topic: docs/atlas/<topic>.md   # optional
```

## Auth

### /api/login
handler: dashboard.server.create_app.login
decides: session created or rejected (401/429 on bad credentials or rate limit)
sibling traps: /api/logout, /api/setup/status, /api/setup/complete
topic: docs/atlas/routes.md

### /api/logout
handler: dashboard.server.create_app.logout
decides: auth cookie cleared
sibling traps: /api/login, /api/settings/password
topic: docs/atlas/routes.md

### /api/settings/password
handler: dashboard.server.create_app.change_password
decides: password changed or rejected (wrong current password / too short)
sibling traps: /api/login, /api/logout
topic: docs/atlas/routes.md

## Setup

### /api/setup/status
handler: dashboard.server.create_app.setup_status
decides: first-run setup needed yes/no
sibling traps: /api/setup/complete, /api/login
topic: docs/atlas/routes.md

### /api/setup/complete
handler: dashboard.server.create_app.setup_complete
decides: setup completed and JWT issued, or rejected (already configured)
sibling traps: /api/setup/status, /api/login
topic: docs/atlas/routes.md

## Health

### /health
handler: dashboard.server.create_app.health_check
decides: liveness status (ok)
sibling traps: /api/health, /api/setup/status
topic: docs/atlas/routes.md

### /api/health
handler: dashboard.server.create_app.health_detail
decides: detailed metrics (task/websocket counts) for authenticated users
sibling traps: /health, /api/setup/status
topic: docs/atlas/routes.md

## Memory

### /api/memory/search
handler: dashboard.server.create_app.memory_search
decides: search results (semantic Qdrant or keyword MEMORY.md fallback)
sibling traps: /api/memory/stats, /api/learnings/retrieve, /api/knowledge/learn
topic: docs/atlas/routes.md

### /api/memory/stats
handler: dashboard.server.create_app.memory_stats
decides: 24h memory pipeline activity counters
sibling traps: /api/memory/search, /api/activity
topic: docs/atlas/routes.md

### /api/knowledge/learn
handler: dashboard.server.create_app.extract_knowledge
decides: structured learnings extracted from session context (or empty list)
sibling traps: /api/learnings/retrieve, /api/memory/search, /api/effectiveness/learn
topic: docs/atlas/routes.md

### /api/learnings/retrieve
handler: dashboard.server.create_app.retrieve_learnings
decides: non-quarantined past learnings filtered by task type and score gate
sibling traps: /api/knowledge/learn, /api/memory/search, /api/recommendations/retrieve
topic: docs/atlas/routes.md

### /api/consolidate/trigger
handler: dashboard.server.create_app.trigger_consolidation
decides: memory dedup consolidation run stats (or Qdrant unavailable)
sibling traps: /api/memory/stats, /api/settings/memory/{collection}
topic: docs/atlas/routes.md

## Effectiveness & recommendations

### /api/effectiveness/record
handler: dashboard.server.create_app.record_effectiveness
decides: tool invocation recorded for MCP tool tracking
sibling traps: /api/effectiveness/stats, /api/recommendations/retrieve
topic: docs/atlas/routes.md

### /api/effectiveness/stats
handler: dashboard.server.create_app.effectiveness_stats
decides: aggregated effectiveness statistics per tool/task type
sibling traps: /api/effectiveness/record, /api/recommendations/retrieve
topic: docs/atlas/routes.md

### /api/effectiveness/learn
handler: dashboard.server.create_app.record_learning
decides: learning persisted to HISTORY.md with quarantine fields
sibling traps: /api/learnings/retrieve, /api/knowledge/learn, /api/effectiveness/record
topic: docs/atlas/routes.md

### /api/recommendations/retrieve
handler: dashboard.server.create_app.retrieve_recommendations
decides: top-N tool recommendations for a task type
sibling traps: /api/effectiveness/stats, /api/learnings/retrieve
topic: docs/atlas/routes.md

## LLM proxy

### /llm/chat/completions
handler: dashboard.server.create_app.llm_chat_completions
decides: chat completion text (capability-ranked provider routing / passthrough; the tools passthrough sends `opencode-go/*` ids to the Go base URL via provider_for_model and other slash ids to NVIDIA; the NVIDIA default model id is core.config.NVIDIA_DEFAULT_MODEL) (gateway token required: 401 without a valid bearer or x-api-key, 503 when FROOD_GATEWAY_TOKEN is empty)
sibling traps: /llm/v1/messages, /v1/messages, /llm/models, /llm/config
topic: docs/atlas/routes.md

### /llm/v1/chat/completions
handler: dashboard.server.create_app.llm_chat_completions
decides: chat completion text (same handler as /llm/chat/completions) (gateway token required: 401 without a valid bearer or x-api-key, 503 when FROOD_GATEWAY_TOKEN is empty)
sibling traps: /llm/chat/completions, /llm/v1/messages, /llm/models
topic: docs/atlas/routes.md

### /llm/v1/messages
handler: dashboard.server.create_app.llm_messages
decides: Anthropic-compatible message response (gateway token required: 401 without a valid bearer or x-api-key, 503 when FROOD_GATEWAY_TOKEN is empty)
sibling traps: /llm/chat/completions, /v1/messages, /llm/models
topic: docs/atlas/routes.md

### /v1/messages
handler: dashboard.server.create_app.anthropic_sdk_proxy
decides: Anthropic SDK-compatible message response, root proxy path (gateway token required: 401 without a valid bearer or x-api-key, 503 when FROOD_GATEWAY_TOKEN is empty)
sibling traps: /llm/v1/messages, /llm/chat/completions, /llm/models
topic: docs/atlas/routes.md

### /llm/models
handler: dashboard.server.create_app.llm_models
decides: available model list enumerated from PROVIDER_MODELS (gateway token required: 401 without a valid bearer or x-api-key, 503 when FROOD_GATEWAY_TOKEN is empty)
sibling traps: /llm/chat/completions, /llm/config, /llm/embeddings
topic: docs/atlas/routes.md

### /llm/v1/models
handler: dashboard.server.create_app.llm_models
decides: available model list, same handler as /llm/models (gateway token required: 401 without a valid bearer or x-api-key, 503 when FROOD_GATEWAY_TOKEN is empty)
sibling traps: /llm/models, /llm/chat/completions
topic: docs/atlas/routes.md

### /llm/embeddings
handler: dashboard.server.create_app.llm_embeddings
decides: OpenAI-compatible embeddings vector (NVIDIA or OpenAI passthrough) (gateway token required: 401 without a valid bearer or x-api-key, 503 when FROOD_GATEWAY_TOKEN is empty)
sibling traps: /llm/models, /llm/chat/completions
topic: docs/atlas/routes.md

### /llm/v1/embeddings
handler: dashboard.server.create_app.llm_embeddings
decides: embeddings vector (same handler as /llm/embeddings) (gateway token required: 401 without a valid bearer or x-api-key, 503 when FROOD_GATEWAY_TOKEN is empty)
sibling traps: /llm/embeddings, /llm/models
topic: docs/atlas/routes.md

### /llm/config
handler: dashboard.server.create_app.llm_config
decides: LLM proxy configuration (endpoint, default model, available models) (gateway token required: 401 without a valid bearer or x-api-key, 503 when FROOD_GATEWAY_TOKEN is empty)
sibling traps: /llm/models, /llm/chat/completions
topic: docs/atlas/routes.md

### gateway vision delegation
handler: dashboard.server.create_app.llm_chat_completions + dashboard.server.preprocess_vision_messages; core/model_capabilities.py find_vision_model
decides: vision auto-delegation for the three LLM proxy routes: images in the current turn (the latest user message plus messages after it, including images nested in tool_result blocks and OpenAI tool-role messages) are described by a vision model and replaced by a text placeholder, then the original model/tools/stream/history request proceeds byte-for-byte (a chat-completions request with no messages key is never given one); delegation is off by default (settings.vision_delegation_enabled) and only providers named in settings.vision_delegation_providers are used; vision-capable models pass through with zero outbound calls, unknown models (o1/o3/unregistered) are not vision-capable and follow the allowlist path (provider None or not allowlisted => "delegation not allowed" placeholder, zero calls); earlier-turn images are placeholdered, identical bytes are cached per vision model, and upstream failures are cached briefly; no image, key, prompt or description beyond a length is logged
sibling traps: /llm/v1/messages, /v1/messages, /llm/chat/completions
topic: docs/atlas/routes.md

## Claude Code gateway (/gw strict per-provider routing over Go, Zen and Nvidia)

### /gw/v1/messages
handler: dashboard.gateway.build_gateway_router
decides: requested id -> its single provider via dashboard.gateway.plan_route (strict: never substituted, never pre-refused; pace via dashboard.gateway.read_go_state is informational only; missing keys refuse 503; claude-id block and loopback gates via dashboard.gateway.check_gateway_auth) or refused; Zen/Nvidia legs _attempt_openai translate Anthropic -> OpenAI through dashboard/gateway_translate.py, waiting-and-retrying on 429 (<=3 retries, <=30 s)
sibling traps: /gw/v1/routes, /gw/v1/models, /gw/v1/messages/count_tokens, /llm/v1/messages, /v1/messages
topic: docs/atlas/routes.md

### /gw/v1/models
handler: dashboard.gateway.build_gateway_router
decides: routed ids per provider with keys only (bare ids plus go-claude/, zen-claude/, nv-claude/ picker aliases; dynamic provider discovery from dashboard.gateway.read_go_key, dashboard.gateway.read_zen_key, dashboard.gateway.read_nvidia_key), same auth as /gw/v1/messages
sibling traps: /gw/v1/messages, /gw/v1/routes, /gw/v1/messages/count_tokens, /llm/v1/messages, /v1/messages
topic: docs/atlas/routes.md

### /gw/v1/routes
handler: dashboard.gateway.build_gateway_router
decides: static route table for GET /gw/v1/routes built by dashboard.gateway.build_route_view: model_id -> [provider:upstream] (strict single provider; Go wins overlaps, then Zen; provider sections appear only with keys); the table itself carries no secrets and no go_state — the response envelope returns `go_state` alongside `routes`
sibling traps: /gw/v1/messages, /gw/v1/models, /gw/v1/messages/count_tokens, /llm/v1/messages, /v1/messages
topic: docs/atlas/routes.md

### /gw/v1/messages/count_tokens
handler: dashboard.gateway.build_gateway_router
decides: POST /gw/v1/messages/count_tokens — gateway_count_tokens; refused with 404 "count_tokens is not supported" (not implemented)
sibling traps: /gw/v1/messages, /gw/v1/models, /gw/v1/routes, /llm/v1/messages, /v1/messages
topic: docs/atlas/routes.md

## Providers

### /api/providers
handler: dashboard.server.create_app.list_providers
decides: provider registry note (removed in v2.0 MCP pivot)
sibling traps: /api/settings/provider-status, /api/models/health
topic: docs/atlas/routes.md

### /api/settings/provider-status
handler: dashboard.server.create_app.get_provider_status
decides: live connectivity status per configured LLM provider
sibling traps: /api/providers, /api/models/health, /api/settings/openrouter-status
topic: docs/atlas/routes.md

### /api/cc/pace
handler: dashboard.server.create_app.get_cc_pace
decides: read-only Claude Code subscription pace (state, weekly/projected/5-hour %) via core.cc_pace.read_pace; admin only
sibling traps: /api/settings/provider-status
topic: docs/atlas/routes.md

### /api/models/health
handler: dashboard.server.create_app.get_model_health
decides: model health check results and provider health summary
sibling traps: /api/settings/provider-status, /api/providers
topic: docs/atlas/routes.md

### /api/models/health-check
handler: dashboard.server.create_app.trigger_health_check
decides: stub — model catalog removed in v3.0
sibling traps: /api/models/health, /api/settings/provider-status
topic: docs/atlas/routes.md

## Tools & skills

### /api/tools
handler: dashboard.server.create_app.list_tools
decides: enabled/disabled tool list
sibling traps: /api/tools/{name}, /api/skills
topic: docs/atlas/routes.md

### /api/tools/{name}
handler: dashboard.server.create_app.toggle_tool
decides: tool enabled or disabled (admin only)
sibling traps: /api/tools, /api/skills/{name}
topic: docs/atlas/routes.md

### /api/skills
handler: dashboard.server.create_app.list_skills
decides: skill list with enabled state
sibling traps: /api/skills/{name}, /api/tools
topic: docs/atlas/routes.md

### /api/skills/{name}
handler: dashboard.server.create_app.toggle_skill
decides: skill enabled or disabled (admin only)
sibling traps: /api/skills, /api/tools/{name}
topic: docs/atlas/routes.md

## CLI setup

### /api/cli-setup/detect
handler: dashboard.server.create_app.cli_setup_detect
decides: installed CLIs + current wiring state report
sibling traps: /api/cli-setup/wire
topic: docs/atlas/routes.md

### /api/cli-setup/wire
handler: dashboard.server.create_app.cli_setup_wire
decides: named CLI wired or unwired
sibling traps: /api/cli-setup/detect
topic: docs/atlas/routes.md

## Settings

### /api/settings/keys
handler: dashboard.server.create_app.get_api_keys
decides: masked configurable API keys (GET) / keys updated (PUT)
sibling traps: /api/settings/env, /api/settings/provider-status
topic: docs/atlas/routes.md

### /api/settings/env
handler: dashboard.server.create_app.get_env_settings / update_env_settings
decides: editable .env settings read or hot-reloaded
sibling traps: /api/settings/keys, /api/settings/storage
topic: docs/atlas/routes.md

### /api/settings/storage
handler: dashboard.server.create_app.get_storage_status
decides: active storage backend mode and live connectivity
sibling traps: /api/settings/storage/install-packages, /api/settings/memory/{collection}
topic: docs/atlas/routes.md

### /api/settings/storage/install-packages
handler: dashboard.server.create_app.install_storage_packages
decides: missing storage packages installed (or already installed)
sibling traps: /api/settings/storage
topic: docs/atlas/routes.md

### /api/settings/memory/{collection}
handler: dashboard.server.create_app.purge_memory_collection
decides: Qdrant memory collection purged (irreversible)
sibling traps: /api/settings/storage, /api/consolidate/trigger
topic: docs/atlas/routes.md

### /api/settings/probe-models
handler: dashboard.server.create_app.probe_models_endpoint
decides: provider refresh counts per configured provider
sibling traps: /api/settings/provider-status, /api/models/health
topic: docs/atlas/routes.md

### /api/settings/openrouter-status
handler: dashboard.server.create_app.get_openrouter_status
decides: OpenRouter routing policy and account info
sibling traps: /api/settings/provider-status, /api/settings/keys
topic: docs/atlas/routes.md

### /api/settings/rlm-status
handler: dashboard.server.create_app.get_rlm_status
decides: RLM status note (removed in v2.0 MCP pivot)
sibling traps: /api/settings/provider-status
topic: docs/atlas/routes.md

## Notifications & telemetry

### /api/notifications/config
handler: dashboard.server.create_app.get_notification_config
decides: webhook URLs, events, and email recipients
sibling traps: /api/reports, /api/stats/tokens
topic: docs/atlas/routes.md

### /api/reports
handler: dashboard.server.create_app.get_reports
decides: aggregate analytics data for the Reports page
sibling traps: /api/stats/tokens, /api/activity, /api/notifications/config
topic: docs/atlas/routes.md

### /api/stats/tokens
handler: dashboard.server.create_app.get_token_stats
decides: aggregate token usage totals (currently all zero; no stats source is wired)
sibling traps: /api/reports, /api/notifications/config
topic: docs/atlas/routes.md

### /api/activity
handler: dashboard.server.create_app.get_activity
decides: recent intelligence events (last 200, newest first)
sibling traps: /api/reports, /api/memory/stats
topic: docs/atlas/routes.md

## Apps Platform

### /api/apps
handler: dashboard.server.create_app.list_apps (GET) / create_user_app (POST)
decides: app list (GET) or new app created (POST)
sibling traps: /api/apps/{app_id}*, /apps/{slug}*
topic: docs/atlas/routes.md

### /api/apps/{app_id}
handler: dashboard.server.create_app.get_app
decides: app details or 404
sibling traps: /api/apps, /api/apps/{app_id}/start
topic: docs/atlas/routes.md

### /api/apps/{app_id}/start
handler: dashboard.server.create_app.start_app
decides: app started (url + port) or error
sibling traps: /api/apps/{app_id}/stop, /api/apps/{app_id}/restart
topic: docs/atlas/routes.md

### /api/apps/{app_id}/stop
handler: dashboard.server.create_app.stop_app
decides: app stopped or error
sibling traps: /api/apps/{app_id}/start, /api/apps/{app_id}/restart
topic: docs/atlas/routes.md

### /api/apps/{app_id}/restart
handler: dashboard.server.create_app.restart_app
decides: app restarted (url) or error
sibling traps: /api/apps/{app_id}/start, /api/apps/{app_id}/stop
topic: docs/atlas/routes.md

### /api/apps/{app_id} (DELETE)
handler: dashboard.server.create_app.delete_app
decides: app permanently deleted or error
sibling traps: /api/apps/{app_id}, /api/apps
topic: docs/atlas/routes.md

### /api/apps/{app_id}/logs
handler: dashboard.server.create_app.get_app_logs
decides: app log output
sibling traps: /api/apps/{app_id}/health, /api/apps/{app_id}
topic: docs/atlas/routes.md

### /api/apps/{app_id}/health
handler: dashboard.server.create_app.app_health
decides: app health check result
sibling traps: /api/apps/{app_id}/logs, /api/apps/{app_id}
topic: docs/atlas/routes.md

### /api/apps/{app_id}/update
handler: dashboard.server.create_app.update_app
decides: 410 — task queue removed in v3.0
sibling traps: /api/apps/{app_id}/settings, /api/apps/{app_id}
topic: docs/atlas/routes.md

### /api/apps/{app_id}/settings
handler: dashboard.server.create_app.update_app_settings
decides: app mode/auth/visibility updated or 404/400
sibling traps: /api/apps/{app_id}/update, /api/apps/{app_id}
topic: docs/atlas/routes.md

### /apps/{slug}/{path:path}
handler: dashboard.server.create_app.proxy_app_with_path
decides: request proxied to running app's local port (or 404/502/503)
sibling traps: /apps/{slug}/, /apps/{slug}, /api/apps/{app_id}
topic: docs/atlas/routes.md

### /apps/{slug}/
handler: dashboard.server.create_app.proxy_app_root
decides: app root (index.html) served or proxied
sibling traps: /apps/{slug}, /apps/{slug}/{path:path}
topic: docs/atlas/routes.md

### /apps/{slug}
handler: dashboard.server.create_app.proxy_app_redirect
decides: redirect to trailing slash
sibling traps: /apps/{slug}/, /apps/{slug}/{path:path}
topic: docs/atlas/routes.md

## WebSocket

### /ws
handler: dashboard.server.create_app.websocket_endpoint
decides: authenticated real-time event broadcast (token-gated)
sibling traps: /api/activity, /api/login
topic: docs/atlas/routes.md

## Orchestrator (CLI tools, not routes)

### orchestrator parallel dispatch
handler: orchestrator/bin/dispatch.mjs (plan: independence check, cap: concurrency limit); orchestrator/bin/board.mjs session (assignment.session); orchestrator/bin/desk.mjs status (ticketSessions)
decides: which board tickets may run in their own sessions at once (both edit a file, one edits a file the other's blast-radius caller names, or `depends:` means serial; two callers of the same file do not — dispatch.mjs overlapOf/fileSetsOf), which are held (in flight, or queue priority: an older queued EGM-cleared ticket within adapter `queue_priority_hours`, default 48), and whether the build cap leaves room — build cap may be `auto` (slots.mjs); the train cap counts live train markers (`.opencode/board/trains/<ticket>.json`, held by `ops/train.sh` from before lint until every exit), not `ready` tickets, so several `ready` tickets depart one after another — exact shared files named in adapter `merge_friendly` (default `docs/ATLAS.md`) never serialise when both tickets name the exact file, and a blast-radius test outside the ticket's scope is run-only and does not count
trap: merge-friendly skips only the edit-vs-edit check; a glob or directory scope over the file (e.g. `docs/**`, `docs`) and a caller naming it still conflict; a textual merge conflict stops the merge (keep both sections, re-run gates); gates run on the ticket branch, not the merged tree, so a semantic clash between two atlas edits shows on the next ticket's atlas test

### Native Codex ownership and review

handler: orchestrator/bin/handoff.mjs, orchestrator/bin/board.mjs, orchestrator/bin/codex-evidence.mjs
decides: the coordinator claims the existing ticket stream first, then the ticket. Run from the board repo with ticket ID `id` and absolute ticket worktree `wt`. The local Codex app-server verifies the coordinator thread and repository. A desktop session alone grants no ownership. Use the same `--by codex --session "$owner"` for stream updates and release. Release before transferring. A liveness sweep cannot release a native claim.

```sh
owner="$CODEX_THREAD_ID"
board=orchestrator/bin/board.mjs
node orchestrator/bin/handoff.mjs claim --stream "$id" --by codex --session "$owner"
node "$board" claim "$id" --owner "$owner" --harness codex --worktree "$wt"
```

After claim, spawn distinct direct child threads with roles `worker` then `critic`, each with one completed turn and one final answer. Start the report with `RESULT: DONE` and the findings with `VERDICT: APPROVED` or `VERDICT: CHANGES_REQUESTED` plus the required blast radius and token surface sections. End each answer with this exact compact line, substituting the ticket ID, actual role, canonical absolute paths and same 40-character lowercase HEAD.

```text
FROOD-CODEX {"ticket":"<id>","role":"<worker|critic>","repo":"<repo>","worktree":"<wt>","sha":"<sha>"}
```

Use the child UUIDs as `worker` and `critic`. Set `dir` to a fresh local report directory and `sha` to the reviewed commit.

```sh
node "$board" codex-receipt "$id" --owner "$owner" --role worker --session "$worker" --artifact "$dir/report.md" --out "$dir/worker.json"
node "$board" codex-receipt "$id" --owner "$owner" --role critic --session "$critic" --artifact "$dir/findings.md" --out "$dir/critic.json"
node "$board" round "$id" --owner "$owner" --reviewed-sha "$sha" \
  --worker-receipt "$dir/worker.json" --report "$dir/report.md" \
  --critic-receipt "$dir/critic.json" --findings "$dir/findings.md"
```

trap: Fresh review jobs may return identical findings after reopen. Recorded job IDs cannot be reused. The Claude startup hook skips Codex holds and Learn skips their unsupported transcripts. Child events require verified parent, role and current lease and never count as receipts. A round re-reads both jobs and checks the exported bytes and HEAD. Codex approval is advisory. Model metadata grants no signoff and native senior evidence is unsupported. Desk and dispatch hold tickets with a Codex lease, assignment or review (even a fenced review) for session handling. Aliased runs also check the ticket stream in its repo before board claim. Review history alone takes no build slot after release. Ready uses the actual checked-out branch (e.g. `codex/codex-board-handoff`) and refuses detached HEAD.

### ticket-start (one-command ticket start)

handler: orchestrator/bin/ticket-start.mjs
decides: whether a queued board ticket may start — reads `.opencode/board/tickets/<id>.json` (must be `queued` with EGM `approved`/`waived`, else exit 3 `HELD`), requires the stream (`handoff.mjs readStream`, else exit 2), runs `dispatch.mjs plan` (held/unknown → exit 3 `HELD <id> <reason>`) and `dispatch.mjs cap --kind build` (refused → exit 3 `HELD <id> cap`), then `git fetch origin <base branch>` (120 s) and `git worktree add <repo>/.claude/worktrees/<id> -b <branch_prefix><id> from origin/<base>`; symlinks `.venv` when present; claims the ticket via `board.mjs claim`; writes `ticket.json` (`driver: null`, desk-driven) in `dirname(mandate)` without overwriting different content (exit 4 `EXISTS`); launches `oc-worker --detach` and returns once the `queued` event is on the stream (60 s timeout). Prints `STARTED <id> <branch> <base_sha> <run dir>` (or `--json`).
trap: never overwrites an existing `ticket.json` with different content (exit 4 `EXISTS <id> <what>`, no change); on failure after worktree creation undoes only what this run created (worktree, branch, ticket.json, board claim) and exits 5 `FAILED <id> <step>: <why>`; `--dry-run` runs (a)-(b) and prints what (c)-(g) would do, changing nothing; exit 3 `HELD` means held/cap — do not wait in this session; every git/child call has a timeout and no shell string interpolation of ids.

### dispatch.mjs status + statusline segment
handler: orchestrator/bin/dispatch.mjs status (board tickets in active stages, live oc-worker runs from `~/.config/orchestrator/runs`, stream last-event ages from `~/.config/orchestrator/streams`); orchestrator/hooks/cross-harness-statusline.js (the `--line` segment on statusline line 2 and the `dispatch` key in `--json`)
decides: a single ≤120-char status line showing `building`/`ready` counts and live worker runs (dead pid or output past its idle limit marked `⚠`), computed in-process by importing `dispatch.mjs` — never spawning node; absent when no `.opencode/board/` is found. Contract: `--line` and `--json` are stable for a later desktop-app poller.

### status.mjs (one-command status, Run button)
handler: orchestrator/bin/status.mjs (status.mjs [ticket…] [--json])
decides: nothing — a read-only roll-up: `building` rows from `dispatch.mjs status` (in-process `statusData`), `held`
from `dispatch.mjs plan <ticket>` first lines (cut at 160 chars; no tickets named → the tickets of streams in state
pending/consumed whose board stage is queued), `streams` name/state/`next` (cut at 100 chars; done/parked omitted)
from `~/.config/orchestrator/streams/*.json` (honouring `ORCH_HOME`), `merged` from `git log --oneline --merges
origin/main` (last 5 subjects, cut at 100 chars, timeout 10 s), `claude` 5 h % / weekly % / resets-in / snapshot age
from the stored `cc-usage.mjs latest` snapshot (never a live usage call; no snapshot → `claude: no snapshot`), `go`
one line from `pace-read.mjs` `readGoPace`; every failing section prints `<section>: <message>` and the command still
exits 0
sibling: the card rule in orchestrator/commands/frood-orchestrator.md — WAITING / NEEDS YOU / BLOCKED cards end with
one `bash` fence holding `node {{ORCH_REPO}}/bin/status.mjs <tickets this stream waits on>` (Run button target)

### dispatch-status desktop mod
handler: orchestrator/mods/dispatch-status/hooks/register.ts (session.start polls `dispatch.mjs status --line --session <$.session.id()>` every 10 s and sets `$.ui.status`); orchestrator/bin/dispatch.mjs heldBy (the `--session` filter: assignment.session/owner, or the ticket-named stream's held_session); orchestrator/manifest.json `mods` kind → `~/.claude/frood-mods`
decides: the status entry (desktop footer / terminal line) showing only the tickets this session holds; empty → no entry. Loaded in every session only when `CLAUDE_CODE_PLUGIN_DIRS` in `~/.claude/settings.json` env names `~/.claude/frood-mods/dispatch-status`.

### desk: critic round floor, verdict replacement, patch-identical rebase
handler: orchestrator/bin/desk.mjs boardRounds() (board counted/lap/has reader, mirrors board.mjs ~:436-438 and ~:994-996; both desk and board import the shared round-cap.mjs roundCap()/lapCounted() helpers), orchestrator/bin/round-cap.mjs roundCap()/lapCounted() (the single round-cap rule: max_rounds/ROUND_CAP plus this lap's extensions), orchestrator/bin/board.mjs extend (human-only: `extend <id> --by human --rounds 1|2 --note <text ≥20>`; from working stays working, from blocked/rounds_exhausted -> queued, ≤2 per ticket), orchestrator/bin/desk.mjs criticRound() (run-done ACTION critic round floor), orchestrator/bin/desk.mjs latestVerdict() (newest verdict:<run>@<n> reader), orchestrator/bin/desk.mjs cmdMergeCheck() (head-moved rule with patch-identical rebase acceptance), orchestrator/bin/desk.mjs recordBoardRound()/recordVerdictRound() (desk verdict -> board round once per sha, refusal rides the verdict event as boardRound), orchestrator/bin/desk.mjs guardedDiff() (guarded_paths/egm_paths diff vs live senior/human signoff at the sha, fail closed), orchestrator/bin/desk.mjs isWorkerAgent() (`/^((cc|codex)-)?worker/`: what decideStep, the CHANGES_REQUESTED resume and criticReviewedRun count as a worker run — worker, worker-<pool> and cc-worker or codex-worker; never a critic), orchestrator/bin/desk.mjs isCriticAgent() (`/^((cc|codex)-)?critic/`: the handleEvent run-done dispatch to verdictFlow and the sweepVerdicts round scan — critic, critic-<pool> and cc-critic or codex-critic), orchestrator/bin/desk.mjs criticFreeFromReceipt() and orchestrator/bin/board.mjs criticFree() (critic free-ness, design B5)
decides: the critic round for a re-dispatched worker run (max of resume acks, worker-r<N> id, findings-r<N> on disk, board lap), whether a corrected INVALID verdict is superseded at verdict:<run>@<n>, and whether a HEAD that moved past reviewed_sha is still a mergeable rebase (same patch-id). Codex and Claude Code workers get ACTION critic. CHANGES_REQUESTED resumes `--agent <receipt agent> --session <id>`. Codex timeouts and drops also resume on that thread. Claude timeouts still escalate. Both subscription critics go to verdictFlow. Desk and board classify `cc-*` and `codex-*` as paid before model lookup. A paid APPROVED verdict remains subject to the separate board sign-off rules. OpenCode receipts keep `*-free` agent → free, unresolvable → free/unknown. Step stays pure (file reads only, no git, no spawn); handoff.mjs append/read semantics are unchanged. On Linux, processStart converts /proc/<pid>/stat start ticks to whole seconds and adds the first btime cached for that boot ID in the user runtime directory. This preserves legacy ps precision for exact takeover checks. Clock steps after resume leave that stamp unchanged. If lookup fails it falls back to ps. On Linux, parsePsLine translates the sampled ps start to that same epoch before wt-finish’s killHolder rechecks the pid. runIsLive, the handoff lock-owner check and killHolder use sameStart’s 3 s tolerance. Desk takeover requires an exact match to kill an owner. A legacy owner whose stamp already drifted exits on its next lock-token check.
trap: the desk records its critic verdicts as board rounds (cmdVerdict/verdictFlow via recordBoardRound, once per reviewed sha; a refusal becomes `ESCALATE board-round` and the desk takes no further action, never retrying); decideStep and doMerge escalate senior on anything but a clean guarded check, so a diff touching guarded_paths/egm_paths without a live senior or human signoff at the reviewed sha never merges (`ESCALATE senior <findings> (guarded: <path>)`, doMerge pages `merge-guarded <path>`); a `UNREQUESTED — none found` blast line is NO tag (verdict-gate gate(): the whole remainder after the tag must be none/none found), so it neither approves nor requests changes; a timed-out/stalled worker-nvidia/worker-free run-done resumes on the same session indefinitely
(unlimited backoff, no `--timeout-min 60` total budget, no second-timeout escalation).
For a working board ticket with an owner, timeout, drop and revision resumes pass `--ticket` and `--owner`
so the board tracks the resumed worker's pid and output. Owners outside the supported single-token
character set (including whitespace and shell metacharacters) trigger `resume-unsupported-owner`
before the desk emits a command. A refused attach queues first, then the desk
matches the sessionless error to the resume command and escalates `resume-spawn-failed`. A retryable Nvidia
failure with NO session (pre-output drop/provider-error/timeout) reruns the ORIGINAL prompt on the SAME
agent with the same unlimited backoff, and a chain-level guard never lets a retryable Nvidia result take a
fallback hop (even with `--resume 0`); a retryable rate-limit mark is not slept on or skipped (the hop
proceeds into the supervised run); an unlimited Nvidia run is registered `unlimited` with a per-attempt
`attemptStarted`, so `activeRuns` marks it OVERDUE only from the current attempt, never from total elapsed; doMerge writes the resolved `merged <sha>` ack before ship and push, runs `board shipped <id> --sha <sha>` (skipped without a page when the board ticket is not `ready`), then `git push` only when `auto_push` is not `false` and HEAD's branch is the adapter base's last segment, paging `shipped-failed`, `push-skipped-branch <branch>` or `push-failed <stderr>` verbatim once and never retrying; daemon-driven (`driver=daemon`) tickets on an orphaned stream still get their critic/resume/merge action, and the orphan page names the held session id from the stream file; a mail's class is `mailClass(reason)` (desk.mjs, strips one leading `ESCALATE `, first token): `digest` is the allow-list (`worker-*`, `critic-*`, `agent-*`, `run-dead`, `board-round`, `findings-hashed`, `verdict-failed`, `scope-findings-failed`, `resume-unparseable`, `resume-spawn-failed`, `step-failed`, `no-ticket`, `no-session`, `review-unlinked`, `unknown-event`), `notice` is only wakeHolder's outcome-`merged` branch, and every other reason is `now` (question, senior, owner-signoff, rounds-exhausted, worktree-escape, merge*, push-*, shipped-failed, step2 `<what>-failed`) — unknown reasons fail open to `now`; only the daemon queues (`daemonRun` sets the flag — `setDigestEnabled`, the interactive step/verdict paths with the flag off mail at once exactly as today): a digest escalation is still recorded in escalations.jsonl and the paged ledger, but its mail (and a separate nested-parent copy) lands in `desk-daemon/digest-queue.jsonl`, flushed from driveOnce's `finally` (once per tick, the daemon's first tick forces every age, SIGTERM/`daemon stop` best-effort) as ONE mail per recipient when their oldest item is `ORCH_DIGEST_MIN` (default 15, `0` = every tick) old, with each item's `step`/`resolve` command; a resolved key or a stream with no live holder is dropped first, an atomic rewrite follows a successful send (at-least-once: a crash in between re-sends once), `ORCH_DAEMON_DRY_RUN=1` keeps the queue in memory and logs `daemon: DRY would send digest to <id> (<n> items)` instead of sending; a `now` mail drains that recipient's queue in the same mail under `Also pending:`; a `notice:` subject is used only for a holder (or nested parent) that is Claude Code (`held_by` cc / the peer-mail peers row `claude`) — an OpenCode holder keeps `desk: …` (peer-mail-wake.js is the only relay that reads `notice:`), and hooks/peer-mail-session-id.js lists no `notice:` row, printing `(+N notices in notices.jsonl)` at SessionStart only
topic: docs/atlas/desk.md

### desk: status.json (daemon-written status snapshot)
handler: orchestrator/bin/desk.mjs buildStatus()/writeStatus() (called from driveOnce's `finally`, atomic tmp+rename to `<ORCH_HOME||~>/.config/orchestrator/status.json`) and cmdStatus()'s `status --watch [--interval 5]`; orchestrator/bin/oc-worker.mjs registerRun/activeRuns (role, ticket, out_age_ms on the registry rows); orchestrator/tests/desk-status-json.test.mjs
decides: the schema-1 snapshot every daemon tick — daemon pid/by/heartbeat, per stream ticket/stage/waiting_on/open_escalations/digest_queued, per run title/role/model/elapsed_min/out_age_min/watchdog — rewritten only on a real change (ignoring `at`, ages and heartbeat) or once a minute; a throwing run registry yields `runs: []` + `runs_error`
trap: status.json is daemon-written and read-only for every other process — `status --watch` renders it only (no git, no board, no poll/driveOnce) and plain `desk status` output is byte-identical
topic: docs/atlas/desk.md

### scope fence (a worker's diff vs its ticket scope)
handler: orchestrator/bin/scope-check.mjs checkScope() (git diff --name-only <from>..<sha> against the ticket's --scope, where <from> is the newest merge-base of the branch with the adapter base ref or its local branch when that merge-base is a descendant of base_sha, else base_sha itself; plus the hard deny list .claude/plans/** and .opencode/**; matchAny() lives here and board.mjs imports it back); callers orchestrator/bin/board.mjs cmdCreate()/cmdScope()/cmdRound()/cmdReady() and orchestrator/bin/desk.mjs doCritic()
decides: whether a worker's committed diff may land — a path outside --scope or on the deny list records the round as CHANGES_REQUESTED even when the critic approved (the fenced round keeps `source: "scope"` and the original source in `critic.fenced_source`), refuses ready at the signed-off sha, is refused at create, and is sent back to the worker by the desk without spawning a paid critic; board.mjs scope amends a queued/working ticket's scope with the create-time checks, a senior-reason union and EGM-trigger rules, and re-parses the Mandate's blast radius, replacing the stored `blast_radius` list when it differs (create's refusals — no bullets, or a changed-expectation bullet with no `test` — apply first; equal lists change nothing). A done round whose findings file gates INVALID (no VERDICT line, no BLAST RADIUS entries, or no TOKEN SURFACE entries) is refused before that fence and before the round cap — exit 1, nothing written, the round is neither counted nor blocked — and round is re-run once the critic's reply is saved verbatim.
trap: the desk escalates `scope-loop` when the fence rejects the same path set twice in a row for one ticket — fence verdicts carry `fenced_paths` (sorted, de-duplicated out-of-scope/denied paths), are uncounted so ROUND_CAP never bounds them, and a critic verdict (no `fenced_paths`) between two fence verdicts breaks the run; different path sets never match and a first fence rejection always resumes as today. Older fence verdicts without `fenced_paths` are never treated as a loop.
topic: docs/atlas/desk.md

### board gates: suite-lock wait is not counted
handler: orchestrator/bin/board.mjs cmdGates()/runGate()/gateTreePids() (spawn detached, BOARD_GATE_POLL_MS polls, BOARD_GATE_LOCK_WAIT_MAX_MS cap, process-group SIGTERM then SIGKILL; exit 124 timeout / 127 never-ran) + orchestrator/bin/suite-lock-state.mjs suiteLockState; orchestrator/tests/board-gate-lock.test.mjs
decides: a queued pid in the gate's tree pauses the adapter gate_timeout_minutes budget (default 20 min; BOARD_GATE_TIMEOUT_MS env wins) — the poll interval is not counted — capped by BOARD_GATE_LOCK_WAIT_MAX_MS (past it the gate is killed as a timeout); the timeout kills the gate's process group, never by name; the log gains `board: gate waited <N> s on the suite lock (not counted)` when N > 0 and keeps `board: gate timed out after <S> s` (S = counted budget); the gates[] entry shape {argv, exit, sha, at, log_path} is unchanged; trap: `held` counts, only `waiting` is paused
env: the gate command runs ops/gate-check.sh, whose scrub_provider_env removes every *_API_KEY and the provider *_BASE_URL vars from the gate child's env (bash builtins only); ops/train.sh applies the same scrub to its lint and test children; tests/conftest.py strips them per test so core.config.settings never inherits a real key (FROOD_GATEWAY_TOKEN untouched)

### board: critic sign-off evidence

handler: orchestrator/bin/board.mjs receiptProvider(), hasCriticEvidence()
decides: ready checks the completed receipt against the latest measurement for its explicit provider and full model ID in orchestrator/bakeoffs.json. Missing or malformed evidence, receipts shared by multiple counted reviews (including scope failures), aliases, resolved defaults and native Codex reviews need a separate qualifying sign-off. Carrying a senior change request requires a paid qualifying review recorded after the request on a different commit. Cost classification and the additional senior requirement stay independent.

### board: sweep liveness and the ready senior rule
handler: orchestrator/bin/board.mjs sweepWrite() checks awaitingOwner() before liveWorker() (shared processStart vs assignment.worker.started via sameStart, 3 s tolerance) and orchestrator/bin/board.mjs cmdReady() (senior rule: a paid senior or human signoff, or --senior-skip "<reason>" when every live senior reason starts with critic:)
decides: only the newest counted round in the current lap (after lapFloor) waits for signoff on APPROVED_FREE or APPROVED, or gates/ready with a live signoff at its reviewed_sha. These waits reset missed sweeps and block as stale-awaiting after awaiting_owner_hours (default 72) since the last non-watch action. Otherwise attach and sweep use the same per-boot cached btime plus process start ticks on Linux, so suspend drift leaves a live worker’s stamp unchanged; legacy ps stamps within 3 s still match, and a larger difference indicates a recycled pid and can count as a missed sweep. `ready` refuses without a paid senior/human signoff unless `--senior-skip` is given and every senior reason starts with `critic:` (reason >=20 chars), recording `senior.skipped.{by,reason,at,sha}`. A round recompute clears `skipped`. Guarded-path and counted-rounds reasons can never be skipped.

### board: recomputeSenior diffs from the scope fence's merge-base
handler: orchestrator/bin/board.mjs recomputeSenior() (diffFrom(wt, t.base_sha, "HEAD", adapter.base), with diffFrom exported from orchestrator/bin/scope-check.mjs; the declared scope's guarded paths via seniorFor() are unchanged; the diff runs `--no-renames -z` so a renamed or deleted guarded file is listed by its old and new paths, and non-ASCII paths stay unquoted)
decides: guarded-path senior reasons come from the diff between the newest accepted merge-base of the branch with the adapter base ref (else base_sha itself) and HEAD, so guarded paths the base gained after base_sha no longer force senior on a branch that merged or rebased onto it; the ticket's own guarded-path edits, including a merge conflict resolution that touches one, still add `guarded path: <p>`; scope-based, critic and counted-rounds reasons unchanged
trap: cmdClaim keeps an existing ticket base_sha when it is an ancestor of the worktree HEAD (`git merge-base --is-ancestor <old> HEAD` exits 0); otherwise it replaces base_sha from adapter.base. First claims (no base_sha) are unchanged, so a train-batch re-claim after adapter.base advanced no longer flags main's own files as out of scope.

### oc-worker load-based slots
handler: orchestrator/bin/slots.mjs (readSample, slotConfig, allowedSlots, suiteLockHeld); orchestrator/bin/oc-worker.mjs acquireSlot; desk.mjs status header
decides: how many workers may start now — fixed `WORKER_SLOTS=N` or dynamic `WORKER_SLOTS_MIN`..`WORKER_SLOTS_MAX` (2..10) from 5-minute machine load (/proc/pressure/cpu, /proc/loadavg, /proc/meminfo) via ORCH_PROC_ROOT; when the box-wide suite lock is held (`<suite-lock>/held/owner` younger than 300 s, read via `SUITE_LOCK_ROOT` or `~/.local/state/frood-workstation/suite-lock`), `readSample` carries `suiteLockHeld: true` and `isClear` ignores the load5 rule and raises the PSI ceiling to `SLOTS_SUITE_CPU_CEIL` (default 40) while the memory rule stays; after the clear/not-clear decision a memory ceiling caps `allowed` at `max(cfg.min, held + floor((MemAvailable - 4 GiB) / SLOTS_WORKER_GIB))` in dynamic mode (`SLOTS_WORKER_GIB` default 0.8, `held` = live slot count), never below `cfg.min`; a fixed `WORKER_SLOTS=N` wins outright and is untouched; burst guard admits at most one slot above the floor per 20 s; opencode children nicened to 10 on non-Windows; decision log slot-decisions.log; the shared clear-state.json next to the slots holds machine-wide clear-since hysteresis so one process's not-clear resets everyone; reason text names `suite held` / `mem ceiling`

### oc-worker cc-worker backend (headless Claude Code)
handler: orchestrator/bin/oc-worker.mjs (`--agent cc-worker | cc-worker-strong | cc-critic | cc-senior`: ccModels, isCcAgent, isCcReader, ccSlotKey, ccModelFor, ccToolArgs, capReader, ccReaderWaitMin, CcSlotTimeout, claudeBin, CC_SETTINGS, summarizeClaude, detachRun, runChain pool key = the agent name); orchestrator/bin/pool-health.mjs (classify, ccResetMs, CC_PREFIX, isCcPool, markGroupDown, isDown, markUp); orchestrator/bin/oc-worker.mjs gateFree(); orchestrator/tests/fixtures/fake-claude.mjs; orchestrator/tests/oc-worker-cc-roles.test.mjs
decides: any key of `cc.models` (usage-limits.json via usage.mjs loadLimits, merged over {cc-worker: sonnet, cc-worker-strong: opus, cc-critic: opus, cc-senior: opus}; only `cc-` keys) spawns `claude -p` (ORCH_CLAUDE_BIN) instead of opencode, same receipt/--stream/timeout/signal path; model = cc.models[agent] (first-hop --model wins); cc-senior runs Opus (Fable denied by default). Writers (cc-worker, cc-worker-strong) keep the cc-worker argv; readers (cc-critic, cc-senior = cc agent matching READONLY_AGENT_RE `^(cc-)?(critic|senior|scout|explorer)`) get `--tools Read,Grep,Glob,Bash --allowedTools Bash --disallowedTools Edit,Write,NotebookEdit`, no acceptEdits, the read-only guard and the verdict gate (VERDICT_AGENT_RE). Slots: writers at most `cc.max_workers` (default 1) on `provider-cc-<i>`, readers at most `cc.max_readers` (default 1) on `provider-ccread-<i>` (not `cc-read`: providerHeld matches the `provider-cc-` prefix), both read by capReader; a reader waiting `cc.reader_wait_min` (default 10) throws CcSlotTimeout and runChain skips to the next agent (no attempt used; receipt `notes` + hop reason `cc-slot-timeout: ...`). A Claude usage limit is `quota` (until the message's reset, else 5 h) and a 429 is `rate-limit`, so `--fallback` moves on; the cc agents are ONE pool group: runChain markGroupDown marks every cc.models key, isDown on a cc-* key is true while its own key is down or another cc-* key holds a live `quota`/`rate-limit` mark (trap: a `dropped`/`provider-error` mark holds down only its own key, never the group); markUp on a cc key clears its own key and the other cc-* marks, but runChain passes `{startedAt}` (the hop's start) and a group mark whose `since` is after it stays (trap: another run hit the limit while this one answered); markUp without startedAt (router-health) clears the whole group as before. A lone reader whose only hop was a slot timeout ends with receipt `exit: "cc-slot-timeout"` (status 6; outcome.mjs/board.mjs workerOutcome map it to `no_pool` like `no-healthy-pool`). The verdict gate's free is gateFree(): a cc agent is paid explicitly. Hook-free: argv carries `--settings {"disableAllHooks":true}` (CC_SETTINGS; never `--bare`, it refuses OAuth) and the child env PEER_WAKE_MAX_MIN=0. Survives its launcher: detachRun re-spawns oc-worker in a new session (ORCH_DETACHED_CHILD=1, stderr `<out>.detached.log`, stdout `<out>.detached.out`), the launcher relays the log live + exit code and a SIGTERM/INT/HUP to it exits 143/130/129 without touching the run; `--no-detach` runs in process, `--detach` opts OpenCode agents in. No `result` event (timeout/kill): tokens from assistant message.usage, one per message id. The cc agents are not in any CHAINS role: the pace policy routes them (A4, PACE_POLICY in orchestrator/bin/pace-read.mjs, see 'oc-worker --role worker chain'); the desk and board treat them as above (A3b); pool-health `classify`: an expired/invalid login returns reason `auth`, 10 min, model scope, for every pool (cc and non-cc), checked before every limit branch and not a group reason.
trap: a cc reader gets only the short pointer prompt from `claude -p`, so its role contract comes from orchestrator/bin/oc-worker.mjs `ccContract`: the body (frontmatter stripped, an empty `---`/`---` block too) of `<ORCH_HOME or home>/.claude/agents/<role>.md` (cc-critic → critic.md, cc-senior → senior.md), written to `<out>.contract.md` and passed as `--append-system-prompt-file` right after `--settings` (before the variadic `--tools`), kept for every automatic resume and removed in runWorker's `finally` when the run ends; a missing or empty file throws CcNoContract before the slot and runChain skips the hop (reason + receipt note `cc-no-contract: <file>`, no attempt), never a contract-less reader; readers also get a read-only fence footer instead of `footer()`'s "Create and edit files"; writers' argv is unchanged

### oc-worker live progress
handler: orchestrator/bin/oc-worker.mjs progressLine (pure event formatter) + the attempt-loop stderr progress writer + detachRun live relay; orchestrator/tests/oc-worker-progress.test.mjs
decides: progress lines (`[Nm] ...`) go to stderr, never stdout: one per agent event (opencode tool_use with the command/path/pattern input, text, error; Claude stream-json assistant tool_use/text; step events print nothing), one per resume retry and fallback hop, plus a `waiting (no output ...)` heartbeat after ORCH_PROGRESS_QUIET_MIN minutes of silence (default 5, fractional allowed, on the attempt watchdog — no new timer); elapsed is whole minutes, lines collapse whitespace and truncate at 120 chars with `...`, prompt bodies are never printed and obvious secrets in a shown command are masked as `***`; ORCH_PROGRESS=0 turns every progress line off; detached launchers relay `<out>.detached.log` live (poll ~1 s with an fd + offset) and write only the unseen remainder at exit, so stdout stays exactly the one receipt JSON line
sibling traps: oc-worker cc-worker backend (headless Claude Code), oc-worker --role worker chain, oc-worker dispatch preflight, Live worker view (headless runs), oc-worker idle exemption (suite lock / live test)

### oc-worker idle exemption (suite lock / live test)
handler: orchestrator/bin/suite-lock-state.mjs suiteLockState (re-exported by orchestrator/bin/oc-worker.mjs), liveTestChild, the watchdog stall branch; orchestrator/tests/oc-worker-lock-idle.test.mjs
trap: orchestrator/bin/oc-worker.mjs sets `ORCH_HEADLESS_OPENCODE=1` only for standalone OpenCode children. In plugins/frood-session-supervisor/supervisor.ts, createSupervisor skips its six-minute Nvidia idle watchdog for those children so oc-worker can honor suite-lock waits. Interactive sessions keep the watchdog. Retry hooks and the Fable gate stay active in both modes.
decides: held/queued pid in the run's tree or CPU-active test child → no idle kill, one `waiting on suite lock (holder: …)` / `test run still working (…)` line per idle window, --timeout-min still applies; trap: the ticket pid is the `$$` of the sourcing shell, a descendant of opencode; a hung test with no CPU still gets the hung-tool kill
sibling traps: oc-worker live progress, oc-worker: visible slot waits, earlier nudges, hung tool calls, oc-worker: timed-out worker whose work landed counts done

### oc-worker --role worker chain
handler: orchestrator/bin/oc-worker.mjs args(), runChain(), summarizeCodex(), orchestrator/bin/chains.mjs CHAINS and PROFILES, orchestrator/bin/pace-read.mjs paceChain(), orchestrator/bin/codex-pace.mjs readCodexPace(), orchestrator/bin/desk.mjs criticWriter(), orchestrator/bin/router-health.mjs effectiveRoles()
decides: auto starts workers on Codex then Claude Code, critics on Claude Code then Codex, and seniors on Claude Code. The desk reads the writer receipt and passes `--role critic --writer <agent>` so a Claude writer gets Codex first. Retry excludes the failed critic. Each subscription drops only on its own over pace. Unknown keeps it eligible. OpenCode follows in Go → Zen free → Nvidia order. Scout and orchestrator are unchanged. `ORCH_SUBSCRIPTION_FIRST=0` restores the original auto chains and the under-only Claude prepend.
- Codex uses workspace-write for writers and read-only for review. Resume its thread with `--agent <codex agent> --session <thread id>`. A detached launch passes the chosen chain through ORCH_PACE_DECISION. The Codex pace reader compares captured usage with the newest local rollout and ignores data older than six hours.
- Retryable Nvidia failures resume on the same session with unlimited backoff. Without a session they rerun the original prompt on the same agent.
- session routing: `--role <r> --session <id>` (r in PACE_POLICY) with an id not starting `ses_` is a Claude session → chain [<r's cc agent>, today's chain] in any pace state (e.g. `--role critic` → cc-critic) (no pace decision, `prepended` false); a `ses_` id keeps today's chain
- vision: orchestrator/bin/oc-worker.mjs filterVisionChain keeps cc-worker (Claude reads images with Read); runChain's first hop reuses `a` (session, --model) only when chain[0] is `a.agent`, so a filtered-out first agent never runs under the next agent's pool key
- idle session woken by peer-mail → hooks/peer-mail-wake.js (Claude Code Stop hook, asyncRewake; polls the mailbox and exits 2 to wake the idle model)
- peer-mail addressability: hooks/peer-mail-session-id.js derives the harness from `transcript_path` (`codex` under `${CODEX_HOME:-~/.codex}/`, otherwise `claude`). SessionStart injects the id and harness and upserts the `peers` row (first_seen kept, last_seen = now). UserPromptSubmit refreshes `last_seen`, inserting the row when missing.
trap: `notice:` subjects (case-insensitive, after optional whitespace) never wake — they are marked announced and appended as one JSON line `{at, id, from, subject}` to `notices.jsonl`, and the hook keeps polling; only non-notice mail exits 2 (orchestrator/hooks/peer-mail-wake.js). The same prefix keeps a notice out of the inbox listing: hooks/peer-mail-session-id.js excludes `notice:` rows in SQL before the LIMIT 6 (so newer notices never push an action row out) and prints `(+N notices in notices.jsonl)` at SessionStart only — never at UserPromptSubmit, where a per-prompt line would cost what the relay saves; the mailbox stays read-only

### oc-worker dispatch preflight
handler: orchestrator/bin/oc-worker.mjs (--stream ticket.json preflight, caller-cwd --out/--report resolution); orchestrator/bin/board.mjs create (blast-radius test: refusal; Token surface line parsing + refusal)
decides: refused at dispatch/create time rather than late: --stream without dirname(--out)/ticket.json exits 2 before spawning; relative --report resolves against caller cwd; board create refuses a non-"unchanged" blast-radius bullet with no test: path and checks the path suffix only when the repo declares `test_suffixes` in `adapter.json`; board create refuses a Mandate with no answered `Token surface:` line; an `origin/-…` base is refused with exit 10 before any git call

### oc-worker: timed-out worker whose work landed counts done
handler: orchestrator/bin/oc-worker.mjs (HEAD captured at run start; `landed` receipt field on timeout/stalled when HEAD moved + clean tree + DONE report); orchestrator/bin/outcome.mjs workerOutcome; orchestrator/bin/board.mjs imports it from outcome.mjs (copy collapsed, identical behaviour)
decides: a timeout/stalled receipt whose HEAD moved, tree is clean, and --report says DONE is treated as done, so the desk dispatches the critic instead of resume-worker and board round accepts findings

### oc-worker done-no-commit / done-uncommitted / branch-switched: writer worker post-run outcome checks
handler: orchestrator/bin/oc-worker.mjs (post-run check after the attempt loop: `isWriterWorkerAgent(agent, --role)` plus `receiptExitOverride: "done-no-commit"` / `"done-uncommitted"` / `"branch-switched"`, receipt `stall` matching, one error line and receipt status 5; `wtHeadBefore` and `wtBranchBefore` captured at run start; `git status --porcelain` clean for done-no-commit; for codex writers `commitCodexWork` commits the run's own work after the branch fence and before these checks on DONE or timeout. `codexSandboxBlock` requires tracked edits and a BLOCKED line explained entirely by a Git write failure, read-only filesystem, suite lock, EPERM or EROFS. Questions, hook or policy rejections, truncated reasons and independent blockers stay blocked. A successful fallback records the original block in receipt notes and reports DONE; read-only agents excluded); orchestrator/bin/outcome.mjs workerOutcome (maps all three exits to `error`)
decides: a writer worker (`/^((cc|codex)-)?worker/`, not read-only via `READONLY_AGENT_RE`, and its `--role` if any is not a read-only role such as `scout`) whose run finishes cleanly (no killReason, exit 0, no other `receiptExitOverride`) with a `RESULT: DONE` status line while HEAD equals `wtHeadBefore` gets `done-no-commit` when the tree is clean (HEAD unchanged (`<sha>`) and tree clean: `stall: "done-no-commit"`, error line `done-no-commit: RESULT: DONE but HEAD unchanged (<sha>) and tree clean`, status 5) or `done-uncommitted` when the tree is dirty (`stall: "done-uncommitted"`, error line `done-uncommitted: RESULT: DONE but HEAD unchanged (<sha>) and tree dirty`, status 5); a writer worker whose worktree branch differs from `wtBranchBefore` (captured with `git rev-parse --abbrev-ref HEAD` at run start, on clean finishes and on timed-out/ stalled / killed runs) gets `branch-switched` (`stall: "branch-switched"`, error line `branch-switched: worker started on <before> but finished on <after>`, status 5; oc-worker never switches it back, and its `landed` work is not honoured when the branch differs); runChain breaks on all three fence exits and on `killed`, before pool classification (no fallback hop to the next agent, no pool-health down-mark, whatever stderr the run carried) so desk.mjs escalates all three as `worker-error` — never resumed, never sent to a critic; read-only agents (critic/senior/scout/explorer), orchestrator agents, runs that commit or end `RESULT: BLOCKED` are not subject to the done checks; the `landed` rule is unchanged (a dirty tree still does not count as landed).
sibling traps: oc-worker: timed-out worker whose work landed counts done, oc-worker --role worker chain, oc-worker idle exemption (suite lock / live test)

### oc-worker: visible slot waits, earlier nudges, hung tool calls
handler: orchestrator/bin/oc-worker.mjs (acquireSlot + acquireProviderSlot stderr wait lines naming holders; registry `state: "queued"`; receipt `queued_s`; `--idle-min`/`--resume` defaults 6/3 for `*-nvidia` agents; a stall with exactly one live descendant older than the idle window kills that tool child, restarts the clock, and names it in the next nudge; host sleep pushes `effectiveDeadline` later by the slept gap minus the 5 s tick via the exported `sleepGapMs` helper and re-arms the timer (capped at 2 h total, receipt `slept_ms`); writer (non-read-only) prompts get a small-edit footer line; an output-token truncation is its own resume reason `truncated` and the resume message adds a split-your-edits line)
decides: worker looks hung / waiting for a slot → oc-worker acquireSlot + idle defaults; Nvidia stalls caught at 6 min and nudged up to 3 times; host sleep does not count against the deadline (capped extension) and is recorded as `slept_ms`; hung tool child killed instead of opencode; a truncated response resumes with a split-the-edit nudge; a signal during a slot wait releases held slots and exits 143/130/129
trap: with `--stream` the run title is `<stream>/<ticket>/<label> (<agent>)` where `ticket` comes from `ticketIdOf(out)` (dir basename when `ticket.json` is missing) and `label` comes from `--role` (`<role>-r<N>`) or the `--out` basename mapping (`worker-r<N>` → `worker-r<N>`, `findings-r<N>`|`-alt` → `critic-r<N>`, else basename); truncated to 120 chars cutting the ticket part first then the stream part. Without `--stream` it stays `orch <agent> <dir basename>`. An explicit `--title` always wins. Claude Code runs are out of scope: the cc argv has no title field. (so-view-naming)

### oc-worker: sleep inhibitor during runs
handler: orchestrator/bin/oc-worker.mjs (runWorker: while slots are held a systemd inhibitor `systemd-inhibit --what=idle:handle-lid-switch --mode=block --who=oc-worker --why="worker run <title>" sleep <timeout+grace+5min>` is spawned detached and its pid released in the run's `finally`, signal handlers, and on a setup error too; skipped on Windows/macOS and with ORCH_NO_INHIBIT=1; a missing `systemd-inhibit` (or any failed spawn) warns once on stderr and the run continues)
decides: idle and lid-switch sleep are blocked only while a run is active; UPower battery-critical suspend and logind `sleep` requests from other tools are not inhibited; the test fake (`fakeInhibit` in oc-worker.test.mjs) is bounded to at most 60 s, exits 0 on SIGTERM/SIGINT/SIGHUP, appends its pid to the suite ledger (FAKE_INHIBIT_LEDGER), and the suite after() reaps and asserts every surviving ledger pid whose cmdline names fake-inhibit.mjs

### orchestrator: pool profiles (chains.mjs PROFILES)
handler: orchestrator/bin/chains.mjs (`PROFILES` beside `CHAINS`, `profileChain(profile, role)`)
decides: which agent chain each role uses under each pool profile — `auto` mirrors `CHAINS` (pace may prepend a cc agent), `claude` pins each role to its cc agent only (scout/orchestrator have no cc twin → empty chain → exit 6 no-healthy-pool), `opencode` mirrors `CHAINS` with cc never prepended; `chainFor` unchanged, agent IDs unchanged
sibling traps: oc-worker --role worker chain, oc-worker dispatch preflight

### orchestrator: handoff.mjs pool verb
handler: orchestrator/bin/handoff.mjs (`cmdPool`: `pool --stream <name> <claude|opencode|auto>`) and `write` (`--pool <claude|opencode|auto>`, `--claude`, `--opencode`)
decides: writes `pool_profile` to the stream pointer and appends a `pool-change` event; `write --pool` / `--claude` / `--opencode` set or preserve the profile; a missing field reads as `auto`
sibling traps: orchestrator handoff write, orchestrator handoff claim, desk: status.json (daemon-written status snapshot)

### orchestrator: desk.mjs status pool_profile field
handler: orchestrator/bin/desk.mjs (`statusRows`/`buildStatus` add `pool_profile` to each stream row; `cmdStatus` prints it in text when non-auto and always in `--json`)
decides: `desk status` / `desk status --json` shows `pool_profile` per active or parked stream (default `auto`)
sibling traps: orchestrator handoff write, desk: status.json (daemon-written status snapshot)

### orchestrator: pace-agent-gate pool_profile respect
handler: orchestrator/hooks/pace-agent-gate.js (`streamForSession` resolves the calling session's held stream and its `pool_profile`)
decides: an `opencode` stream's CC session is denied cc `Agent` spawns (worker/critic/senior) and pointed at oc-worker; a `claude` stream follows today's pace gate (OVER still denies); no stream / `auto` is today's behaviour
sibling traps: Claude weekly pace (cc-pace), orchestrator handoff claim

### frood-learn per-run opencode join
handler: bin/frood-learn.mjs (perRunOpencodeFindings: readStreamEvents (bin/learn/stream.mjs) queued/run-done → opencode.db session_message via dbQuery, sessionToolParts (bin/learn/oc.mjs) for after-kill parts)
decides: start delay, after-kill activity and long tool calls per run; why a worker timed out / kept working

### frood-learn Claude Code child review
handler: bin/learn/cc.mjs (readClaudeCodeJSONL: user lines, custom-title title, denied tool_results → parsed.denials; analyzeSessionData prompt counting; reviewChild blocked-actions findings)
decides: whether a user line is a typed prompt (text present) or tool_result-only (not counted); the session title (last custom-title, else desktop metadata title for a local_ child); which tool calls were denied by the permission classifier, and board/handoff writes severity high with the fix named
sibling traps: frood-learn per-run opencode join
trap: a `user` line holding only tool_results is not a prompt

### frood-learn sweep dump
handler: bin/learn/sweep.mjs (runSweep: sources → timeline → buildGraph + coverage)
decides: timeline/graph/coverage JSON for a --since/--until window; `frood-learn --dump-timeline` always emits JSON (never the summary), a window/`--since` sweep without `--dump-timeline` prints the human summary, `--format json` forces JSON and `--format text` forces the summary
sibling traps: frood-learn Claude Code child review

### orchestrator handoff write
handler: orchestrator/bin/handoff.mjs writeStream
decides: a write by the claim holder keeps the claim (refreshing claim.at, keeping consumed_at) unless `--release`; every other write clears claim and consumed_at; lease keys (held_by, …) always untouched; with `--status done` the follow-ups gate runs on the plan's Handoff section and refuses with exit 5 (`handoff: <n> open follow-ups in <plan> — ticket or defer them ...`) while open follow-ups remain, unless `--followups-deferred "<reason>"` is passed, which stores `followups_deferred: {reason, open, at}` on the stream (writeStream/noteStream/markDone preserve an existing `followups_deferred` key).

### orchestrator handoff pruning
handler: orchestrator/bin/handoff.mjs `cmdList`, `pruneStream`, `prunedStream`, `cmdTombstone`
decides: `handoff list` selects streams done for over 14 days. Under the stream lock, `pruneStream` rechecks status and age with `eligibleForPrune`, then atomically records name, time, repo and plan in `streams/.pruned/<name>.json` before deleting the pointer and logs. Non-string repo and plan values become `""` and `null` respectively. A failed write leaves the pointer and logs intact. A current pointer takes precedence over an old tombstone.
trap: only the owner should backfill a confirmed historical prune with `handoff.mjs tombstone <name> --by human --note <text>`. It requires an absent pointer, preserves the first note and reports newly hidden pending rows. Neither operation rewrites the escalation ledger.

### orchestrator handoff claim
handler: orchestrator/bin/handoff.mjs claimStream and consumeStream (resolveClaim, then the board-ticket guard)
decides: repo scope first — `handoff.mjs` exports `repoScope(cwd)` / `streamInScope(stream, currentRepo)` implementing
the owner rule ("Current repo" = the main checkout root of the cwd's repo, resolved worktree-proof as the parent of
`git rev-parse --path-format=absolute --git-common-dir`, as board.mjs/dispatch.mjs resolve it; nothing in scope when
the cwd is not in a git repo; a stream is in scope when its `repo` equals the current repo; an empty-`repo` stream is
in scope only when its `plan` resolves inside the current repo, otherwise fail closed; gated on `repo_scoped_streams`,
default true). claim/consume refuse an out-of-scope stream with exit 7 before any write and before the board-ticket
guard (`--takeover` does not override), printing `handoff: stream <n> belongs to <repo> — this orchestrator runs in
<cwd repo>; cross-repo work goes to /frood-ticket <repo>`, leaving pointer and events byte-identical. claim records
`held_repo: <current repo>` on the stream pointer (a new lease key, preserved by write/note like the other
held_* keys). With `--session`, after the session claim is decided (exit 4 for a live same-harness claim), the
stream's board ticket `<repo>/.opencode/board/tickets/<stream-name>.json` is read (ticket id == the stream name). A
`working` ticket whose assignment.owner (or assignment.session) is a different session that is live — the worker pid
is alive via `alive()`, or `updated` is younger than the adapter's `stale_minutes` — refuses with exit 6:
`handoff: stream <n> ticket <id> is worked by session <session> (board, updated <age> ago); re-run with --takeover to take it over`.
`--takeover` overrides and audit-logs a board takeover to `<name>.lease.jsonl` (like a lease takeover). No board dir,
missing ticket, unparsable JSON, or a non-`working` stage leaves behaviour unchanged (exit 0); the guard never throws.
trap: a board owner without a stream claim — a session works the ticket but never ran `handoff claim`, so `claim: null`
/ `held_by: null` while the ticket is `working`; a second session's claim/consume used to race that live owner and now
hits exit 6 instead. Cross-repo refusal (exit 7) is checked first and takes precedence over exit 6.
sibling traps: orchestrator handoff write

### orchestrator handoff show
handler: orchestrator/bin/handoff.mjs cmdShow
decides: `show --stream <n>` prints one stream as JSON and refuses with exit 7 (same scope text as claim) when the
stream is out of scope. `show` with no `--stream` lists only in-scope streams (the pending-count / single-pending
shortcut uses only in-scope ones) and prints `N stream(s) in other repos hidden (--all-repos to list)` when N>0;
`--all-repos` lists everything (today's output, read-only). `list`/`list --json` and `listStreams()` are unchanged
and keep the global view.
sibling traps: orchestrator handoff claim, orchestrator handoff write

### follow-ups to board
handler: orchestrator/bin/followups.mjs parseFollowups / markFollowups; orchestrator/bin/handoff.mjs done gate
decides: which Handoff lines are follow-up items (a `## Handoff` section's `### … follow-ups …` heading or a line whose `follow-ups`/`followups` word starts the line after an optional bullet and up to three qualifier words; inline mentions such as `Next: … Follow-ups: …` are only warnings, never items), each item's state from its last marker (`→ ticket <id>` / `→ tickets <id>, <id>` ⇒ ticketed, `→ deferred: <reason>` ⇒ deferred, nothing ⇒ open), per-item `missing` for ticket ids not on this repo's board (information only, never gates), and that open items refuse `--status done`/`done` with exit 5 unless `--followups-deferred` is given.
trap: the `follow-ups` label must start the line; `Next: … Follow-ups: …` (label not at line start) is not a header and is reported as a warning only; several lists per section are all collected; `mark` appends ` → ticket <id>` / ` → deferred: <reason>` to the end of an item's last physical line, is idempotent for an identical marker, refuses a different marker (exit 4), and preserves every other byte (LF/CRLF and final newline).

### session-pressure notice
handler: orchestrator/bin/desk-check.mjs main() → orchestrator/bin/session-pressure.mjs measure()/level()/shouldNotify()
decides: session-pressure level (ok/warn/critical) from /proc/meminfo, /proc/loadavg and process counts; a notify-send is sent when the level rises or every 60 min while warn-or-above, never on ok, and skipped when ORCH_NO_NOTIFY=1

### desk repo seat
handler: orchestrator/bin/desk.mjs `cmdSeat`
decides: `seat claim|heartbeat|release --session <id>` maintains one top-level seat per Git common root. `seat show --json` exposes the holder, liveness and queued items. `queueRecipient` holds seat rows until live. `flushDigestQueue` batches up to 20 per tick, urgent first.
sibling traps: desk orphan notice, orchestrator/bin/desk-check.mjs (Frood seat pages and dead-daemon flush under the watch lock)

### desk orphan notice
handler: orchestrator/bin/orphan.mjs `streamOrphaned` decides "orphaned / waiting on you" (plus `resolvePeerSession` host-id mapping and `parentSession` liveness for the nested-parent fork); orchestrator/bin/orphan-notice.mjs `launchPlan` decides what the button opens
decides: orphan escalations wait for the repo seat unless a live nested parent handles them. Only `desk_desktop_notify` or `ORCH_DESKTOP_NOTIFY=1` enables legacy watch-owner and desktop fallback. escalations whose board ticket is `closed`/`shipped` are filtered out; a stream held by a nested session with a live parent wakes the parent (`desk: [nested <stream>]` mail, `parent:<stream>:<held_at>` ledger in desk.mjs `pageOrphanOrParent`) instead of paging the owner; handled escalations close with `desk.mjs resolve` (`cmdResolve`, up to one resolved `RESOLVED <note>` ack per key; `cmdResolve` also accepts a session-driven ACTION key whose `state.driven` timer is open, writes the resolved ack and clears the timer so no nudge or owner page follows, and a daemon restart never replays a resolved driven key), and a decided ESCALATE on a closed/shipped ticket steps as `STALE ticket-closed` and prints `DONE <key>` instead of replaying
decides: orchestrator/bin/desk.mjs `pendingEscalations` filters resolved acks, `child:` records, confirmed prunes and closed or shipped tickets from `daemon status`. For an empty repo, orchestrator/bin/handoff.mjs `repoFromPlan` walks from an existing absolute plan to the nearest ancestor with a board adapter. A missing or unreadable pointer alone leaves both the page and its `pruneOrphanLedger` history intact.
sibling traps: orchestrator/bin/desk.mjs (holder paging, `pageOrphanOrParent`, `cmdResolve`, sweepOrphans, pruneOrphanLedger, status), orchestrator/bin/launch-config.mjs ({session} substitution)
trap: tests must set ORCH_NO_NOTIFY=1; notify-send is refused under tmp ORCH_HOME (`notifyRefusedUnderTmp` in desk.mjs and orphan-notice.mjs, opt-in ORCH_TEST_ALLOW_NOTIFY=1 for the tests that assert the notice path), so a temp ORCH_HOME fixture can never page the owner's desktop
trap: an idle Claude Code holder is alive but unreachable by peer-mail, so the page is right to fire but its text must say "waiting on you", not "no live session"
trap: `dpage` and `sweepDriven`'s driven-stall append refuse to write an escalation row for a stream that has no `<name>.json` under the current `orchRoot()` streams dir (test-leak backstop, 2026-12-03 m6a): they log `daemon: escalation refused: no stream <name> under <home>` instead. The desk-driven-wake and desk-daemon tests assert the real-home escalations.jsonl is byte-identical (filtered to tmp-named/streamless rows) before and after each file.

### desk start queue
handler: orchestrator/bin/desk.mjs `cmdEnqueue` / `cmdQueue` / `cmdDequeue` (CLI), `sweepStartQueue` (daemon tick, after sweepOrphans), `queueMergeFor` (doMerge guard), `queueNotifyTargets` (who is woken)
decides: when a queued ticket starts (one start in flight; the least recently tried due row, oldest first among equals; ticket-start exit 3 keeps it waiting and backs off: retry after ORCH_START_EVERY_S*2^fails, capped at ORCH_START_BACKOFF_CAP_S; never-tried rows go first), who is woken (the row's `--notify` session, mailed from notifyHeldSession even on an unheld stream), and the merge mode of a queue-started run (default `train`: `queueMergeFor` returns train and doMerge pages merge-train instead of ff-merging; only an exact `--merge ff` row ff-merges; a corrupt queue file fails closed to train)
decides: at the retry cap, file overlaps behind older queued tickets or active streams show (moving) and log once per day. Each in-flight blocker silent for ORCH_HOLD_STALL_H (default 6 hours) shows (stalled: blocker) and pages once per row and blocker. Without a dated event the clock starts at first observation. Other holds page once at the cap or ORCH_START_STALE_H (24 hours), whichever comes first. Both `hold-stalled` and `queued` are digest tokens in `mailClass`.
sibling traps: desk orphan notice, orchestrator/bin/ticket-start.mjs (the spawned start; exit codes 0/2/3/4/5)
trap: the same daemon tick runs `sweepZombies` (throttled by ORCH_SWEEP_EVERY_S, via ORCH_BOARD_BIN `watch`; pages the stream holder once when a ticket goes working -> blocked) and `sweepForeignErrors` (pages the holder of a stream held by the other harness when its worker run ends non-done; the desk never drives it)
trap: the notify session owns the board claim (ticket-start runs with `--owner <notify>`); the desktop orphan page is once per stream, so a second escalation on an unheld stream reaches only the notify mail and `desk status`
trap: ticket-start has no SIGTERM handler, so a timed-out start (ORCH_START_TIMEOUT_S) can leave a worktree and a running worker behind; tests must point ORCH_TICKET_START_BIN at a fake and pin ORCH_HOME for the whole file, because a start's result is written when the child exits, after the call that spawned it returned

### desk ff merge needs a ready board ticket
handler: orchestrator/bin/desk.mjs doMerge (board gate, merge/install/wt-finish step2) + orchestrator/bin/board.mjs verify (cmdVerify)
decides: board ticket present → merge only when board verify passes at the landing sha (ready stage, live signoff at that exact sha; the branch HEAD when merge-check accepted a patch-identical rebase), else page `merge-needs-board <stage>` and merge/install/remove nothing; no board file → merge as before
sibling traps: desk session-driven guard
topic: docs/atlas/desk.md
trap: the desk never runs `board gates` itself (a make check gate would block the daemon loop), and wt-finish reports its FAIL line on stdout (step2 reads stderr first-nonempty)

### desk session-driven guard
handler: orchestrator/bin/desk.mjs sessionDriven() (the act-layer guard; callers actOn, verdictFlow and sweepVerdicts), orchestrator/bin/desk.mjs doCritic() and the critic -alt retry (findings-hashed refusal), orchestrator/bin/desk.mjs doResume() and doCritic() (board-final refusal)
decides: whether the desk acts on a run a live session drives — a run whose ticket.json has `"driver": "session"` or whose board ticket has a native-critic round (`critic.source === "native"` or `critic.fenced_source === "native"`, the scope fence keeping the original source) returns `session-driven` (no spawn, no ack) instead of ACTION critic / resume-worker / merge; a run whose board ticket already hashed the target findings file — matching the round's `findings` path recorded by board.mjs cmdRound, or the critic's `findings_sha256` — refuses with `findings-hashed` (one page, no write); a run whose board ticket is ready/shipped/closed or has a live signoff at the worktree HEAD (or a live signoff with unreadable HEAD) returns `board-final` (no spawn, no page, logged once per stream and key per daemon process). A moved HEAD allows critic and resume to proceed and the journal names both SHAs; a live held_session or assignment.session alone never stops the desk. A session-driven ACTION critic / resume-worker wakes the holder once (`desk: <run> finished — your move`, class now, with the ACTION line, the RESULT line and the report path), re-mails once at ORCH_DRIVEN_NUDGE_MIN (default 10) while still open with a distinct subject (`desk: still waiting — <run> finished (10m)`, never `desk: <run> finished — your move`, so peer-mail-wake.js relays it too), and pages the owner at ORCH_DRIVEN_ORPHAN_MIN (default 30) through the orphan path; under ORCH_DAEMON_DRY_RUN=1 wakeDrivenHolder and sweepDriven write no durable pagedIds/driven/orphan — wakeDrivenHolder uses an in-process once-only set and sweepDriven writes state before the orphan page and stamps orphan only when pageOrphanOrParent returned true — so a rehearsal cannot swallow the armed run's first wake or its 30-min owner page; `desk.mjs resolve` accepts a driven ACTION key, writes the resolved ack and clears its `state.driven` timer so no nudge or owner page follows, and a daemon restart does not replay a resolved driven key; the desk still never acts
sibling traps: desk ff merge needs a ready board ticket
topic: docs/atlas/desk.md

### Claude plan-usage snapshots
handler: orchestrator/bin/cc-usage.mjs (normalizeApp, normalizeStatusline, store, importStatusline, importAppSnapshot, appSpoolPath; CLI snapshot/latest)
decides: the normalized Claude Code 5-hour / weekly / Fable usage record and which snapshot is the latest (newest `at` wins across sources `app` and `statusline`); history in `<orchDir()>/cc-usage.jsonl` pruned past 8 weeks; `importAppSnapshot(path?)` reads the deterministic app spool (`appSpoolPath()`, default `<orchDir()>/cc-app-usage.json`, `CC_APP_SPOOL` override), enforces `appStatusProblem`/`normalizeApp`, uses the file mtime as snapshot `at` so a stale spool is not re-imported as fresh, and stores via newest-wins `store()`
sibling traps: orchestrator/bin/desk-check.mjs (`ccUsageTick` imports the statusline sidecar and the app spool each tick, independently and silently), orchestrator/hooks/cross-harness-statusline.js (writes ~/.claude/.harness-cc.json; not wired until the owner adds `statusLine`); desktop/VS Code sessions never run the terminal statusline, so the sidecar goes stale while they are the only sessions — orchestrator/hooks/cc-usage-reminder.js (UserPromptSubmit, silent when fresh, throttled 1h via cc-usage-reminder.state) injects the get_usage→spool reminder when the newest snapshot is >2h old; register it in ~/.claude/settings.json UserPromptSubmit hooks (installer copies the file, never edits settings)

### Claude weekly pace (cc-pace)
handler: orchestrator/bin/cc-pace.mjs (`paceState` pure model, `reserve`, `projected`, `statusLine`, `ledgerShadow`; CLI `[status] [--json]`)
decides: the pace state off / unknown / over / on / under from the cc-usage snapshots (newest `at` is current; recent slope over the last 24 h of the same weekly window when it spans >= 4 h), config `usage-limits.json` `cc` over defaults; last state for hysteresis in `<orchDir()>/cc-pace-state.json`
Agent(worker|critic|senior) refused while OVER → orchestrator/hooks/pace-agent-gate.js (PreToolUse; fails open; PACE_GATE: guarded override; pace-gate.off); Fable is denied by default BEFORE the pace gate is consulted — plugins/frood-session-supervisor registers one `tool.hook("execute.before")` on `subagent` whose `fableGate` refuses model `fable` unless `subagent_type: senior` carries `PACE_GATE: guarded <reason>` or the prompt carries `FABLE: user-requested <reason>`; pace-gate.off disables the pace gate, never this hard Fable default; cc-senior runs Opus, and no Fable-over state suppresses the senior line
trap: `status` must print exactly one line <= 100 chars with no leading `pace` word and exit 0 for every state, because workers-view prints `pace: <first stdout line>`; `ORCH_NO_PACE=1` maps to `off`; `unknown`/`off` overwrite cc-pace-state.json too, so the `under` hysteresis memory restarts after a stale or disabled run (deliberate: fails toward the stricter 80 ceiling); routing reads it through orchestrator/bin/pace-read.mjs (child process, 10 s timeout, failure = `unknown`): oc-worker `--role <r>` puts r's cc agent (PACE_POLICY) first on `under` (see 'oc-worker --role worker chain'), and router-health prints the `pace:` line, so both also rewrite cc-pace-state.json; `status --json` (only) adds `line` (the exact text line) and `ledger` (shadow, cc-pacing-v2 A2: `ledgerShadow` gives `{k, rms, pairs, unmetered, scanned_at, nowcast_weekly, ledger_rate}` from the cc-ledger state read with `loadState`, or `null` with no ledger, `k` null, `scanned_at` older than `cc.ledger.fresh_minutes` (30) or no usable weekly/at; when the newest snapshot is stale (`reason` starts `stale `) `status --json` still exposes `ledger` nowcast from that stale record's real weekly/at through the fresh transcript ledger (`nowcast_weekly = max(stale_weekly, stale_weekly + k·w(since stale.at))`, reset-past or missing weekly/at => null), while `paceState` itself stays `unknown` with `weekly: null` and the status text stays UNKNOWN — UNKNOWN never becomes under; A5 (`ledger.mode` = `on`, ledger routing on) remains blocked on backtest MAE <= 2 plus owner approval); `nowcast_weekly = max(weekly, weekly + k·w(since at))` (both w sums are orchestrator/bin/cc-ledger.mjs `weightBetween` over `[t1, now)`, as in `fit`), `ledger_rate = k·w(24 h)/24`; the ledger NEVER changes the state, routing, the text line or cc-pace-state.json (`cc.ledger.mode` is always `shadow` until A5), and `status` never scans; receipts carry it as orchestrator/bin/pace-read.mjs `ccPaceRecord` `shadow: {nowcast_weekly, ledger_rate} | null` (a detached child re-records the launcher's `shadow`)

### Claude transcript ledger (cc-ledger)
handler: orchestrator/bin/cc-ledger.mjs (`scan` incremental read of `*.jsonl` under `projectsDir()` at depth <= 3, `parseLine`, `familyOf`, `weighted`, `bucketOf`, `prune`, `summary`, `fit`, `backtest`; CLI `scan [--budget-ms N] [--json]`, `summary [--hours N] [--json]`, `fit [--json]`, `backtest [--json]`; snapshots via orchestrator/bin/cc-usage.mjs `readHistory`)
decides: which transcript lines count (object `message.usage`, string `message.id`, model not `<synthetic>`, parseable `timestamp`; else `skipped`), the family (first of fable/opus/sonnet/haiku in the model, else other), weighted tokens per 10-minute UTC bucket with weights from `usage-limits.json` `cc.ledger.weights`; state `<orchDir()>/cc-ledger.json` holds only file offsets (sha1 key), per-id counts and buckets, pruned past 8 weeks; `fit` decides k (weekly % per weighted token) by least squares through the origin over snapshot pairs (consecutive by `at`, same `weekly.resets_at` after rounding to the minute as cc-pace does, 0.5-12 h apart, Δpct >= 0, ending in the last 14 days; Δw = Σ bucket w with start in [at₁, at₂)), valid only with >= 3 pairs, ΣΔt >= 6 h and ΣΔw > 0 (else `k: null`), plus `rms`, signed `unmetered` %/h and family `mix`; `backtest` walks forward (s_i = the latest earlier snapshot in the window >= 2 h before s_j, k fitted only on pairs ending at or before s_i; a scored pair must also be <= 12 h apart with Δpct >= 0, else it is skipped and not counted in `n`) and reports `n`, `mae`, `max_err`, `under_predict` (count of predictions below the actual)
trap: one message id repeats across lines and scans; the stored per-id usage is subtracted before the new line is added (last line wins), so a rescan from 0 (file shrank or mtime went back) is idempotent; a same-size rewrite with a newer mtime is NOT rescanned; a partial last line stays unconsumed; `--budget-ms` stops between lines and reports `partial`: a positive budget reads at least one line per run, `0` reads nothing; an open/read error on one file is counted in `errors`, leaves that file's stored entry unchanged and the scan continues and saves; before reading from a non-zero offset the byte at `offset - 1` must be `\n`, else the file was rewritten (to a size >= the offset) and is rescanned from 0; changing the weights re-weights history: bucket `w` is recomputed from the raw counts on every save, and `fit`/`backtest` ignore the stored `w` and recompute it with the current weights (cc-pace sums through the same index, exported as `weightBetween`), so k always matches the weights in force (a weights change moves k, not the fit quality); `fit` pairs are consecutive snapshots, so snapshots denser than 30 min give no pairs; the ledger is kept fresh by orchestrator/bin/desk-check.mjs `ledgerTick` (one in-process `scan({budgetMs: 5000})` per desk-check tick, silent, never changes output or exit code), which is what keeps cc-pace's 30-minute shadow freshness window satisfied

### Claude burn meter (cc-burn)
handler: orchestrator/bin/cc-burn.mjs (`collectSessions`, `buildReport`, `lineText`, `weightedTokens`, `modelFamily`, `isAutomatic`, `projectsDir`; CLI `[--window <min>] [--json | --line]`, window default 60 min, `ORCH_NOW_MS` replaces the clock)
decides: per-session weighted burn (`weightedTokens`: input + cache_creation + 5·output + 0.1·cache_read), calls, weighted by model, subagent share, max context, user vs automatic turns (markers in the exported `AUTO_MARKERS` constant: `<side-sessions-event>`, `<task-notification>`, `peer-mail`, `<ci-monitor-event>`, `ScheduleWakeup`), woken-to-wait flag (automatic > 50% of user turns and max context > 150k), label (last `aiTitle` else first 60 chars of the first user string), and totals by model; text table (totals by model then top 10 sessions: weighted, calls, max ctx, auto/user turns, label, `WAIT` for woken-to-wait), `--json` (all fields), `--line` (one line `burn <window>m: <total>M (opus <p>%) top: <label> <w>M <calls>c <ctx>k …`, top 3, <= 200 chars, ` wait:<n>` when woken-to-wait sessions exist); never prints message content beyond the label or prompts/tool output; exit 0 on any read (unreadable tree -> empty report + stderr line), 2 on bad usage
sibling traps: orchestrator/bin/router-health.mjs

### router-health pace line
handler: orchestrator/bin/router-health.mjs CLI block (readPace + cc-pace statusLine, read before the `--if-stale` early return; `--decide` never reads it)
decides: text mode's first stdout line is `pace: <cc-pace status line>` on both the fresh `--if-stale` skip and the full run; `over` adds the `pace: OVER — conserve: …` line after it, then `pace: OVER — critic and senior via oc-worker --role, not Agent(critic|senior) unless guarded (enforced by hooks/pace-agent-gate.js once registered)`; then `burn: <cc-burn --line>` when the pace is `over` or `five_hour >= 60` (never in `--json`); `under` changes only the worker, worker-strong, critic and senior lines to `use cc-<role> (pace UNDER), fallback <agent>` (router-health `pacePrefixFor`; the senior line names cc-senior, which runs Opus — a guarded-path senior review does not stay on Fable and there is no Fable-over senior suppression), except a cc agent that pool-health isDown (then today's line; a cc `quota`/`rate-limit` mark holds all four); `--json` adds a top-level `pace` key, never written to the router-health.json stamp; Go pace (G5b): one `go pace:` line after the CC pace/burn lines unless `off` (readGoPace state `off` prints nothing; no state → `go pace: UNKNOWN (no state)`, stale → `go pace: UNKNOWN (stale)`); shadow mode prints `go pace (shadow): would use <agent> for <role>` for each worker/worker-strong role whose would_chain head differs from today's `r.use`; `on` mode rewrites those role lines as `use <agent> (go pace UNDER), fallback <today's use>` or `use <agent> (go pace OVER), Go last`, keeping padding, vision mark and `[skipped …]` suffix; `--json` adds a top-level `go_pace` key, never written to the stamp
trap: goldens orchestrator/tests/fixtures/router-health-golden/ (captured before M4) must match after the pace line, so any other output change breaks orchestrator/tests/pace-routing.test.mjs; tests set `ORCH_NO_GO_PACE=1` to keep `full.txt` / `if-stale-fresh.txt` byte-identical, and new goldens `go-shadow.txt` / `go-on.txt` capture the Go-pace output

### desk status pace line
handler: orchestrator/bin/desk.mjs `cmdStatus` (readPace + cc-pace statusLine, read once per `status` call)
decides: text mode's first stdout line is `pace: <cc-pace status line>`, before the watch line, omitted when the state is `off`; `--json` adds a top-level `pace` key, absent on `off`; a failed read prints `pace: UNKNOWN (pace read failed: …)` and status still exits 0
trap: reuses orchestrator/bin/pace-read.mjs's single child process (10 s timeout, never throws) — spawn nothing new; existing status tests in orchestrator/tests/desk.test.mjs pin `ORCH_NO_PACE=1` so the watch line stays first there; pace cases live in orchestrator/tests/desk-pace.test.mjs

### vscode-ahp-host.mjs selectHost
handler: orchestrator/bin/vscode-ahp-host.mjs selectHost
decides: which live VS Code Agent Host is used for a connection: recorded instanceId, single-live with instanceDrift, host-ambiguous (refused), or host-absent (no wait/retry). Standalone entries are never selected for type editor; both host-absent and host-ambiguous map to receipt no_pool/exit 6.

### vscode-ahp-transport.mjs connectHost
handler: orchestrator/bin/vscode-ahp-transport.mjs connectHost
decides: AHP 1.1.0 negotiation over ws (Unix socket or TCP) behind the official @microsoft/agent-host-protocol client, with connect timeout 10 s; returns client, transport, root state, server seq, client id. Maps protocol-mismatch/auth-required to no_pool/6; every error has a redacted message and stack, no token-bearing cause chain; the connection token never appears in a URL that reaches a log, error, argv, or env.

### vscode-ahp-runner.mjs rolePolicy
handler: orchestrator/bin/vscode-ahp-runner.mjs rolePolicy(role)
decides: worker requests folder isolation and asks before edits or shell commands. Critic requires worktree isolation in a private copy of clean HEAD, denies Edit/Write and asks before Shell. Both deny WebFetch/Mcp. Missing capabilities return policy-unavailable/8 before session creation.

### vscode-ahp-runner.mjs evaluateToolCall
handler: orchestrator/bin/vscode-ahp-runner.mjs evaluateToolCall(toolCall, {worktreeDir, role, allowLocalCommit, allowedCommands})
decides: deny unknown tools, unobservable writes, critic edits, out-of-root paths and unapproved commands. Decode inline JSON read paths for critics only and check them against the private copy. Worker writes still require an observable path from a structured input or raw patch. Informational ready gets no answer. The consent request gets one. tool_lifecycle records the call alias, phase and observed outcome separately from tool_use. A generic failure cannot prove a host denial.

### vscode-ahp-runner.mjs exit mapping
handler: orchestrator/bin/vscode-ahp-runner.mjs cmdAgents/cmdRun/cmdResume/cmdCancel + failRun/terminalize
decides: done/0, usage/2, no-final-message/3, timeout/4, error or detached-unknown/5, no_pool/6, attach-refused/7, not-allowed/8. Critic sessions are single-use. A forbidden edit that succeeds triggers policy-bypassed. Persist the detached fence before final output. Output failures preserve detachment and policy failures, and prevent a successful exit if the final text cannot be written. releaseResources removes only the generated snapshot parent after safe disposal and reports retainedPath when cleanup is uncertain.

### Verdict gate (verdict-gate)
handler: orchestrator/bin/verdict-gate.mjs gate() (CLI `<findings.md> [--free]`; imported by board.mjs, desk.mjs, oc-worker.mjs)
decides: a findings file's effective verdict — INVALID with no VERDICT line, no BLAST RADIUS entries, no TOKEN SURFACE entries, or a [major]/[blocker] WASTE line without try:/keeps:; the BLAST RADIUS section is located at the uppercase `BLAST RADIUS` heading — a reviewer's prose "Blast radius:" above it no longer shadows it; CHANGES_REQUESTED for an UNREQUESTED blast line, a numbered/bulleted [blocker]/[major] finding (`1. [major]`, `1. **[major]**`, `- [major]`, `1) [major]`, and blocker equivalents), or a complete TOKEN SURFACE WASTE line tagged [major]/[blocker]; a numbered [blocker]/[major] line that recaps an earlier finding (`r<N> finding <M>` / `r<N>#<M>`) as FIXED/RESOLVED without a negation (remains, left open and regress* count too) is resolved, not open (`resolved` array), and RESOLVED: section lines never count; a numbered [blocker]/[major] line the critic re-lists as fixed — `fixed`/`resolved` (any case, optionally emphasized) after the first status separator, optionally preceded by `still`/`now`, closed by `:`, ` — `, `.`, `,` or end of line — is also resolved unless a negation (`but`/`however`/`not`/`only`/`except`/`remaining`/`missing`/`untouched`/`incomplete`/`unfixed`/`unresolved`/`regress*`/`reopen*`/`broken`/`still open|fails|failing|broken|crashes`) follows; a bare `fixed` with no separator (e.g. `fixed-size`) stays open; tradeoff and ok never block; --free turns APPROVED into APPROVED_FREE
trap: the critic's own VERDICT is advice; every critic AND senior contract must write both sections, and the desk's synthesized scope-fence file writes a TOKEN SURFACE ok line, or board round refuses it as INVALID; a "fixed"/"resolved" word only resolves a re-listed major when it follows the first status separator and is not followed by a negation (`but`/`however`/`not`/`only`/`except`/`remaining`/`missing`/`untouched`/`incomplete`/`unfixed`/`unresolved`/`remains`/`left open`/`regress*`/`reopen*`/`broken`/`still open|fails|failing|broken|crashes`) — a bare `fixed` with no separator (e.g. `fixed-size`) stays open

### Token surface check (token-check)
handler: orchestrator/bin/token-check.mjs (`classify`, `RULES`, `parseDiff`, `scanDiff`, `scan`, `loadConfig`; CLI `[--dir] [--base] [--json] [--all]`)
decides: the token surface per added line (first match wins: C call site, A always-loaded/frontmatter description, B agent-doc body/mandate, D agent-facing bin output), net token delta per surface (bytes/4), and five rules — only C-no-cap is WASTE, the rest are tradeoff
trap: scan() throws TokenCheckError (exitCode 2); only the CLI exits — advice only otherwise, exit 0 with findings, exit 2 only for usage/git failures; glob matching is scope-check.mjs matchAny, which does not cross dot-dirs, so every .claude/ surface is listed in both forms; heuristics are text-based (enclosing-call span, file-wide cap search), not parsed ASTs; C rules skip adapter `test_paths` (default tests/ and *test* files)


### Go usage snapshots (go-usage)
handler: orchestrator/bin/go-usage.mjs (readGoKey, parseUsage, snapshot, appendSnapshot, readLatest, readHistory; CLI `snapshot`/`latest`)
decides: the key source order (`OPENCODE_GO_KEY`, then opencode's db `credential` row `integration_id='opencode-go'`, read in-process only), URL rule (https, or loopback http; a parameter, never env/argv), redirects refused, fixed reasons, `<orchDir()>/go-usage.jsonl` 8-week prune, percents are integers of the allowance per meter (`rolling` = fixed 5 h, `weekly` resets Monday 00:00 UTC, `monthly` = paid period)
trap: the key never leaves the process (header only); tests must never read the real db or reach the network.

### desk-check Go ticks
handler: orchestrator/bin/desk-check.mjs main() → `ccUsageTick` (statusline sidecar + app spool, independently, silently), `goResetProbeTick`, `goUsageTick`, `goPaceTick`, `handoverNotifyTick`
decides: reset probe (the first tick after a Go weekly/period boundary launches `router-health --probe` in its own `systemd-run --user` unit so the oneshot desk-check service exiting cannot kill it, falling back to a bounded synchronous spawn when systemd-run is unavailable; state `go-reset-probe.json`; first install never probes) and the usage tick (`ccUsageTick` imports the Claude statusline sidecar and the deterministic app spool each tick, each independently best-effort/silent; plus `goUsageTick` throttles `go.snapshot.min_interval_min`, default 15; state `go-usage-state.json` written before the call; one INFO line per reason per UTC day in `go-usage.log`; bounded 12 s in main) and the Go pace tick (writes `go-pace-state.json` once per tick via `goPaceNow`; state is `shadow` by default, so it records but never reorders) and the handover tick (weekly 95%/99% warning: fires the highest unfired threshold once per window into `cc-handover-notify.json`, state written before the `systemd-run` unit launch) and the Claude transcript ledger tick (`ledgerTick`, one in-process `scan({budgetMs: 5000})` per desk-check tick, silent, never changes output or exit code)
trap: any test that spawns desk-check as a CLI must set `OPENCODE_DB` to a missing path and drop `OPENCODE_GO_KEY`, or the tick reads the owner's real key and calls the live endpoint; the `ORCH_NO_GO_PACE=1` env keeps all Go-pace output byte-identical to today; the reset probe runs in its own `systemd-run --user` unit (bounded synchronous fallback when unavailable) so the oneshot desk-check service exiting cannot kill it, and a missing or failing probe never throws or changes desk-check output or exit codes (`ORCH_NO_SYSTEMD=1` and `ORCH_PROBE_TIMEOUT_MS` override it for tests); desk-check main runs `ccUsageTick`, `handoverNotifyTick`, `ledgerTick`, `goResetProbeTick`, `goUsageTick`, `goPaceTick` in that order, each in its own try/catch

### Go ledger v2 (usage.mjs go_v2)
handler: orchestrator/bin/usage.mjs (GO_LEDGER_SQL, goLedger, goCost, GO_MODEL_LIMITS, goV2; collectUsage `go_v2`); router-health note
decides: per-message rows from `session_message` (json_extract fields only), cost rules (unknown id ⇒ max rate + unrated, `-free` ⇒ 0, DeepSeek peak ×2, cache write at input rate), units = allowance-percent per model (`100·usd/limit`, plan column from `go.plan`, caps 5h 20 / wk 50 / mo 100), windows (fixed 5 h, Monday UTC week, period from `go.period_anchor`)
trap: the old `pools.go` headroom floor and every old key are byte-identical and still drive routing until G6.

### Go pace model (go-pace, pure)
handler: orchestrator/bin/go-pace.mjs (goConfig, weekBounds, periodBounds, periodFromReset, fiveHourWindow, sumUsd, reserve, goPaceState, statusLine, goTail)
decides: the pure state off/unknown/over/on/under; no I/O. CLI: `orchestrator/bin/go-pace-run.mjs status|backtest`; desk-check `goPaceTick` writes `go-pace-state.json` once per tick; routing caller `orchestrator/bin/pace-read.mjs pacedChain` (oc-worker + router-health, shadow unless `go.pace.mode: "on"`).

### No Claude through OpenCode Go
handler: orchestrator/bin/pool-health.mjs isClaudeViaGo/modelAllowed/policyReason; `orchestrator/bin/check-routing.mjs` lint
decides: `opencode-go/claude*` or `*anthropic*` is never allowed (`policy: claude via go`), checked before providers.json; the lint flags any such pin whether or not the model is live; `tests/fixtures/` paths are not scanned

### Live worker view (headless runs)
handler: orchestrator/bin/workers-view.mjs (text/--json/--html [--watch]; joins `oc-worker active --json` to board tickets on `assignment.worker` pid/out_path, never the title); orchestrator/mods/workers-panel/hooks/register.tsx (the `/workers` pane, polls the CLI every 15 s only while open)
decides: which headless worker run belongs to which ticket, its oc-worker state (names copied verbatim), `NO LIVE RUN` for a working ticket with no live run, and held reasons from `dispatch.mjs plan`; 9 s budget, a failing child blanks only its section
sibling traps: the pane loads only when `CLAUDE_CODE_PLUGIN_DIRS` in `~/.claude/settings.json` env names `~/.claude/frood-mods/workers-panel`; the `pace:` line is the first stdout line of `orchestrator/bin/cc-pace.mjs` run with no arguments ('Claude weekly pace' section), skipped when that file is absent

### desk daemon systemd units
trap: orchestrator/bin/desk.mjs driveOnce calls sweepAutoTrain and sweepRepage after the start queue. Open owner-signoff and senior requests repeat every ORCH_SIGNOFF_REPAGE_H hours (default 3), at most four times, until resolution, a newer live signoff or ready/shipped/closed. Reminders bypass orphan dedupe and never append escalations.
handler: orchestrator/ops/systemd/orchestrator-desk-daemon.service; orchestrator/ops/systemd/orchestrator-desk-check.service; orchestrator/ops/systemd/install.mjs
decides: install.mjs fills @PATH@ at install time (node's directory first, then opencode and claude directories when found, mise shims, then system dirs, de-duplicated and existing-only) and both service templates carry `Environment=PATH=@PATH@`, so the desk daemon and check launched by systemd --user can spawn opencode and claude despite systemd's default user PATH; the daemon unit runs `daemon _run --wait-lock`, so a live hand-started desk makes the unit wait (one log line per owner pid) and take over when that copy exits instead of failing with exit 3 for good; the unit never uses `--takeover`

## Claude Code launcher

### /frood-cc launcher (frood-cc-launcher.py)
handler: frood-cc-launcher.py main / build_env / preflight / ensure_token / run_handover / _ensure_frood
decides: which mode (all by default | go | zen | nvidia | cc | status | handover); all/go/zen/nvidia set ANTHROPIC_BASE_URL=http://127.0.0.1:8000/gw, pass the gateway token as ANTHROPIC_AUTH_TOKEN, set the per-tier ANTHROPIC_DEFAULT_OPUS_MODEL / ANTHROPIC_DEFAULT_SONNET_MODEL / ANTHROPIC_DEFAULT_HAIKU_MODEL ids plus CLAUDE_CODE_SUBAGENT_MODEL on another provider (resolved from /gw/v1/routes), and strip the desktop CLAUDE_CODE_* host-auth and ANTHROPIC_* variables for a clean environment; cc runs the normal subscription; handover delegates to cc-handover pick with the same --mode/--dry-run/--yes/--force flags; --check runs the token + preflight check and exits 0 when healthy; a failed health check auto-starts Frood (systemctl --user start frood.service, or a systemd-run frood-adhoc unit when the service is missing) and waits up to 60 s instead of exiting at once, and a newly generated gateway token restarts it first (--no-check skips start, restart, polling and provider tier validation but still checks health, auth and a nonempty model list in all mode); handover off a TTY with a display opens the picker in a new terminal, with no display it prints the by-hand command and exits 1
sibling traps: cc-handover (desktop → terminal move)
trap: the command doc is .claude/commands/frood-cc.md, installed by ops/install.mjs --global

### cc-handover (desktop → terminal move)
handler: orchestrator/bin/cc-handover.mjs discover (list), runPicker (pick), runMove (move)
decides: which live desktop sessions (from ~/.claude/sessions/<pid>.json, pid liveness checked against /proc start time) move to gateway terminals, the launch argv per case (stream / fork / fresh over 25 MB, env CC_HANDOVER_FRESH_MB), the default ticks (active within 2 h, not nested under a parent stream, not busy), and the claim-then-spawn-then-mail order (claim only after --check passes, spawn before mail, one jsonl line per row); no display skips every row with one line (exit 3) before any claim, and a row with no cwd is skipped per row with its --here command printed (ok:false)
sibling traps: /frood-cc launcher (frood-cc-launcher.py), cc-handover notify (95/99 warning)
trap: the session id comes from ~/.claude/sessions/<pid>.json (checked against procStart), the claim happens only after --check passes, a stream held by another session is never taken without --force, the old session is mailed, never killed, runMove's preflight shells to `python3 frood-cc-launcher.py <mode> --check` (which may start Frood and poll up to 60 s, so PREFLIGHT_TIMEOUT_MS covers that window), and the OpenCode /frood-cc copy is installed by ops/install.mjs --global, not orchestrator/bin/install.mjs

### cc-handover notify (95/99 warning)
handler: orchestrator/bin/cc-handover-notify.mjs handoverNotifyTick (desk-check tick) / promptNotify (unit) / statusInfo (status)
decides: whether this weekly window already fired warn (95%) / final (99%) and which threshold fires now (highest reached unfired; a jump straight to final marks warn fired too, so one notice, not two); the window key is `weekly_resets_at` rounded to the minute (cc-handover-notify `windowKey`: sub-second snapshot jitter never re-arms it), while the unit's `--resets` still carries the real ISO; the unit's prompt decides the action (`move` → launcher handover, anything else → nothing) or the no-actions fallback (plain notice naming the by-hand command)
sibling traps: cc-handover (desktop → terminal move)
trap: never start the launcher inside the notify unit: with the default KillMode=control-group systemd SIGTERMs everything left in the unit's cgroup when prompt (the main process) exits, and RuntimeMaxSec=21600 bounds it at 6 h — "Move sessions to terminal" opens nothing in production. On move the launcher starts synchronously in its own transient scope (`systemd-run --user --scope --collect --unit=frood-handover-move-<epochSeconds> -- python3 … handover`), its own unit with no RuntimeMaxSec, so it survives the notify unit's exit; tests stub `systemd-run` on PATH and never run the real unit.

## Release train

### ops/train.sh step 2 (pinned tests)
handler: ops/train.sh
Only Node tests under `orchestrator/tests/` preload `orchestrator/tests/support/real-home-guard.mjs` when that file exists in the checkout under test.
decides: which tests the train runs for a ticket (python convention → board ticket blast_radius test → Mandate tests: line) or refuses it with exit 1; venv-first rule — pytest and ruff run from the checkout's .venv/bin/ when executable, else python3 / ruff on PATH; PATH is never changed; the pytest child always runs with the account's real home from the passwd database (a redirected HOME would hide the user site-packages where pytest lives) while the train's own HOME usage stays unchanged; test gate under the box-wide suite lock; receipt suite_lock / suite_lock_wait_s
trap: the train holds a marker `.opencode/board/trains/<ticket>.json` (pid + /proc starttime, written via temp + ln, a live same-ticket marker refuses with exit 4) from before lint until every exit (EXIT/TERM/INT/HUP remove only its own marker); a stale pid, a reused pid, or junk never counts — `dispatch.mjs cap --kind train` ignores (never deletes) it

### merged-tree gate (before the base push)
handler: orchestrator/bin/merged-gate.mjs (CLI); gate step in orchestrator/commands/frood-orchestrator.md Standing rule "Push the base branch after a landing"
decides: whether the parent may push the base branch — tests/test_atlas.py then the adapter gates, run in a scratch detached worktree at the main checkout's HEAD; FAIL (exit 1) = no push, NEEDS YOU card with the sha and FAIL line
sibling traps: train-batch (batched train), ops/train.sh step 2 (pinned tests)
trap: not called from desk.mjs doMerge (synchronous daemon loop; make check can queue on the suite lock); train-batch.mjs already gates its own merged tree before it pushes, so this gate covers the parent's push after single ops/train.sh landings; it is enforced by the agent-run push rule (prose), not by a git hook — a push from outside the rule (e.g. scripts/cowork/handoff.sh run on main) skips it; a timeout TERMs the gate's whole process group so make's pytest releases the suite lock

### train-batch (batched train)
handler: orchestrator/bin/train-batch.mjs
trap: the desk daemon starts verified ready tickets in a detached unit only with adapter auto_train true. ORCH_AUTO_TRAIN=0 disables the sweep. Use desk.mjs daemon auto-train --pause or --resume with the repo. Each batch marker has ticket id batch-<pid> and excludes only itself from the train cap. Train pages (`trainPage`) and unreachable or orphaned sign-off reminders (`sweepRepage`) queue for the repo seat (`seatNotice`) unless desktop notices are on.
decides: which ready tickets land together — every `ready` ticket (or --ticket ids), oldest `created` first, each merged by signed-off sha into one scratch tree at the base HEAD, one locked run (adapter gates + tests/test_atlas.py + each ticket's ops/train.sh), verify-before-ff-land then shipped per ticket, one push; the atlas pytest step alone runs with the account's real home from the passwd database (os.userInfo().homedir, never os.homedir()) so a redirected HOME cannot hide pytest, while every other step keeps the inherited environment; a red batch falls back to serial singles, a conflict drops the ticket, a red ticket stays `ready` with its sha in train-batch/failed.json
sibling traps: ops/train.sh step 2 (pinned tests), orchestrator parallel dispatch
trap: lands only when main did not move during the run; a conflict drops the ticket (it stays `ready`); the batch marker `.opencode/board/trains/batch-<pid>.json` counts as a running train so single departures refuse while it is held

## Workstation (Linux)

### workstation priority guard
handler: orchestrator/ops/workstation/agent-priority.mjs runPass (systemd user service, 15 s loop with an interruptible sleep — SIGTERM/SIGINT exit 0 within 2 s; --once)
decides: which agent process trees are reniced to nice>=10 per thread — never lowers a nice value, never touches a non-agent tree, excludes the Claude desktop UI; paused/resumed is printed once per pause transition; each spiking pass logs the top-8 CPU consumers (agent tree and ~/projects only; vault paths redacted) to <stateDir>/spikes.jsonl (rotated at LOG_MAX to .1); plus a report-only memory guard — each loop pass sums memory.current over every app-com.anthropic.Claude-*.scope and, when the sum passes FROOD_MEM_WARN (bytes or NN%, default 70% of MemTotal), appends one rate-limited line (sum, largest scope, top-5 RSS) to memory-guard.log (under-to-over transitions always log; while over, at most one line per 300 s); the guard never kills
sibling traps: oc-worker load-based slots

### box-wide suite lock
handler: orchestrator/ops/workstation/suite-lock.sh suite_lock_acquire / suite_lock_release
decides: one pinned full suite at a time across every repo sharing one box-wide SUITE_LOCK_ROOT queue (arrival-order, heartbeat, two-read stale break, token-checked release); `suite_lock_acquire` fails fast (return 2, ERROR line) when the lock root cannot be placed (unset SUITE_LOCK_ROOT/HOME and no passwd home, or an unwritable root); the Makefile test recipe runs pytest inside a suite-run.sh transient unit (own cgroup, MemoryMax) and traps TERM/INT to kill the suite-run.sh child (whose trap stops the unit) and release the lock (exit 143/130); `make check` (ORCH_NODE=1) also runs the orchestrator node suite in the same lock when orchestrator/ differs from origin/main; every acquire/release/break/skip is appended to $SUITE_LOCK_DIR/history.jsonl (rotated at 1 MiB to .1)
trap: headless agents are denied `state/frood-workstation` and `SUITE_LOCK=0` in `permission.bash` (last-match-wins) — the box-wide suite lock and its queue are never broken, re-created or bypassed by an agent; a test that waits on the lock keeps waiting or stops with BLOCKED.

### frood suite-run (transient unit)
handler: orchestrator/ops/workstation/suite-run.sh
decides: one command in its own transient systemd user unit (`--wait --pipe --nice=10`, MemoryMax default SUITE_RUN_MEMORY_MAX or 6G with MemoryHigh at 5/6, RuntimeMaxSec 7200) forwarding exit code/stdout/stderr; systemd-run's own result block is tee-captured because --collect unloads the unit before a post-hoc show could read it; on unit Result=oom-kill prints `ERROR: suite unit hit MemoryMax=<size>` and exits 137; TERM/INT/HUP stop the unit and exit 143/130; without a systemd user bus (or with SUITE_RUN=0) the command runs directly (one WARN unless SUITE_RUN=0); failed units are reset-failed so no frood-suite-* unit lingers
sibling traps: box-wide suite lock, workstation priority guard, ops/train.sh step 2 (pinned tests)
trap: systemd-oomd kills the app scope by swap use (app.slice ManagedOOMSwap=kill) — a suite run started from a session counts to the Claude scope, so suite runs use their own sibling unit and a runaway suite (not the app) is the candidate; the priority-guard memory report only reports, never kills

### which orchestrator tests a diff runs
handler: orchestrator/bin/affected-tests.mjs (selector + --run); Makefile check (ORCH_NODE=1, the one full node run)
decides: changed files vs merge-base(origin/main) -> tests that reference a changed bin module (transitively through importing bin modules), a changed test, or a changed path; FULL for package.json / no-window.mjs / unmapped helpers or ops files / >= 60% of test files / missing origin/main; review rounds run the selection, make check runs the full suite once. With --head the test list comes from `git ls-tree -r --name-only <head> orchestrator/tests` (the head tree) rather than disk; without --head the on-disk list is unchanged. --run defaults to 1200s for full runs and selections covering at least half the test files, 600s for smaller selections. --timeout overrides either default
sibling traps: box-wide suite lock

### Test-run temp dirs (run-tmp)
handler: orchestrator/tests/support/run-tmp.mjs (preloaded by orchestrator/package.json `test`), tests/conftest.py `_sweep` / `_RUN_TMP`, ops/train.sh `train_tmp` (private TMPDIR for the pytest and node --test children, removed on every exit path)
decides: every orchestrator `npm test` run and every pytest session writes its temp dirs under one private root (TMPDIR) that is removed at exit; when ORCH_HOME is unset it also pins a private scratch ORCH_HOME for the whole run (under the same TMPDIR root) so no test can reach the real home through `ORCH_HOME || os.homedir()` (the m6a leak class); a root older than 6 h left by a killed run is swept at the next start
trap: `affected-tests.mjs --run` preloads run-tmp on both lock paths. Bare `node --test <file>` outside the train and older worktrees can still write to the real /tmp. The hourly sweep removes eligible leftovers after 6 h.

### Orchestrator test safety (real-home-guard)
handler: orchestrator/tests/support/real-home-guard.mjs (preloaded by orchestrator/package.json, Makefile ORCH_NODE_CMD and orchestrator/bin/affected-tests.mjs), orchestrator/bin/desk.mjs assertSafeDeskWrite
decides: private HOME and ORCH_HOME keep fallback paths and child processes in scratch space. With ORCH_TEST_RUN=1 the desk rejects queue and daemon state writes under ORCH_REAL_HOME.
trap: bare node --test skips the preload. Check orchestrator/tests/zz-real-home-canary.test.mjs with the runner flags.

### /tmp sweep (frood-tmp-sweep)
handler: orchestrator/ops/workstation/tmp-sweep.mjs sweep / selectEntries (frood-tmp-sweep.service + .timer, hourly; installed by orchestrator/bin/install.mjs installWorkstation)
decides: top-level /tmp files and directories must match PATTERNS, pass DENY and be untouched through depth 2 for over 6 h. A separate pass inside own-uid pytest-of-* directories removes only numeric pytest-N directories untouched through depth 2 for over 24 h, excluding the pytest-current target. Both passes skip symlinks, other owners and paths held open or used as cwd by live own-uid processes. tmp-sweep.off pauses both. --dry-run logs candidates. ~/.local/state/frood-workstation/tmp-sweep.log records pytest_removed separately.
trap: orchestrator/tests/workstation-tmp-sweep.test.mjs checks mkdtemp prefixes in tests and bin against PATTERNS and DENY. Keep the six-character suffix requirement when adding a family.

### Frood systemd user service
handler: ops/frood_service.py install / render_unit; ops/systemd/frood.service
decides: how the unit is filled (render_unit replaces @REPO@/@PYTHON@/@PORT@/@PATH@/@LOG@), active unit with changed content restarts and unchanged content prints already-running (no port probe), inactive unit with a busy port enables without starting (names the port), restart on failure 5 times in 300 s then reset-failed clears the failed state, log path from FROOD_SERVICE_LOG or ~/.local/state/frood/frood-http.log

## Codex harness

### Codex project setup (setup.sh codex-config)
handler: scripts/setup_helpers.py generate_codex_config (`python3 scripts/setup_helpers.py codex-config <project_dir>`, called by setup.sh as a nonfatal step); _codex_toml, _codex_hooks, _codex_owned
decides: what Codex loads for this project — `.codex/config.toml` gets `[mcp_servers.frood]` (and all its subtables) regenerated on every run with the project venv's python, auto-approval only for frood_memory / frood_context / frood_knowledge; `.codex/hooks.json` gets the allowlisted `.claude/hooks/` scripts run directly (credential-sync.py excluded), replacing only commands it owns (a complete `.claude/hooks` or `.codex/hooks` path component, or a matching script name) and keeping other commands in mixed groups; linked output paths are refused
sibling traps: Codex hook payloads and Stop transcripts
trap: Codex skips unapproved hooks silently (the security gate included) and loads `.codex/` only for a trusted project; the desktop app's external-agent import rewrites `.codex/hooks.json`, so rerun setup after one

### Codex hook payloads and Stop transcripts
handler: .claude/hooks/hook_compat.py edited_paths / patch_paths (edit hooks: security-gate.py, format-on-write.py, cc-memory-sync.py); load_session / stop_event (Stop hooks: learning-engine.py, session-handoff.py, test-validator.py, memory-learn.py, knowledge-learn.py, effectiveness-learn.py)
decides: which files an edit touched (Claude `file_path`, or every Add/Update/Delete/Move path in a Codex `apply_patch` patch, resolved against the payload `cwd`), and what a Stop hook learns from — explicit `tool_uses` / `tool_results` / `messages` in the payload win (even empty); otherwise load_session reads the last 2 MiB of `transcript_path` (Claude message blocks or Codex response items and item_completed records), keeping at most 128 tool calls and 20 messages, skipping failed patches and malformed lines, and `project_dir` falls back to the payload `cwd`
sibling traps: Codex project setup (setup.sh codex-config)
trap: the window is a tail, so edits early in a long session can fall outside it and successive Stops can overlap; tool results carry call metadata only, never tool output

## CLI

### /frood learn (frood-learn)
handler: bin/frood-learn.mjs autoDetectStream, findStreamBySession, and the handoff-quality blocks in analyzeCommunicationPatterns / analyzeCoordinationPatterns
decides: which stream /frood-learn reviews when no <stream> is given — --session, then OPENCODE_SESSION_ID, then CLAUDE_CODE_SESSION_ID (a Claude Code session id is its peer-mail id, equal to the stream's held_session / claim.session), then repo, then recent; and the handoff-quality findings — missing 'waiting' only when the key is absent on a non-done stream (`waiting: ""` means nothing waits and is not a gap), staleness judged from noted_at/written_at/consumed_at (48 h phase 1, 72 h phase 3; missing timestamps no finding), and a done stream whose 'next' still names live work (running / in progress / desk follows / worker-rN)
sibling traps: orchestrator handoff write, orchestrator handoff claim

## How to keep this map accurate

- A handler rename is a same-commit map update: edit the `handler:` line in the
  affected `### <route>` section in the same commit as the rename.
- Adding a route: add a new `### <route>` section here, then add the route to
  `tests/test_atlas.py` expectations if it is referenced from a sibling trap.
- Removing a route: delete its section and any sibling-trap references to it,
  then re-run `tests/test_atlas.py`.

### Kaggle box availability (dynamic routing + `--kaggle` wake for worker-kaggle / critic-kaggle)
handler: orchestrator/bin/kaggle-probe.mjs (probeKaggle, kaggleBase, kaggleModelId, slotConfigOverride, isKaggleModel, isKaggleAgent); orchestrator/bin/kaggle-wake.mjs (ensureKaggleUp, kaggleKqPath); orchestrator/bin/chains.mjs (KAGGLE_AGENTS, withKaggleAgent); orchestrator/bin/oc-worker.mjs (prepareKaggleRouting, runChain kaggle hop, args `--kaggle` / `--no-kaggle` / `--kaggle-model` / `--kaggle-slot`, gateFree, noPoolErrors); orchestrator/bin/router-health.mjs (check() `report.kaggle` + dynamic role rows); orchestrator/tests/kaggle-probe.test.mjs
decides: a `kaggle/*` hop is skipped with hop reason `unreachable: kaggle box down (...)`, no attempt counted and no pool-health mark, when `GET <base>/health` (fallback `/v1/models` with the bearer key) does not answer within 2.5 s per request, up to two requests (`/health`, then `/v1/models`) (ORCH_KAGGLE_PROBE_MS, default 2500); base = ORCH_KAGGLE_URL or `http://kaggle-<slot>:<port of the opencode provider baseURL>`; an all-skipped chain ends `no-healthy-pool` (status 6). Kaggle agents are in no static CHAINS role: when the probe answers, oc-worker and router-health insert them dynamically (`withKaggleAgent` — worker-kaggle heads `worker`, critic-kaggle second in `critic` behind the first critic; never for `--session`, the `claude` profile, `--vision`, or worker-strong/scout/senior/orchestrator; `--no-kaggle` / `ORCH_NO_KAGGLE=1` opts out) and they count as free (gateFree). `--kaggle` runs `kq start` via ensureKaggleUp (no re-push while a version is QUEUED/RUNNING) and polls health up to ORCH_KAGGLE_WAKE_TIMEOUT_MIN (default 240) before routing. `--kaggle-slot` overrides the provider baseURL for that run through OPENCODE_CONFIG_CONTENT.
trap: the provider needs an owner decision in providers.json (`router-health --decide kaggle routed`) before it is "decided"; an undecided provider is still allowed by modelAllowed, so while the box is down the routing rule lives in the probe (a down box inserts nothing), not in the policy file.
