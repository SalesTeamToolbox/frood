<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/frood-logo-light.svg">
    <img src="docs/assets/frood-logo.svg" alt="Frood" width="300">
  </picture>
</p>

<h3 align="center">An AI agent toolkit that always knows where its towel is.</h3>

<p align="center">
  Tiered LLM routing, semantic memory, a gateway for Claude Code, and a cross-harness orchestrator<br>
  that plans, delegates to cheap workers, reviews, and ships.
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="docs/gateway.md">Gateway</a> ·
  <a href="orchestrator/README.md">Orchestrator</a> ·
  <a href="ROADMAP.md">Roadmap</a> ·
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href="https://salesteamtoolbox.github.io/frood/">Docs site</a>
</p>

> **DON'T PANIC.** *"A frood is someone who really knows where their towel is."* — Douglas Adams, *The Hitchhiker's
> Guide to the Galaxy*. In Frood's case the towel is a fallback: when a provider goes down, the next one is already
> in your hand.

## What it does

| | |
|---|---|
| **Router** | Sends LLM calls through tiers: a workhorse provider, free fallbacks (Zen, NVIDIA), then paid premium (Anthropic, OpenAI, OpenRouter). A missing API key skips that provider instead of crashing. |
| **Memory** | Remembers across sessions with ONNX embeddings and Qdrant (embedded or server), falling back to plain files. Learnings are extracted, quarantined, validated, then injected into later sessions. |
| **MCP server** | Six small tools for Claude Code, OpenCode, Cursor or any MCP client: `memory`, `knowledge`, `context`, `behaviour`, `node_sync`, `python_exec`. Plus 27 skills served as prompts. |
| **Claude Code gateway** | Runs Claude Code on Go, Zen or NVIDIA models through Frood, with strict routing: the model you pick is the model you get. [Details](docs/gateway.md). |
| **Orchestrator** | One session plans and judges, cheap headless workers write code, a critic reviews, a ticket board and a release train ship it. Works from Claude Code or OpenCode. [Details](orchestrator/README.md). |
| **Dashboard** | A web UI on `localhost:8000` for providers, memory, tools, skills and reports, with bcrypt login, JWT sessions and rate limiting. |

> *The Babel Fish, for the record, is the gateway: it translates Anthropic Messages to OpenAI chat and back so a
> model never knows which dialect was spoken.*

## Quick start

You need Python 3.11+. Node 22+ is only for the orchestrator.

**1. Run Frood and the dashboard**

```bash
git clone https://github.com/SalesTeamToolbox/frood.git
cd frood
python -m venv .venv && source .venv/bin/activate     # Windows: .venv\Scripts\activate
pip install -r requirements.txt
cp .env.example .env                                  # then edit: every key is optional
python frood.py                                       # http://localhost:8000
```

First run opens a setup wizard for the dashboard password. `bash setup.sh` does all of the above plus hooks and
MCP wiring. Prefer containers? `docker compose up -d`.

**2. Give your harness Frood's memory (MCP)**

```bash
cp .mcp.json.example .mcp.json      # Claude Code, OpenCode and most MCP clients read this
```

Restart the client and the `frood_*` tools appear. `python frood.py cli-setup detect` reports which CLIs are installed
and wired. Over HTTP: `python mcp_server.py --transport sse --port 8100`.

**3. Run Claude Code through the gateway** *(optional)*

```bash
python frood-cc-launcher.py status     # is Frood up, which providers are live
python frood-cc-launcher.py all        # every connected provider; pick with /model
python frood-cc-launcher.py cc         # back to your normal subscription
```

Modes `all`, `go`, `zen`, `nvidia`, `cc`, `status` and `handover` are explained in [docs/gateway.md](docs/gateway.md).

## The orchestrator in one picture

```
 you ──► orchestrator session ──► board (tickets, evidence) ──► worker (headless, cheap) ─┐
          plans · writes Mandates ·                                                       │
          judges · never writes code    ◄── critic verdict gate ◄── critic (reviews) ◄────┘
                                              │
                                              └──► senior (rare, one pass) ──► train ──► shipped
```

Install it with `node orchestrator/bin/install.mjs` (use `--check` first; it reports drift and writes nothing),
then run `/frood-orchestrator "your goal"` in Claude Code or OpenCode. The orchestrator is the most opinionated part
of the repo: it assumes you use git worktrees and are happy to let a desk daemon watch your streams. Read
[its README](orchestrator/README.md) before installing, and note that the VS Code Copilot runner in there is
experimental (milestone 1 only).

The moving parts are plain Node scripts: `orchestrator/bin/oc-worker.mjs` launches a headless worker,
`orchestrator/bin/board.mjs` is the ticket board, and `orchestrator/bin/router-health.mjs` picks the first healthy
model per role.

