---
description: Run terminal Claude Code through the Frood gateway (all connected providers by default; go, zen, nvidia, cc, status, handover)
argument-hint: "[mode]"  # all (default), go, zen, nvidia, cc, status, handover
---

Run terminal Claude Code through Frood's gateway at `http://127.0.0.1:8000/gw`.
Works the same from a Claude Code terminal and from an OpenCode terminal: both
run the launcher below, so this command is the backup path when the CC
subscription is already at 100%.

**Strict routing:** the gateway serves the picked model exactly — never a
silent substitution, never an early refusal. The subscription is used until
the upstream itself refuses (then pick another `/model`); subagents run on
another provider via `CLAUDE_CODE_SUBAGENT_MODEL`, never by quiet
substitution. `/gw/v1/models` lists only providers that have keys, so what
is connected in OpenCode is what can be picked in Claude Code. `/gw/v1/routes`
shows the informational Go pace state (`go_state`).

**Modes:**
- `all` (default if omitted) — Claude Code through the gateway with **all connected providers/models** discoverable in `/model` (recommended). Tier defaults are auto-picked from available listed models.
- `go` — Claude Code using OpenCode Go models (go-claude/kimi-k3 / go-claude/glm-5.3-flash / go-claude/deepseek-v4.1-flash) through the gateway.
- `zen` — Claude Code using OpenCode Zen free models (zen-claude/nemotron-3-super-free / zen-claude/qwen3.6-plus-free / zen-claude/minimax-m2.5-free) through the gateway.
- `nvidia` — Claude Code using Nvidia models (nv-claude/minimaxai/minimax-m3.1-flash / nv-claude/nvidia/nemotron-3.5-lightning-30b-a3b) through the gateway.
- `cc` — Claude Code on the owner's normal Anthropic subscription (no gateway, no tier vars).
- `status` — Print one-line Frood health, gateway reachability/auth, tier ids, live providers, current mode.
- `handover` — Move live desktop sessions to gateway terminals (one picker, no ids).

**Usage:**
```
/frood-cc          # default: all connected providers (recommended)
/frood-cc all
/frood-cc go
/frood-cc zen
/frood-cc nvidia
/frood-cc cc
/frood-cc status
/frood-cc handover [--mode go|zen|nvidia] [--dry-run] [--yes] [--force]
```

This runs `python3 frood-cc-launcher.py $ARGUMENTS` from the Frood repo root. In gateway modes the launcher follows these steps.

1. Reads `FROOD_GATEWAY_TOKEN` from the repo `.env`, generating it there if missing.
   A newly generated token restarts Frood so the gateway picks it up.
2. Starts Frood when the health check fails (`frood.service`, or a `frood-adhoc`
   unit when the service is missing) and waits up to 60 s, instead of exiting at
   once (unless `--no-check` is passed).
3. Checks health and authenticates to `/gw/v1/models` even with `--no-check`.
   In `all` mode the list must contain a model. For a single provider, `--no-check` skips tier validation.
4. Builds a clean environment: the desktop app's `CLAUDE_CODE_*` host-auth and
   `ANTHROPIC_BASE_URL` are dropped, the gateway token is passed only through the
   child process environment (never in argv, never printed), and `claude` is launched
   against the gateway. The top-level tiers point at the mode's provider; the
   subagent model is resolved from the live `/gw/v1/routes` table to a *different*
   provider (free first), so nested work never drains the picked subscription.
5. Opens a new terminal when `WAYLAND_DISPLAY` or `DISPLAY` is set (and
   `xdg-terminal-exec` is on PATH); otherwise prints the one-line command to run. Use
   `--here` to run in the current terminal, `--print-cmd` to print the command only,
   `--isolated` for an isolated `CLAUDE_CONFIG_DIR`.

**Switch back to the subscription:**
```
/frood-cc cc
```

`cc` clears the gateway and tier variables so Claude Code uses your normal Anthropic
subscription login.

**Note:** the Claude Desktop app itself cannot be switched — its `ANTHROPIC_BASE_URL` is
app-managed. This launcher only drives terminal Claude Code.

**Move desktop sessions to terminals (`handover`):**
```
frood-cc-launcher.py handover [--mode go|zen|nvidia] [--dry-run] [--yes] [--force]
```

Lists live desktop sessions grouped by repo in one picker, so no session ids need
tracking down, then moves the ticked rows: claims the stream lease for the new
session id, opens one terminal per session via `xdg-terminal-exec`, and mails the
old session to stand down (the old session is never killed). From an OpenCode
terminal (no TTY) the picker opens in a new terminal when a display is available,
otherwise the launcher prints the `python3 <launcher> handover …` line to run by
hand. At 95% and again at 99% weekly (once per threshold per week) the desk-check
timer pops a desktop notice with a "Move sessions to terminal" button that runs
this handover (`FROOD_CC_HANDOVER_WARN`/`FROOD_CC_HANDOVER_FINAL` override the
thresholds; `orchestrator/bin/cc-handover-notify.mjs status` shows the state). A row with no stream resumes with `--resume <old> --fork-session` under a new
id; when its transcript is over 25 MB (env `CC_HANDOVER_FRESH_MB` overrides) it
starts fresh with a prompt naming the old id and transcript path instead. Rows are
ticked by default only when active within the last 2 h, not nested under a parent
stream, and not `busy`; the picker row shows the stream name (or `--`), the
`nested` / `busy` / `idle <age>` state, and the transcript size. `--dry-run` prints
the plan and moves nothing; `--yes` takes the default ticks; `--force` also allows
rows whose stream is held by another session. A row whose session-file `status` is
`busy` stays unticked unless ticked by hand. `--check` (`all`/`go`/`zen`/`nvidia`) runs the
gateway check and exits 0 when healthy.

The previous provider-switching modes are retired; use `go`, `zen`, `nvidia`, `cc`,
`status` or `handover`.
