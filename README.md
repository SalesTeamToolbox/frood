<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/frood-logo-light.svg">
    <img src="docs/assets/frood-logo.svg" alt="Frood" width="320">
  </picture>
  <br>
  <em><strong>DON'T PANIC</strong> — your towel is ready.</em>
</p>

<p align="center">
  <a href="https://github.com/SalesTeamToolbox/frood/actions/workflows/test.yml"><img src="https://img.shields.io/github/actions/workflow/status/SalesTeamToolbox/frood/test.yml?branch=main&logo=github&label=tests&style=for-the-badge" alt="Tests"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-lightgrey?style=for-the-badge" alt="MIT license"></a>
  <a href="https://salesteamtoolbox.github.io/frood/"><img src="https://img.shields.io/badge/docs-the%20guide-42b883?style=for-the-badge&logo=readthedocs&logoColor=white" alt="The Guide"></a>
  <img src="https://img.shields.io/badge/answer-42-ff69b4?style=for-the-badge" alt="42">
</p>

<p align="center">
  <a href="#-quick-start--dont-panic-just-run">Quick start</a> ·
  <a href="docs/gateway.md">Gateway</a> ·
  <a href="orchestrator/README.md">Orchestrator</a> ·
  <a href="ROADMAP.md">Roadmap</a> ·
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href="https://salesteamtoolbox.github.io/frood/">Docs site</a>
</p>

---

> **"A *frood* is someone who really knows where their towel is."**
> — Douglas Adams, *The Hitchhiker's Guide to the Galaxy*

**Frood** is the AI agent toolkit that *always knows where its towel is*. It routes LLM calls through tiers of
providers, remembers what your agents learned last week, lets Claude Code run on other people's models, and ships an
orchestrator that plans, delegates to cheap workers, reviews and ships — so when the Vogons (provider outages) turn up
with a demolition order, the next provider is already in your hand.

## 🎯 What makes Frood a hoopy frood

| | What it does | Towel rating |
|---|---|---|
| **🚀 Router** — *the Infinite Improbability Drive* | Sends LLM calls through tiers: a workhorse, free fallbacks (Zen, NVIDIA), then paid premium (Anthropic, OpenAI, OpenRouter). A missing API key skips that provider instead of crashing. | ⭐⭐⭐⭐⭐ |
| **🧠 Memory** — *Deep Thought, but faster* | ONNX embeddings and Qdrant (embedded or server), falling back to plain files. Learnings are extracted, quarantined, validated, then injected into later sessions — memories surface *before* the model thinks. | ⭐⭐⭐⭐⭐ |
| **🔌 MCP server** — *the Sub-Etha Sens-O-Matic* | Six small tools for Claude Code, OpenCode, Cursor or any MCP client, plus 27 skills served as prompts. | ⭐⭐⭐⭐ |
| **🐟 Claude Code gateway** — *the Babel Fish* | Runs Claude Code on Go, Zen or NVIDIA models by translating Anthropic Messages to OpenAI chat and back. Strict routing: the model you pick is the model you get. | ⭐⭐⭐⭐⭐ |
| **🛸 Orchestrator** — *the Heart of Gold's crew* | One session plans and judges, headless workers write code (Codex and Claude Code subscriptions first, OpenCode as the fallback), a critic from the other model family reviews, and a ticket board and release train ship it. Works from Claude Code, Codex or OpenCode. | ⭐⭐⭐⭐ |
| **📊 Dashboard** — *the bridge* | A web UI on `localhost:8000` for providers, memory, tools, skills and reports, with bcrypt login, JWT sessions and rate limiting. | ⭐⭐⭐⭐ |

---

## ⚡ Quick start — *Don't panic, just run*

You need Python 3.11+. Node 22+ is only for the orchestrator.

```bash
# 1. Clone (your ship has arrived)
git clone https://github.com/SalesTeamToolbox/frood.git
cd frood

# 2. Install (the venv is your life support)
python -m venv .venv
source .venv/bin/activate        # Windows: .venv\Scripts\activate
pip install -r requirements.txt

# 3. Configure (every key is optional — more keys, more towels)
cp .env.example .env

# 4. Run (engage the Improbability Drive)
python frood.py                  # dashboard at http://localhost:8000
```