> *Mostly harmless: it never pushes, merges or deploys without the train, and a free model can never sign off on
> its own work.*

## Providers and models

| Provider | Role | Cost | Tool calls | Vision |
|---|---|---|---|---|
| **Zen** (OpenCode) | free fallback | $0 | model-dependent | no |
| **NVIDIA** | free fallback and workhorse | $0 (rate-limited) | yes | yes (VL models) |
| **OpenRouter** | paid premium, many models | pay-per-use | yes | model-dependent |
| **Anthropic** | paid premium | pay-per-use or your subscription | yes | **yes**, all current Claude models |
| **OpenAI** | paid premium | pay-per-use | yes | yes |
| **OpenCode Go** | gateway only | metered subscription | yes | model-dependent |

The routing policy (`free_only`, `balanced`, `performance`) is `MODEL_ROUTING_POLICY` in `.env`. Which models the
orchestrator uses per role (worker, critic, senior, scout) lives in one file:
[`orchestrator/rules/01-orchestrator-models.md`](orchestrator/rules/01-orchestrator-models.md). Claude Opus 5.5, the
default orchestrator, reads images natively; text-only OpenCode models can be given vision through
[gateway vision delegation](docs/gateway.md#vision-delegation).

## Status and honest limits

| | |
|---|---|
| **Solid** | Router, memory, dashboard, MCP server, gateway and launcher, tray app (Linux). All have tests. |
| **Opinionated** | The orchestrator. Powerful, built for the maintainer's workflow, and Linux-first (systemd units, a priority guard and a box-wide suite lock for sharing one laptop). |
| **Experimental** | Copilot workers over VS Code's Agent Host Protocol (milestone 1: a runner CLI; nothing dispatches to it yet). |
| **Not built** | Image, video and audio generation routes; per-project spend caps; a community PR service (so `/frood-learn --propose` does not work yet). See the [roadmap](ROADMAP.md). |
| **Know before you go** | The MCP server is deliberately small: your harness already reads files, runs shell, searches and browses, so Frood does not duplicate that. Free tiers rate-limit; that is what the fallbacks are for. |

## Configuration

Everything is in `.env` (template: [`.env.example`](.env.example)). The settings you will actually touch:

| Setting | What it does |
|---|---|
| `NVIDIA_API_KEY`, `ZEN_API_KEY`, `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` | Providers. Add any subset. |
| `DASHBOARD_PASSWORD_HASH`, `JWT_SECRET` | Dashboard login. Set both for anything beyond a local try-out. |
| `FROOD_GATEWAY_TOKEN` | Required by the `/gw` gateway and the `/llm` routes; with none set they refuse every request. |
| `QDRANT_URL`, `REDIS_URL` | Optional memory backends; Frood falls back to files without them. |
| `SANDBOX_ENABLED`, `COMMAND_FILTER_MODE` | Keep the sandbox on; the filter is `deny` or `allowlist`. |

Security in layers: workspace sandbox, command filter, rate limiter, URL policy, gateway token, spend tracking and
login rate limiting. Never bind the dashboard to `0.0.0.0` without a firewall. Found a vulnerability? Email
security@salesteamtoolbox.com rather than opening a public issue.

## Develop

```bash
make install-dev    # dev dependencies
make check          # ruff + pytest (stops on first failure)
make test-security  # the security-focused tests
```

Layout: `core/` router and config, `providers/` adapters, `dashboard/` API and gateway, `memory/` embeddings and
learning, `tools/` MCP tools, `skills/` builtin skills, `orchestrator/` the cross-harness orchestrator, `tests/`.
[`docs/ATLAS.md`](docs/ATLAS.md) is a checked map from route to handler to the function that decides the outcome;
`tests/test_atlas.py` keeps it honest. Contributions welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).

## The Guide

| Read | For |
|---|---|
| [Installation](docs/docs/installation.md), [Usage](docs/docs/usage.md), [API reference](docs/docs/api-reference.md) | Day-to-day use and every endpoint |
| [Gateway, launcher, tray app](docs/gateway.md) | Running Claude Code on other providers |
| [Orchestrator](orchestrator/README.md) | Plans, tickets, desk, board, routing, workstation guards |
| [What ships and what does not](docs/distribution.md) | The tool and skill review: keep, remove, private |
| [Changelog](docs/changelog.md), [Roadmap](ROADMAP.md) | What changed and what is next |
| [`CLAUDE.md`](CLAUDE.md), [`AGENTS.md`](AGENTS.md) | Instructions for agents working in this repo |

## License

MIT, © 2026 [Sales Team Toolbox](https://salesteamtoolbox.com). See [LICENSE](LICENSE).

<p align="center"><sub>So long, and thanks for all the tokens.</sub></p>
