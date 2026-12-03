# CLAUDE.md — Frood Development Guide

## Quick Reference

```bash
source .venv/bin/activate        # Activate virtual environment
python frood.py                # Start Frood (dashboard at http://localhost:8000)
python -m pytest tests/ -x -q    # Run tests (stop on first failure)
make lint                        # Run linter (ruff)
make format                      # Auto-format code (ruff)
make check                       # Run lint + tests together
```

## Claude Code Provider Switching

Frood provides easy switching between Claude Code subscription and Zen API (free models).

### Prerequisites
- Frood must be running: `python frood.py`
- Zen API key configured in `.env` as `ZEN_API_KEY`

### Usage

Terminal Claude Code runs through Frood's gateway (`/frood-cc` slash command).
Strict routing: the picked model is the served model.

```bash
# Direct launch (from the Frood repo root)
python frood-cc-launcher.py go      # OpenCode Go (same allowance as oc-workers)
python frood-cc-launcher.py zen     # OpenCode Zen (free models)
python frood-cc-launcher.py nvidia  # Nvidia (free models)
python frood-cc-launcher.py cc      # Claude Code subscription (default)

# Check status
python frood-cc-launcher.py status
```

### Available Models

**Zen API (free):**
- `qwen3.6-plus-free` - Fast/coding
- `minimax-m2.5-free` - General/marketing
- `nemotron-3-super-free` - Reasoning/analysis
- `big-pickle` - Content

**Claude Code (subscription):**
- `claude-haiku-4-5-20251001` - Fast
- `claude-sonnet-4-6-20260217` - General
- `claude-opus-4-6-20260205` - Reasoning
- `claude-sonnet-4-6-20260217` - Coding/content

### Switching Models

In Claude Code, use `/model <name>` to switch:
```
/model qwen3.6-plus-free
/model claude-sonnet-4-6-20260217
```

### Quick Commands

```bash
# Launcher with menu (shows all available models)
cc

# Direct launch
cc cc           # Claude Code subscription (default)
cc zen          # Zen API (free models)
cc or           # OpenRouter (paid)
cc status       # Show current configuration
```

## Frood Desktop App — System Tray Gateway Manager

The **Frood Desktop App** (`frood_desktop.py`) is a system tray application that automatically manages your Frood gateway connection. It runs on Wayland (Hyprland, GNOME, KDE) and X11.

### What It Does

| Feature | Description |
|---------|-------------|
| **Auto-Switch** | Detects gateway up/down → toggles OpenCode `api_base` to the Frood gateway |
| **Auto-Launch** | Starts `python frood.py` if the gateway is down and auto-start is enabled |
| **Live Status** | Tray icon: ● green (healthy), ◐ amber (degraded), ● red (down) |
| **Manual Controls** | Start/Stop/Restart Frood, toggle gateway mode, open dashboard |

### Installation (One-Time)

From the Frood repository root:

```bash
./install_desktop_app.sh
```

This installs:
- Desktop entry → `~/.local/share/applications/frood-desktop.desktop`
- Autostart → `~/.config/autostart/frood-desktop.desktop` (auto-starts on graphical login)
- Systemd unit → `~/.config/systemd/user/frood-desktop.service` (written, not enabled; holds no API keys)

### Usage

```bash
# Start now
systemctl --user start frood-desktop

# Or run directly (from a graphical session)
python3 frood_desktop.py
```

### Auto-Start on Login

The app auto-starts via the XDG autostart entry (`~/.config/autostart/frood-desktop.desktop`) on graphical login (Wayland/X11).

### What Happens Automatically

| Scenario | Action |
|----------|--------|
| Gateway comes up | OpenCode `api_base` set to `http://127.0.0.1:8000/gw` |
| Gateway goes down | OpenCode `api_base` removed (direct mode) |
| Frood not running | Starts `python frood.py` (if auto-start enabled) |

### Tray Menu Controls