The first run opens a setup wizard for the dashboard password.

**The full Zaphod Beeblebrox experience** (venv, deps, frontend, MCP config, hooks — two heads' worth):

```bash
bash setup.sh
```

**For the Vogon bureaucrats** (containers, forms in triplicate):

```bash
cp .env.example .env
docker compose up -d             # http://localhost:8000
```

### Codex — *a second Babel Fish, for the other ear*

Frood now treats Codex as a full member of the crew, not a stowaway. Run `bash setup.sh` in your checkout. It writes the local MCP server to `.codex/config.toml`
and registers hooks in `.codex/hooks.json` using the project's virtual environment.
The CLI works without a desktop import.

1. Trust this project in Codex so it loads the project files.
2. Review and approve Frood's hooks in the Codex TUI before using `codex exec`.
   It silently skips unapproved hooks, including the security gate. Approve them again
   whenever a Frood update changes them.
3. In the desktop app, turn off external-agent import for this repository or rerun
   `bash setup.sh` after an import.

Setup requests automatic approval only for `frood_memory`, `frood_context` and
`frood_knowledge`. All other tools keep Codex's normal approval rules. Versions
without per-tool approval support may still prompt and block headless calls.

Each run replaces `[mcp_servers.frood]` and all its subtables, including comments
inside them. Keep custom settings and comments in separate tables. Setup replaces
hook commands that reference `.claude/hooks/`, `.codex/hooks/` or a matching hook
script name. It runs the tracked scripts directly and excludes `credential-sync.py`.

Linux and macOS are supported. Windows setup uses `.venv/Scripts/python.exe` and
is untested. To uninstall the project integration, back up any personal settings
in the project's `.codex/` directory, then delete that directory.

**What the hooks see under Codex.** Codex speaks a slightly different dialect, so
`.claude/hooks/hook_compat.py` translates. Hook commands fall back to the session's
working directory when `CLAUDE_PROJECT_DIR` is unset, because Codex never sets it. An `apply_patch` edit
counts as an edit to every file the patch touches, so the security gate and the
formatters see it. The Stop hooks (learning, handoff, test validation, memory) read the
session's own transcript through `hook_compat.load_session`, whether Claude Code or Codex
wrote it. Before this they read payload keys that neither harness sends, and learned
exactly nothing, rather like Arthur's first day on the Heart of Gold.

**Peer-mail.** A Codex session gets a peer-mail id from the same identity hook as Claude
Code and is listed as `[codex]` in `peer_sessions`. See
[the orchestrator README](orchestrator/README.md#layout) for the hook entry.

---

## 🔌 Plug Frood into your harness (MCP) — *Hello, computer*

Frood's MCP server is deliberately small: your harness already reads files, runs shell, searches and browses, so Frood
adds only what it is uniquely good at.

| Tool | What it's for |
|---|---|
| `frood_memory` | Store, search and log memories (semantic, cross-session) |
| `frood_knowledge` | Learned knowledge and recommendations |
| `frood_context` | Assemble the relevant context for a task |
| `frood_behaviour` | Behaviour rules and preferences |
| `frood_node_sync` | Sync memory between Frood nodes |
| `frood_python_exec` | Sandboxed Python |

Plus the 27 built-in skills below, exposed as MCP prompts.

#### 🤖 Claude Code

```bash
cp .mcp.json.example .mcp.json
# Restart Claude Code — the frood_* tools appear beside the built-in ones.
# Skip the approval prompt: "enabledMcpjsonServers": ["frood"] in .claude/settings.local.json
```

#### 🛸 OpenCode

```bash
cp .mcp.json.example .opencode/mcp.json        # project level (recommended), same format
```

#### 💻 VS Code / Cursor

```json
// .vscode/mcp.json
{
  "servers": {
    "frood": {
      "command": "python",
      "args": ["mcp_server.py"],
      "cwd": "${workspaceFolder}",
      "env": { "FROOD_WORKSPACE": "${workspaceFolder}", "PYTHONPATH": "${workspaceFolder}" }
    }
  }
}
```

#### 🌐 Over HTTP (SSE), or on a remote node

```bash
python mcp_server.py --transport sse --port 8100      # then connect to http://localhost:8100/sse
```

`.mcp.json.example` also shows a remote node over SSH stdio and over an SSH-tunnelled SSE port.
`python frood.py cli-setup detect` reports which CLIs are installed and wired.

---

## 🐟 The Babel Fish — Claude Code on other models

`frood-cc-launcher.py` launches terminal Claude Code through Frood's gateway at `http://127.0.0.1:8000/gw`. Every
connected provider is listed in `/gw/v1/models` and pickable with `/model`.

```bash
python frood-cc-launcher.py            # all connected providers (default, recommended)
python frood-cc-launcher.py go         # OpenCode Go (same allowance as oc-workers)
python frood-cc-launcher.py zen        # OpenCode Zen (free)
python frood-cc-launcher.py nvidia     # NVIDIA (free)
python frood-cc-launcher.py cc         # back to your normal Claude Code subscription
python frood-cc-launcher.py status     # Frood health, gateway auth, tier ids, live providers
python frood-cc-launcher.py handover   # move live desktop sessions to gateway terminals
```

Inside Claude Code the same modes are a slash command: `/frood-cc`, `/frood-cc go`, `/frood-cc status`, …

**Strict routing.** The gateway serves the picked model exactly — never a silent substitution, never an early refusal.
If an upstream refuses, you pick another `/model`; subagents run elsewhere only through
`CLAUDE_CODE_SUBAGENT_MODEL`, never by quiet swap. `cc` mode clears `ANTHROPIC_BASE_URL` and the tier variables so
you are back on your own plan. Live tier ids come from `status`; they are not hard-coded here because they change
faster than a Vogon can read a poem.

**Screenshots.** Claude Opus 5.5 reads images directly. With `/gw`, image support depends on the model you pick.
The separate [LLM proxy](docs/gateway.md#vision-delegation) can ask an approved provider to describe images
for a text-only model. This is off by default.

### 🖥️ Your towel in the system tray

`frood_desktop.py` is a tray helper for Wayland (Hyprland, GNOME, KDE) and X11:

```bash
./install_desktop_app.sh                # installs XDG autostart and writes a disabled user unit
systemctl --user start frood-desktop    # optional, to start it before your next login
```

| It sees | It does |
|---|---|
| Gateway comes up | Points OpenCode's `api_base` at `http://127.0.0.1:8000/gw` |
| Gateway goes down | Removes `api_base` (direct mode) |
| Frood not running | Starts `python frood.py`, if auto-start is on |
| You click the icon | Status (● green, ◐ amber, ● red), providers, start/stop/restart, dashboard link |

It never reads or writes provider keys. Needs `pystray`, `pillow` and libappindicator for the Wayland tray. Full
gateway, launcher and tray details: [docs/gateway.md](docs/gateway.md).

---

## 🛸 The orchestrator — *the crew of the Heart of Gold*

```
 you ──► orchestrator session ──► board (tickets, evidence) ──► worker (headless, cheap) ─┐
          plans · writes Mandates ·                                                       │
          judges · never writes code    ◄── critic verdict gate ◄── critic (reviews) ◄────┘
                                              │
                                              └──► senior (rare, one pass) ──► train ──► shipped
```

The orchestrator is Zaphod (big ideas, never touches the wiring), the workers are Marvin (brain the size of a
planet, asked to fix a login form), the critic is Ford checking the Guide entry, and the train is Arthur — it won't
leave until everything is in order.

```bash
node orchestrator/bin/install.mjs --check   # reports drift, writes nothing
node orchestrator/bin/install.mjs           # install commands, agents, hooks into both harnesses
```

Then, in Claude Code or OpenCode:

```
/frood-orchestrator "Build a REST API with auth, rate limiting, and tests"
```

| Command | What it does |
|---|---|
| `/frood-orchestrator` | The full lifecycle: discuss → plan file → modules via `/frood-gauntlet` |
| `/frood-gauntlet` | One module: worker → critic loop → senior (if triggered) → board ready → train |
| `/frood-ticket` | Hand work to another session: Mandate + board ticket + plan stream in one go |
| `/frood-next` | Pick up a stream in a fresh session (survives `/clear`) |
| `/frood-handback` | Hand a stream back to the other harness |
| `/frood-desk` | Follow every stream from one flat session |
| `/frood-harness` | Dashboard of OpenCode and Claude Code sessions, peer-mail, trains and runs |
| `/frood-egm-*` | Elephant-Goldfish reviews: plans before the gauntlet, loops inside it, drift after ship |

The moving parts are plain Node scripts: `orchestrator/bin/oc-worker.mjs` launches a headless worker, `orchestrator/bin/board.mjs` is the ticket board,
`orchestrator/bin/router-health.mjs` probes models and picks the first healthy one per role. Streams are harness-agnostic: one started
in Claude Code can finish in OpenCode and back. Model choices per role live in one file,
[`orchestrator/rules/01-orchestrator-models.md`](orchestrator/rules/01-orchestrator-models.md).

**The EGM gate.** Before a worker starts, new modules, data-model changes, public interface changes, wide changes and
anything touching auth, billing or money need an Elephant-Goldfish review. No trigger means a *waiver with a reason* —
never a silent skip.

**Subscriptions first, hitchhiking second.** Workers and critics now run on the Codex and Claude Code subscriptions
before anything else. Codex writes first and Claude Code reviews first (the other way round when Claude Code wrote the
change), so every review crosses model families. A subscription that is burning through its weekly allowance drops out
on its own. Only when both are burning does the crew stick out a thumb for OpenCode: Go, then Zen free, then NVIDIA.
`ORCH_POOL_PROFILE=codex|claude|opencode` pins a run to one harness, `handoff.mjs pool` pins a whole stream, and
`ORCH_SUBSCRIPTION_FIRST=0` brings back the old order.

**Codex on the bridge.** A Codex session can own a stream lease and a board ticket natively, and its review evidence
is recorded against the exact commit it reviewed (`orchestrator/bin/codex-evidence.mjs`). Codex writers run in a
read-only git sandbox, so `oc-worker` makes the commit for them, including when the worker reports BLOCKED only
because it could not write the git index.

**The desk tidies up after itself.** It sweeps zombie tickets (a `working` ticket whose worker died now goes to
`blocked` without anyone asking). The start queue tries the row it tried least recently first, so a few held tickets
can no longer starve the rest. Escalations for streams that were pruned, shipped or closed stop counting as pending,
and `handoff.mjs tombstone <stream> --by human --note …` retires a stream that is already gone. Like Hotblack
Desiato, it can spend a year dead without bothering anyone.

**The train can leave without being asked.** Set `"auto_train": true` in a repo's `.opencode/board/adapter.json` and
the desk starts the batched train for tickets that are signed and ready. The batch merges them together with current
main, tests the result once, then pushes. This matters more than it sounds: on 2026-12-22 two tickets that had each
passed alone turned main red together, a very small Improbability Drive accident. The switch is off by default.

**Reminders, not Vogon poetry.** An unanswered sign-off is mentioned up to four times, three hours apart, then dropped.
Desk notices now go to the repo's orchestrator session, not to your desktop, and wait there if nobody is on the
bridge. If you miss the popups, `ORCH_DESKTOP_NOTIFY=1` brings them back. A ticket that is waiting for *you* gets 72
hours before the board calls it stale, because humans sleep, and occasionally have lunch, which is doubly so.

**Tests bring their own towel.** Orchestrator tests, including the ones the train runs, get a throwaway home directory,
so no test can reach the real desk queue or its state. Leftover temp folders are swept hourly. A process is also still
recognised as itself after the laptop has been asleep, which is more than most of us can say.

**Fences.** A worker that switches branch (`branch-switched`) or says DONE but leaves its edits uncommitted
(`done-uncommitted`) fails its run instead of going to the critic. The board refuses a blast-radius test the train
cannot run, using the suffixes in each repo's own `adapter.json` (`test_suffixes`), so Frood's own runner list no
longer blocks a repo whose tests are vitest `.test.ts` files.

> *Mostly harmless: it never pushes, merges or deploys without the train, and price does not decide who signs off.
> Capability does. A critic's APPROVED counts as a sign-off only when that model's latest critic bake-off in
> `orchestrator/bakeoffs.json` passed. Without that, the sha needs a qualified critic, a paid senior or a human.*

It is the most opinionated part of the repo: it assumes git worktrees, is Linux-first (systemd units, a priority guard
and a box-wide suite lock so agents can share one laptop), and is happy to let a desk daemon watch your streams. Read
[its README](orchestrator/README.md) before installing. The VS Code Copilot runner in there is experimental.

---

## 🌌 The Restaurant at the End of the Universe — providers

| Provider | Role | Cost | Tool calls | Vision |
|---|---|---|---|---|
| **Zen** (OpenCode) | free fallback | $0 | model-dependent | no |
| **NVIDIA** | free fallback and workhorse | $0 (rate-limited) | ✅ | ✅ (VL models) |
| **OpenRouter** | paid premium, many models | pay-per-use | ✅ | model-dependent |
| **Anthropic** | paid premium | pay-per-use or your subscription | ✅ | ✅ all current Claude models |
| **OpenAI** | paid premium | pay-per-use | ✅ | ✅ |
| **OpenCode Go** | gateway only | metered subscription | ✅ | model-dependent |

Routing policy is `MODEL_ROUTING_POLICY` in `.env`: `free_only`, `balanced` or `performance`. Free tiers rate-limit;
that is what the fallbacks are for. A missing key is a graceful skip, never a crash.

---

## 🎓 Built-in skills — *your towel's utility belt*

27 skills, served as MCP prompts and loadable from the dashboard. Each is Markdown plus a prompt, so writing your own is
a `skill-creator` away.

| Shelf | Skills |
|---|---|
| **Build** | `app-builder`, `app-tester`, `api-design`, `database-migration`, `tool-creator`, `skill-creator` |
| **Keep it running** | `debugging`, `refactoring`, `performance`, `monitoring`, `security-audit`, `browser-load-test` |
| **Write it down** | `documentation`, `content-writing`, `marketing`, `presentation`, `brand-guidelines`, `geo` |
| **Think it through** | `research`, `data-analysis`, `competitive-analysis`, `strategy-analysis`, `project-interview`, `design-review` |
| **Frood itself** | `memory`, `platform-identity`, `cowork` |

---

## ⚙️ The ship's controls — configuration

Everything is in `.env` (template: [`.env.example`](.env.example)). The settings you will actually touch:

| Setting | What it does |
|---|---|
| `NVIDIA_API_KEY`, `ZEN_API_KEY`, `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` | Providers. Add any subset. |
| `DASHBOARD_PASSWORD_HASH`, `JWT_SECRET` | Dashboard login. Set both for anything beyond a local try-out. |
| `FROOD_GATEWAY_TOKEN` | Required by the `/gw` gateway and `/llm` routes; with none set they refuse every request. |
| `MODEL_ROUTING_POLICY` | `free_only`, `balanced` or `performance` |
| `QDRANT_URL`, `REDIS_URL` | Optional memory backends; Frood falls back to files without them. |
| `SANDBOX_ENABLED`, `COMMAND_FILTER_MODE` | Keep the sandbox on; the filter is `deny` or `allowlist`. |

All 80+ variables: [Usage → Configuration](docs/docs/usage.md).

## 🛡️ The Guide's safety protocols

| Layer | Purpose |
|---|---|
| **Sandbox** | Every path goes through `sandbox.resolve_path()`; nothing escapes the workspace |
| **Command filter** | `deny` or `allowlist` for shell commands |
| **Rate limiter** | Per model and per caller |
| **URL policy** | Domain allowlist, SSRF prevention |
| **Gateway token** | `/gw` and `/llm` refuse requests without `FROOD_GATEWAY_TOKEN` |
| **Spend tracking** | Per-model cost tracking |
| **Login rate limiting** | Brute-force protection on the dashboard |

Never bind the dashboard to `0.0.0.0` without a firewall — that's how you end up on the Vogon ship. Found a
vulnerability? Email security@salesteamtoolbox.com rather than opening a public issue.

---

## 🧭 Status — *mostly harmless, honestly labelled*

| | |
|---|---|
| **Solid** | Router, memory, dashboard, MCP server, gateway and launcher, tray app (Linux). All have tests. |
| **Opinionated** | The orchestrator. Powerful, built for the maintainer's workflow, Linux-first. Codex and Claude Code are both first-class harnesses now. |
| **Opt-in** | The Kaggle box: `worker-kaggle` and `critic-kaggle` on your own Qwen notebook, used only when its health probe answers (`--kaggle` wakes it). |
| **Experimental** | Copilot workers over VS Code's Agent Host Protocol (milestone 1: a runner CLI; nothing dispatches to it yet). |
| **Not built** | Image, video and audio generation routes; per-project spend caps; a community PR service (so `/frood-learn --propose` does not work yet). See the [roadmap](ROADMAP.md). |

---

## 🧪 Workshop on the Heart of Gold — develop

```bash
make install-dev    # dev dependencies
make lint           # ruff check
make format         # ruff format + auto-fix
make check          # lint + tests (stops on first failure)
make test-verbose   # pytest -v
make test-security  # the security-focused tests
make security       # bandit + safety
```

```
frood/
├── core/           # router, config, settings
├── providers/      # provider adapters
├── dashboard/      # FastAPI API, gateway and PWA (port 8000)
├── memory/         # ONNX embeddings, Qdrant, learning
├── tools/          # MCP tools
├── skills/         # the 27 built-in skills
├── orchestrator/   # the cross-harness orchestrator (Node)
├── tests/          # pytest + asyncio
├── frood.py        # entry point
└── mcp_server.py   # MCP server (stdio or SSE)
```

[`docs/ATLAS.md`](docs/ATLAS.md) is a checked map from route to handler to the function that decides the outcome;
`tests/test_atlas.py` keeps it honest. All I/O is async, config is a frozen dataclass, and optional services degrade
gracefully. Contributions welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) and *join the crew*.

## 📖 The Guide — further reading

| Read | For |
|---|---|
| [Installation](docs/docs/installation.md), [Usage](docs/docs/usage.md), [API reference](docs/docs/api-reference.md) | Day-to-day use and every endpoint |
| [Gateway, launcher, tray app](docs/gateway.md) | Running Claude Code on other providers |
| [Orchestrator](orchestrator/README.md) | Plans, tickets, desk, board, routing, workstation guards |
| [What ships and what does not](docs/distribution.md) | The tool and skill review: keep, remove, private |
| [Changelog](docs/changelog.md), [Roadmap](ROADMAP.md) | What changed and what is next |
| [`CLAUDE.md`](CLAUDE.md), [`AGENTS.md`](AGENTS.md) | Instructions for agents working in this repo |

<details>
<summary><strong>🍿 A Guide to the Guide's names</strong> <em>(probability of being useful: 2<sup>276,709</sup> to 1 against)</em></summary>

- **Frood** — someone who really knows where their towel is. The towel is the fallback chain.
- **DON'T PANIC** — what the router says when your favourite provider goes down.
- **The Infinite Improbability Drive** — the tiered router. Improbable outages, improbably handled.
- **The Babel Fish** — the gateway, translating Anthropic Messages to OpenAI chat so no model knows which dialect was spoken.
- **Deep Thought** — the memory. It takes less than 7.5 million years to answer.
- **Marvin** — any worker on a free tier, handed a one-line fix. *"Here I am, brain the size of a planet…"*
- **Vogons** — provider outages, rate limits and 429s. Do not read their poetry.
- **Hotblack Desiato** — a tombstoned stream: spending a year dead, and the desk has stopped paging about it.
- **The Total Perspective Vortex** — the critic bake-off. It shows a model exactly how many bugs it missed, and
  a model that comes out of it sane gets to sign off.
- **Zaphod's second head** — Codex. Same ship, different opinions: one head writes and the other reviews, so neither
  gets to grade its own homework.
- **Milliways** — the batched train. Everything that is ready meets at the end of the universe, is served together, and
  only then is main allowed to continue.
- **42** — still the answer. We are still working on the question.

</details>

## 📜 License — *Mostly Harmless*

MIT, © 2026 [Sales Team Toolbox](https://salesteamtoolbox.com). See [LICENSE](LICENSE).

<p align="center">
  <img src="docs/assets/frood-favicon.svg" alt="" width="48">
  <br>
  <strong>A towel is about the most massively useful thing an interstellar hitchhiker can have.</strong><br>
  <em>Frood makes sure your agents always have theirs.</em>
  <br><br>
  <sub>So long, and thanks for all the tokens.</sub>
</p>
