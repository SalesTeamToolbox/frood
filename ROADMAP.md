# Frood Roadmap

Frood is a memory layer, a tiered LLM router and a gateway for coding harnesses, plus a cross-harness orchestrator
(`orchestrator/`) that plans, delegates, reviews and ships with cheap workers. This page lists what has landed, what
is being worked on and what is only an idea. It describes code that exists in this repository; anything under
"Ideas" does not exist yet.

## Shipped

- **Router and providers** — tiered routing over Zen, NVIDIA, OpenRouter, Anthropic and OpenAI with graceful
  degradation; missing keys never crash Frood.
- **Memory** — ONNX embeddings with Qdrant (embedded or server), file fallback, optional Redis, learnings that are
  extracted, quarantined, validated and injected.
- **MCP server** — six focused tools (`memory`, `knowledge`, `context`, `behaviour`, `node_sync`, `python_exec`)
  and every builtin skill as an MCP prompt. Tools the harnesses now do natively were retired.
- **Claude Code gateway** (`/gw`) — strict per-provider routing over OpenCode Go, Zen and NVIDIA, typed SSE
  translation, the `frood-cc-launcher.py` modes (`all`, `go`, `zen`, `nvidia`, `cc`, `status`, `handover`), session
  handover, and optional vision delegation for text-only models. See [`docs/gateway.md`](docs/gateway.md).
- **Tray app** — Linux system-tray helper that follows gateway health and toggles OpenCode's `api_base`.
- **Orchestrator** — `/frood-orchestrator`, `/frood-gauntlet`, `/frood-ticket`, `/frood-next`, `/frood-handback`,
  the ticket board, the desk watcher and daemon, repo-scoped streams, verdict and scope gates, the batched train,
  router and pool health, Claude and Go pace models, and budget guardrails (one senior pass per ticket, Sonnet for
  Mandate sessions, Haiku for EGM reviewers, a context-size guard). See [`orchestrator/README.md`](orchestrator/README.md).
- **Workstation guards (Linux)** — priority guard, a box-wide suite lock and worker slot caps so several agents can
  share one laptop.

## In progress

- **Copilot workers through VS Code's Agent Host Protocol** — milestone 1 (transport, host selection, runner CLI) is
  merged and experimental. Not built: `worker-vscode` / `critic-vscode` agents in the role chains, Copilot-native
  subagents, nested chats.

## Ideas (not started)

- A per-model capability matrix that is probed live instead of hard-coded, with capability-aware chain building.
- Per-project spend caps and a spend-by-model dashboard view.
- Image, video and audio generation routes behind the OpenAI-compatible endpoint.
- A community pull-request service for `/frood-learn --propose`.

Have a use case that would change this order? Open an issue.