- **Auto-start Frood** — Launch gateway on app start
- **Auto-switch on failure** — Toggle gateway/direct mode automatically
- **Gateway Mode: ON/OFF** — Manual override (OpenCode `api_base` only)
- **Open Dashboard** — Opens http://localhost:8000
- **Open Gateway Models** — Opens http://localhost:8000/gw/v1/models

### Requirements

- Linux with Wayland (Hyprland, GNOME, KDE) or X11
- `libappindicator-gtk3` (Wayland tray support)
- Python packages: `pystray`, `pillow` (install once, e.g. `pip install --user pystray pillow`)

### API Keys

Set your provider keys (`ZEN_API_KEY`, `NVIDIA_API_KEY`, `OPENAI_API_KEY`, …) in your environment. On each start, `frood.py` copies any keys missing from `.env` into `.env` (mode 0600); keys already in `.env` are never overwritten. The tray app reads credentials at runtime via OpenCode and never writes key values to disk.

## Key Rules

- **All I/O is async** — use `aiofiles`, `httpx`, `asyncio`. Never blocking I/O in tools.
- **Frozen config** — `Settings` dataclass in `core/config.py`. Add fields there + `from_env()` + `.env.example`.
- **Graceful degradation** — Redis, Qdrant, MCP are optional. Handle absence, never crash.
- **Sandbox always on** — validate paths via `sandbox.resolve_path()`. Never disable in prod.
- **New pitfalls** — add to `.claude/reference/pitfalls-archive.md` when you discover non-obvious issues.

## Codebase Navigation

Repo: `local/frood` (267 files, 5298 symbols). Use standard tools:

| Need | Tool |
|------|------|
| Module overview | `get_file_outline` / `read` |
| Find definitions | `grep` / `search_symbols` |
| Directory structure | `glob` / `ls` |
| Symbol source | `grep` / `read` |
| Text search | `grep` |

## Hooks

Automated hooks run in `.claude/`. Key behaviors:
- **UserPromptSubmit**: memory recall, learning injection, prompt accumulation
- **PreToolUse**: security gate blocks edits to sensitive files
- **PostToolUse**: auto-format (ruff), security monitoring, Qdrant sync
- **Stop**: session handoff, test validation, learning capture

Full details: `.claude/reference/hooks-reference.md`

## Security Requirements

1. **NEVER** disable sandbox in production (`SANDBOX_ENABLED=true`)
2. **ALWAYS** use bcrypt password hash (`DASHBOARD_PASSWORD_HASH`)
3. **ALWAYS** set `JWT_SECRET` to a persistent value
4. **NEVER** expose `DASHBOARD_HOST=0.0.0.0` without nginx/firewall
5. **ALWAYS** run with `COMMAND_FILTER_MODE=deny` or `allowlist`
6. **NEVER** log API keys, passwords, or tokens — even at DEBUG level
7. **ALWAYS** validate file paths through `sandbox.resolve_path()`

## Testing

```bash
python -m pytest tests/ -x -q              # Quick
python -m pytest tests/ -v                  # Verbose
python -m pytest tests/test_security.py -v  # Security suite
```

New modules need `tests/test_*.py`. Full standards: `.claude/reference/development-workflow.md`

## On-Demand Plugins (disabled to save tokens — enable when needed, disable after)

| Plugin | Enable command | Use when |
|--------|---------------|----------|
| pr-review-toolkit | `claude plugins enable "pr-review-toolkit@claude-plugins-official"` | PR reviews, code review |
| feature-dev | `claude plugins enable "feature-dev@claude-plugins-official"` | Guided feature development |
| playwright | `claude plugins enable "playwright@claude-plugins-official"` | Browser testing, UAT |
| context7 | `claude plugins enable "context7@claude-plugins-official"` | Library/framework docs |
| code-review | `claude plugins enable "code-review@claude-plugins-official"` | Dedicated code review |
| plugin-dev | `claude plugins enable "plugin-dev@claude-plugins-official"` | Building CC plugins |
| agent-sdk-dev | `claude plugins enable "agent-sdk-dev@claude-plugins-official"` | Agent SDK apps |
| frontend-design | `claude plugins enable "frontend-design@claude-plugins-official"` | Frontend UI work |
| skill-creator | `claude plugins enable "skill-creator@claude-plugins-official"` | Creating CC skills |
| code-simplifier | `claude plugins enable "code-simplifier@claude-plugins-official"` | Code simplification |
| playground | `claude plugins enable "playground@claude-plugins-official"` | Interactive HTML playgrounds |
| claude-code-setup | `claude plugins enable "claude-code-setup@claude-plugins-official"` | CC automation setup |
| github | `claude plugins enable "github@claude-plugins-official"` | GitHub API (beyond `gh` CLI) |

After task completes: `claude plugins disable "<name>@claude-plugins-official"`

## On-Demand MCP Servers (activate with `/mcp-activate <name>`, deactivate with `/mcp-deactivate <name>`)

| Server | Use when |
|--------|----------|
| frood | Working on Frood code that needs MCP tools |
| frood-remote | Production server operations |
| context7 | Library documentation lookup |
| playwright | Browser automation |
| firecrawl | Web scraping |

## Reference Docs (on-demand)

- `hooks-reference.md` — Full hook table, protocol, architecture diagram
- `architecture-patterns.md` — Plugin architecture, tool/extension/skill patterns, MCP, security layers
- `development-workflow.md` — Pre/post coding checklists, test writing rules
- `pitfalls-archive.md` — All resolved pitfalls (1-124)
- `project-structure.md` — Complete directory tree
- `configuration.md` — All 80+ environment variables
- `new-components.md` — Procedures for adding tools, skills, providers
- `conventions.md` — Naming, commits, documentation maintenance
- `deployment.md` — Local, production, and Docker deployment
- `terminology.md` — Full glossary of 50 terms
- `stack-rewards.md` — Rewards/tier system stack research

## Project

**Frood**

An AI agent platform that operates across 9 LLM providers with tiered routing (L1 workhorse, L2 premium, free fallback), per-agent model configuration, and graceful degradation. Features intelligent memory (ONNX + Qdrant with auto-sync from Claude Code), task-aware learning (effectiveness tracking + proactive injection), and native desktop app experience (PWA).

**Core Value:** Frood must always be able to run agents reliably, with tiered provider routing (L1 workhorse -> free fallback -> L2 premium) ensuring no single provider outage stops the platform.

### Constraints

- **API compatibility**: All providers use OpenAI Chat Completions compatible APIs
- **Tiered defaults**: L1 (StrongWall) when configured, free tier fallback, L2 premium opt-in
- **Graceful degradation**: Missing API keys never crash Frood
- **Backward compatible**: Users without new API keys keep existing routing

## Technology Stack

Core stack: Python 3.11+, stdlib (`IntEnum`, `asyncio.Semaphore`, `dataclasses`), existing deps (`aiosqlite`, `aiofiles`, FastAPI).

## Conventions

Conventions not yet established. Will populate as patterns emerge during development.

## Architecture

Architecture not yet mapped. Follow existing patterns found in the codebase.

<!-- BEGIN FROOD MEMORY -->
## Frood Memory

Frood provides a persistent, semantically-searchable memory layer via the `frood_memory`
MCP tool. These instructions configure Claude Code to use Frood as its primary memory system.

### When to search memory

ALWAYS call `frood_memory` with action `search` before answering any question that
could draw on past project decisions, user preferences, debugging history, or architectural
choices. Do not rely solely on your context window or built-in memory files.

```
frood_memory(action="search", content="<your query>")
```

### When to store

After learning something important -- a user preference, a project decision, a fix for
a recurring bug -- call `frood_memory` with action `store` IN ADDITION to any
built-in memory write. This ensures the information is searchable by semantic meaning,
not just file name.

```
frood_memory(action="store", section="<Category>", content="<what to remember>")
```

### When to log

After completing a significant task or resolving a non-obvious problem, call
`frood_memory` with action `log` to record the event in the project timeline.

```
frood_memory(action="log", event_type="task_completed", content="<summary>")
```
<!-- END FROOD MEMORY -->
