# orchestrator

## Desk train and sign-off reminders

The daemon starts a detached user service for verified ready tickets only on its own clean base
checkout with `"auto_train": true` in `.opencode/board/adapter.json`. It checks the train cap
and batches eligible tickets once per pass. Logs and exit codes live under
`$ORCH_HOME/.config/orchestrator/desk-daemon/autotrain/` (default home directory).
Use `node orchestrator/bin/desk.mjs daemon status` to check the unit or stop reason.
Use `daemon auto-train --pause <repo>` to prevent new starts and `--resume <repo>` to clear
a pause or failure after investigation. The repo can be the checkout path or its directory name.
`ORCH_AUTO_TRAIN=0` disables the entire sweep, including reconciliation.

Refusals observe the same backoff without costing an attempt. Each signed revision gets two counted attempts, separated by
`ORCH_AUTO_TRAIN_BACKOFF_H` hours (default 1). The batch's failed.json still excludes red
revisions. The daemon defers failed verifications for one minute per signed revision. It stops
starting checks after two seconds per pass, allowing the current check its 30-second timeout.
Investigate any push failure before resuming. Only the owner can handle a public-guard
block at a terminal. An active unit older than two hours pages once and keeps its claim.
Train pages, and sign-off reminders that reach no holder or sit on an orphaned stream, wait for the repo's
orchestrator seat. They are desktop notices only when `desk_desktop_notify` is on.

Open owner-signoff and senior requests get up to four reminders at intervals of
`ORCH_SIGNOFF_REPAGE_H` hours (default 3). A resolved ack, newer live signoff, or ready,
shipped or closed ticket ends reminders.

One versioned source for the cross-harness orchestrator (Claude Code + OpenCode) on this machine: slash
commands, the routing rule, role agents, board and worker scripts, session hooks, and the installer that
renders them into each harness's config directory. It lives at `orchestrator/` in the Frood repo; edit there,
run the installer; never hand-edit the installed copies (they are overwritten).

Requires Node >= 22 (`package.json` `engines`). Two npm dependencies, both only for the experimental VS Code runner
(`@microsoft/agent-host-protocol`, `ws`); everything else is plain Node. Run `npm ci` in `orchestrator/` before using it.

## Architecture

```
 orchestrator session            plans, writes Mandates, judges, signs off
        |                        (commands/frood-orchestrator.md, agents/orchestrator*.md)
        v
 board  bin/board.mjs            tickets + locks in <repo>/.opencode/board/; records and
        |                        verifies evidence, never runs work
        v
 workers                         bin/oc-worker.mjs  (headless Codex, Claude Code or OpenCode run;
        |                        subscriptions first, OpenCode as the fallback)
        v
 critic review loop              critic findings -> bin/verdict-gate.mjs (mechanical verdict)
        |                        a critic signs off only if its latest bake-off passed (bakeoffs.json);
        |                        otherwise a paid senior or a human must sign
        v
 the consuming repo's train      (e.g. ops/train.sh) -- the only ship path
                                 (board verify before boarding, board shipped after deploy)
```

- The orchestrator plans and judges; it does not write product code. Workers implement one Mandate in one
  worktree. Critics review; the board re-runs the verdict gate itself and binds every sign-off to the
  reviewed commit sha.
- The board records and verifies evidence only: it does not create worktrees, run the train, send mail or
  check pool health (`docs/designs/board.md`, "Scope").
- Peer-mail carries wake-ups and links; the board, ticket, report and receipt files are the truth.
- Rules the loop enforces (from `bin/board.mjs` and `docs/designs/board.md`): EGM gate for new modules or
  risky scope, 3 counted review rounds by default (the owner can authorize an extension), sign-off bound to the shipped sha, senior review when triggered.

The desktop-app standard is nested sessions: when an orchestrator or ticket command starts the next session it
calls `start_session` so the child nests under it in the sidebar (`parentSessionId`). Orphan notices stay top
level — their parent is dead by definition — and OpenCode is excepted: it has no session tool and keeps opening
tabs by hand.

## What is in here (feature map)

| Area | Where | In one line |
|---|---|---|
| Orchestrate | `/frood-orchestrator`, `/frood-gauntlet` | Discuss, write a plan, then run each module: worker, critic loop, optional senior, board, train. |
| Tickets | `/frood-ticket`, `bin/board.mjs` | A Mandate plus a board ticket plus a plan stream, so another session can pick it up with `/frood-next`. |
| Streams | `/frood-next`, `/frood-handback`, `bin/handoff.mjs` | A stream is leased to a harness. Handoffs survive `/clear`. Streams are repo-scoped by default (`repo_scoped_streams`). |
| Codex | `bin/handoff.mjs --by codex`, `bin/codex-evidence.mjs`, `bin/codex-pace.mjs` | Codex owns stream leases and board tickets natively; its review evidence is bound to the reviewed sha; its weekly windows feed the pace. Project setup (`.codex/`) comes from `bash setup.sh`. |
| Desk | `/frood-desk`, `bin/desk.mjs`, `ops/systemd/` | One watcher follows every stream: wakes holders, relays verdicts, merges signed-off tickets, routes orphan escalations to the repo seat. |
| Gates | `bin/verdict-gate.mjs`, `bin/scope-check.mjs`, `bin/merged-gate.mjs` | Mechanical verdicts, blast-radius scope checks, merged-tree gate before a push. |
| Train | `bin/train-batch.mjs` | Ship every ready ticket with one suite run (scratch merge, serial fallback on red). |
| Routing | `rules/01-orchestrator-models.md`, `bin/router-health.mjs`, `bin/pool-health.mjs` | Role agents pin their models. Health probes pick the first healthy agent per role and skip models that are down. |
| Budget guardrails | `bin/cc-pace.mjs`, `bin/go-pace.mjs`, `hooks/pace-agent-gate.js`, `bin/context-size.mjs` | Weekly-allowance pace models for Claude Code and OpenCode Go, one senior pass per ticket, Sonnet for Mandate sessions, Haiku for EGM reviewers, a context-size guard at module boundaries. |
| Workstation safety | `ops/workstation/` | Priority guard, box-wide suite lock, worker slot caps. See "Workstation guards" below. |
| Learning | `/frood-learn`, `../bin/learn/` | Process-aware review of real session artifacts (receipts, desk logs, peer-mail). |
| Experimental: VS Code Copilot | `bin/vscode-ahp-*.mjs` | See below. |

Details for each script are in the `bin/` table below and in [`docs/designs/`](docs/designs/board.md).

### Experimental: Copilot workers over VS Code's Agent Host Protocol

`bin/vscode-ahp-runner.mjs` can run one worker or critic turn on a Copilot model inside a running VS Code, through
VS Code's local Agent Host Protocol. It is **milestone 1 only**: the transport (`vscode-ahp-transport.mjs`), host
selection and model allowlist (`vscode-ahp-host.mjs`) and a CLI (`agents`, `run`, `resume`, `cancel`). It is not
installed by `manifest.json`, not part of any role chain, and nothing dispatches to it automatically. Not built yet:
the `worker-vscode` / `critic-vscode` agents, Copilot-native subagents and nested chats.

Safety properties it does have: prompts are read from a file and never from argv, connection tokens are never
accepted on a command line and are redacted from logs, the model must be on an owner allowlist
(`~/.config/orchestrator/vscode-copilot.json`), role permissions are sent at session creation (critic: no edits;
worker: edits ask), and a tool call the host approves but the role forbids ends the run with `policy-bypassed`.
Workers use folder isolation and can resume. Critics require a clean Git checkout and worktree support.
The runner gives VS Code a private, shallow copy of the reviewed commit. Include the base diff in the
review prompt if needed. Ignored files and earlier history are absent. A critic session ends after one turn.
Attempting to resume it returns `attach-refused` (7).

Check `isolation.reviewedSha` in the receipt before accepting a review. On detach or uncertain disposal,
the runner keeps the copy at `isolation.retainedPath`. Confirm the host has stopped using it before manual
cleanup. This protects the ticket from ordinary in-tree writes. Absolute paths and symlinks can still
reach outside the copy, so treat the host as trusted.

The `tool_lifecycle` events use a per-turn number to connect tool starts, permission decisions and results.
A failed edit alone does not prove that the host denied it. A successful forbidden edit fails the run (5).

## Install

```
node bin/install.mjs            install; backs up anything it overwrites or removes
node bin/install.mjs --check    report drift; exit 1 if anything differs, is missing or is orphaned;
                                then runs the routing lint (bin/check-routing.mjs)
node bin/install.mjs --dry-run  show what install would do, write nothing
```

Install also registers the `peer-mail` MCP server with Claude Code at user scope (`claude mcp add -s user`),
taking the command from the `peer-mail` entry in OpenCode's `~/.config/opencode/opencode.json`. It does this only
when Claude Code is on the machine (`~/.claude.json` exists); a failing `claude` CLI prints a
warning and the install carries on. `--check` prints `WARN MCP peer-mail …` when the entry is missing or differs,
without failing. `ORCH_SKIP_MCP=1` skips both.

`install.ps1` is a thin PowerShell wrapper: `pwsh install.ps1 [-Check] [-DryRun]` just runs
`node bin/install.mjs` with the matching flag and passes on its exit code. `package.json` also has
`npm run install-harness` and `npm run check`.

Where files go (`manifest.json`, `targets`; `~` is `ORCH_HOME` when set, else the user's home):

| Kind | Claude Code (`cc`) | OpenCode (`oc`) |
|---|---|---|
| commands | `~/.claude/commands` | `~/.config/opencode/commands` |
| agents | `~/.claude/agents` | `~/.config/opencode/agents` |
| hooks | `~/.claude/hooks` | (none) |
| rules | (none) | `~/.config/opencode/rules` |
| skills | (none) | `~/.config/opencode/skills` |

Each entry in `manifest.json` `entries` names a source, a kind and the harnesses it installs to; a source
that is a directory (`skills/frood-model-router-refresh`) is copied recursively. Two sources may not map to the
same target (install errors out).

- **Per-harness rendering.** Markdown sources can carry `cc-only` / `oc-only` tags: a trailing
  `# oc-only` / `<!-- cc-only -->` on a line, or a `<!-- oc-only -->` ... `<!-- /oc-only -->` block. Lines
  tagged for the other harness are dropped, tags are stripped. CRLF is normalized to LF.
- **Managed header.** Every installed `.md` gets a `<!-- managed by Frood ... Edit it there,
  then run install. Local edits are overwritten. -->` line, inserted right after YAML frontmatter (or at the
  top if there is none). Hooks (`.js`) are copied unchanged.
- **Backups.** An overwritten file, or an orphan (installed earlier, no longer in the manifest, which install
  then removes), is first copied to `~/.config/orchestrator/backups/<ISO timestamp>/<path relative to home>`.
- **State.** `~/.config/orchestrator/installed.json` records repo path, short sha (`-dirty` if uncommitted
  changes), time and every installed file; `--check` uses it to find orphans.
- Writes are temp file + rename (`*.orch-tmp`, gitignored). No symlinks or junctions are ever created.

## Layout

| Path | What |
|---|---|
| `agents/` | Role agent definitions (see Routing pools). |
| `commands/` | Slash commands, all under the `frood-` prefix: `frood-orchestrator`, `frood-gauntlet`, `frood-next`, `frood-ticket`, `frood-handback`, `frood-desk`, `frood-harness`, `frood-model-router-refresh`, `frood-egm-*`. `frood-desk`, `frood-orchestrator`, `frood-next`, `frood-ticket`, `frood-handback` and `frood-harness` install to both harnesses; the rest follow `manifest.json`. |
| `rules/` | `01-orchestrator-models.md`, the routing rule. |
| `skills/` | `frood-model-router-refresh/` (OpenCode skill). |
| `hooks/` | Claude Code hooks (below). |
| `bin/` | Scripts (below). |
| `docs/designs/` | `board.md`, the board design (schema, stage machine, commands). |
| `tests/` | `node --test` suites, one per script, plus `fixtures/`. |
| `manifest.json` | Source -> install target map. |
| `install.ps1` | PowerShell wrapper for the installer. |

`bin/`:

| Script | Purpose |
|---|---|
| `install.mjs` | Installer and drift check (above). |
| `mcp-register.mjs` | The installer's peer-mail MCP step: reads OpenCode's entry, registers it with Claude Code at user scope (above). |
| `desk.mjs` | The desk CLI: `status`, `watch --events [--by cc|oc] [--interval 30] [--once] [--takeover] [--until-event <sec>]`, `step <stream> <key> [--by cc|oc]`, `verdict`, `merge-check`. `--until-event` blocks until an event arrives (exit 0) or the deadline passes (exit 4). `--by` skips streams the other harness holds (`step` prints `HELD <stream> <holder>`). The critic round for a re-dispatched worker run is floored by the run id, findings files on disk and board lap (counted rounds this lap after the last reopen floor); an INVALID verdict can be superseded by `verdict:<run>@<n>` on the same sha; `merge-check` accepts a patch-identical rebase. |
| `dispatch.mjs` | `status` subcommand: one status line of the sessions and runs the orchestrator is managing — active board tickets, matched oc-worker runs and stream ages — as a `--json` document or a ≤120-char `--line` segment for the Claude Code statusline; `plan` and `cap` output unchanged. `--session <sid>` keeps only the tickets that session holds. The `mods/dispatch-status` mod shows that per-session line as its status entry (desktop footer) (installed to `~/.claude/frood-mods/`, loaded via `CLAUDE_CODE_PLUGIN_DIRS`). |
| `check-routing.mjs` | Routing lint: every OpenCode model ID is in live `opencode models`; no "Dropped" model in dispatch files; Claude Code model values are aliases; no bare "CC" in `rules/`. Exit 1 on failure. |
| `board.mjs` | Ticket board CLI: `create`, `egm`, `claim`, `heartbeat`, `attach`, `round`, `signoff`, `gates`, `ready`, `verify`, `shipped`, `reopen`, `watch`, `status`, `release`, `fail`, `unblock`, `quarantine`. `--help` lists them. |
| `oc-worker.mjs` | Launch one headless OpenCode agent run (worker, critic, scout, senior); writes the final text, an events file and a receipt; machine-wide worker slot cap (`WORKER_SLOTS=N` fixed, or dynamic `WORKER_SLOTS_MIN`..`WORKER_SLOTS_MAX` from 5-minute load via ORCH_PROC_ROOT); decisions logged to `slot-decisions.log`; opencode children are nicened to 10 on non-Windows. While waiting for a worker or Nvidia slot it prints stderr lines naming the holders and registers the run as `queued`; the receipt gains `queued_s`. `--idle-min` defaults to 6 and `--resume` to 3 for `*-nvidia` agents (20 / 1 otherwise); explicit flags win. A stall with exactly one live descendant older than the idle window kills that tool child (not opencode) and restarts the silence clock; if opencode stays silent, the next stall kills it and the nudge names the stopped command. `--fallback` chain; `--ticket/--owner` attaches to a board ticket. |
| `verdict-gate.mjs` | Mechanical verdict for critic findings: needs a VERDICT line and a BLAST RADIUS section; a blast line whose FIRST word is UNREQUESTED (any case) forces CHANGES_REQUESTED; unchanged/intended as the first word followed by a separator or end of line does not count; old-format lines use the separator walk plus the no-dash fail safe; any `[blocker]`/`[major]` finding forces CHANGES_REQUESTED — except a numbered recap referencing a prior finding (`r<N> finding <M>` / `r<N>#<M>`) with an uppercase `FIXED`/`RESOLVED` and no negation, which counts as resolved; and a line re-listed as `fixed`/`resolved` right after the first status separator with no negation after it, which also counts as resolved —; `--free` turns APPROVED into APPROVED_FREE. Exit 0 approved, 1 changes, 2 invalid. |
| `pool-health.mjs` | Library: which models are down (quota, unavailable), stored in `~/.config/orchestrator/pool-health.json`; also reads the provider policy in `~/.config/orchestrator/providers.json`. Shared by `oc-worker` and `router-health`. |
| `router-health.mjs` | Self-correcting routing check: per role chain, which agent to dispatch first and why others were skipped; `--probe` / `--probe-all` live probes; `--if-stale <hours>`; `--decide <provider> routed\|ignored\|free-only --allow "<glob>,..."` records an owner provider decision. Never promotes a model outside its chains. |
| `chains.mjs` | The one source of every role chain (`CHAINS`) and the pool profiles (`PROFILES`: `auto`, `claude`, `codex`, `opencode`). `ORCH_SUBSCRIPTION_FIRST=0` falls back to the OpenCode-only order. |
| `codex-pace.mjs` | Codex weekly pace from local usage metadata (`status --json`); an over-budget Codex drops out of the subscription heads. |
| `codex-evidence.mjs` | Reads local Codex history without starting a turn, and binds a Codex review to the sha it reviewed. |
| `kaggle-probe.mjs`, `kaggle-wake.mjs` | The opt-in Kaggle box: a health probe that inserts `worker-kaggle` / `critic-kaggle` only while the box answers, and `--kaggle` to wake it. |
| `handoff.mjs` | Module-boundary handoff for `/clear` then `/frood-next`: `write`, `show`, `consume`, `claim`, `release`, `note`, `ack`, `done`, `child`, `pool --stream <n> <auto\|claude\|opencode>` (pins the stream's `pool_profile`) and `tombstone <name> --by human --note <text>` (records a stream that is already gone, so its escalations stop counting). `claim`/`release` take `--by cc\|oc\|codex`; Codex also needs `--session <thread UUID>`. Pointer in `~/.config/orchestrator/handoff.json`, stale after 72 h; the prose lives in the plan file's `## Handoff` section. Repo-scoped: `show`/`claim`/`consume` only see streams of the main checkout root of the cwd's repo (`repo_scoped_streams`, default true, resolved worktree-proof via `git rev-parse --git-common-dir`); `show --stream <n>`, `claim`, `consume` of a foreign repo's stream exit 7 (`/frood-ticket <repo> <task>` then stop); `claim` records `held_repo`. `list`/`list --json` keep the global view. `--all-repos` on `show` lists everything (read-only). |
| `wt-finish.mjs` | Remove a merged worktree: `node bin/wt-finish.mjs <worktree> [--base <ref>] [--delete-branch] [--dry-run] [--json]`. Kills only MCP servers whose cwd is inside it (`mcp_server.py`, `opencode-peer-mail`; decided from the program and its script argument, `ORCH_WT_MCP_PATTERNS` replaces the patterns), refuses (exit 4) when any other process holds it, refuses (exit 5) a nested worktree, an unreadable process listing, or a link it could not unlink, and unlinks every untracked symlink/junction in the tree before `git worktree remove` can follow one. |
| `no-window.mjs` | Preloaded side-effect module: makes child processes hide their console window on Windows. |

`hooks/` installs to `~/.claude/hooks`. Configure the events separately in each harness.
(Frood's project hooks under `.claude/hooks/` are a different set: `bash setup.sh` registers them for Codex in the
project's `.codex/hooks.json`.) Codex shares the peer-mail identity hook with Claude Code. After installation, merge these
entries into `~/.codex/hooks.json`, keeping any existing hooks, and review the commands
for trust in the Codex TUI.

```json
{
  "hooks": {
    "SessionStart": [
      { "hooks": [{ "type": "command", "command": "node ~/.claude/hooks/peer-mail-session-id.js" }] }
    ],
    "UserPromptSubmit": [
      { "hooks": [{ "type": "command", "command": "node ~/.claude/hooks/peer-mail-session-id.js" }] }
    ]
  }
}
```

Start a new Codex session and check that its injected id appears as `[codex]` in
`peer_sessions`. Use that id as `for_session_id` with `peer_inbox`, `peer_read` and
`peer_ack`. The wake hook and notice relay remain Claude Code only.

| Hook | Purpose |
|---|---|
| `peer-mail-session-id.js` | SessionStart registers the peer, injects its id, lists unread subjects excluding `notice:` rows and counts skipped notices. UserPromptSubmit refreshes registration and lists only unread non-notice mail. Neither event marks mail read. |
| `peer-mail-wake.js` | Stop hook with `{"type":"command","command":"node ~/.claude/hooks/peer-mail-wake.js","asyncRewake":true,"timeout":86400}`: polls the mailbox every `PEER_WAKE_POLL_MS`. A message whose subject starts with `notice:` (case-insensitive, after optional whitespace) never wakes — it is marked announced and appended as one JSON line `{at, id, from, subject}` to `${ORCH_HOME||~}/.config/orchestrator/notices.jsonl`. Any other unread mail prints the messages and exits 2, which wakes the idle model via asyncRewake. Single instance per session (pid file in `${ORCH_HOME||~}/.config/orchestrator/peer-wake/`), `announced` is the still-unread set (no cap), exits 0 after `PEER_WAKE_MAX_MIN`. Not read-only (writes notices.jsonl), never throws. |
| `orchestrator-handoff.js` | SessionStart: announces a pending handoff so the owner only types `/frood-next`. UserPromptSubmit: names the session tab after the work on `/frood-next` and `/frood-gauntlet` (wire it under both events). |
| `cross-harness-statusline.js` | Two-line statusline plus HTML/text/JSON dashboard (`--html`, `--text`, `--json`). |
| `pace-agent-gate.js` | Claude Code PreToolUse, `{"matcher":"Agent&#124;Task",…}`: while the pace is OVER it denies (a) role agents worker/worker-strong/critic/senior and (b) built-ins (general-purpose/Explore/Plan/claude, or absent) whose model is not exactly `haiku`; scout, haiku-pinned calls and learn-* pass in every state. A `PACE_GATE: guarded <non-empty reason>` prompt line releases critic/senior and built-ins only — never worker/worker-strong. `pace-gate.off` (`<ORCH_HOME or ~>/.config/orchestrator/pace-gate.off`) allows everything and is not logged. Fails open: any pace-read error, timeout or missing cc-pace exits 0 with no output. Appends one line per deny/override to `pace-gate.log`, rotated to `pace-gate.log.1` at 1 MiB; never logs the prompt. |
| `package.json` | Marks the directory CommonJS (`{ "type": "commonjs" }`); not installed. |

## Per-repo adapter: `.opencode/board/adapter.json`

The board needs one committed file per repo. Missing file = exit 2. Keys are required unless marked optional
(`bin/board.mjs` validates them on load; `docs/designs/board.md` has the schema).

| Key | Type | Used by `bin/board.mjs` as |
|---|---|---|
| `base` | string | Ref a ticket branches from; `claim` stores `git rev-parse <base>` as `base_sha`, and refuses if it does not resolve. |
| `branch_prefix` | string | Ticket branch = `branch_prefix` + ticket id (also in the `READY` wake-up line). |
| `gates` | array of argv arrays, >= 1 | Commands run by `board gates` (cwd = worktree, no shell, 20 min cap each, stops at first failure); `ready` requires each to have exit 0 at the signed-off sha. |
| `egm_paths` | array of globs | A ticket scope matching any glob adds the `data-model` EGM trigger, so EGM approval is required before `claim`. |
| `guarded_paths` | array of globs | A scope (at create) or changed file (at `round`, from `git diff --name-only <base_sha> HEAD`) matching any glob makes senior review required. |
| `stale_minutes` | number > 0 | Liveness threshold for `watch` and for breaking a stale ticket lock; must exceed the oc-worker timeout. |
| `test_suffixes` | optional non-empty array of strings | File suffixes this repo's train can run (Frood: `.py`, `.test.mjs`, `.test.js`). When set, `create`, `scope` and `ready` refuse a changed-expectation blast-radius test without one of them. When absent, only a missing test path is refused, so a vitest repo is not held to Frood's runner. |
| `awaiting_owner_hours` | number > 0, optional | Hours since the last action other than `watch` before a ticket waiting for signoff or gates/ready blocks as `stale-awaiting`. Defaults to 72. |

Example (a consuming repo, shipped):

```json
{"base":"origin/main","branch_prefix":"feat/","gates":[["python","-m","pytest","tests/test_atlas.py","-q"]],"egm_paths":["**/migrations/**","alembic/**","**/auth*","**/billing*","**/wallet*"],"guarded_paths":["**/auth*","**/billing*","**/wallet*","alembic/**","ops/**"],"stale_minutes":45}
```

### How to add a repo

1. Commit `.opencode/board/adapter.json` with the six required keys above (plus `test_suffixes` if your train runs
   only some file types, and `awaiting_owner_hours` if 72 hours is the wrong amount of patience).
2. Optionally add an `ops/board.sh` shim in the consuming repo that forwards to this repo's `bin/board.mjs` (`node <orchestrator>/bin/board.mjs "$@"`); Frood itself calls the script directly.
3. Wire the consuming repo's train (Frood's own is `ops/train.sh`): `board verify <id> --sha <branch head>` at boarding
   and on each lap, refusing on non-zero; `board shipped <id> --sha <sha>` after a verified deploy. When the train
   refuses a ready ticket's sha, `board reopen <id> --owner <s> --harness <h> --note <why>` returns it to `working`
   (same id and branch; its signoffs are invalidated, so the fix needs a new round, signoff and gates).
4. Gitignore the runtime state: `.opencode/board/tickets`, `.opencode/board/locks`,
   `.opencode/board/.board.lock` (the design also lists `.watch.json` there as gitignored).
5. The board finds the repo root from any worktree via `git rev-parse --git-common-dir`, so nothing else is needed.

## Routing pools

Use `bin/oc-worker.mjs --role worker` for Codex-first writing and `--role critic --writer <receipt agent>` for review. Claude Code reviews first unless Claude Code wrote the change, in which case Codex reviews first. An over-budget subscription drops out independently. Unknown pace keeps the subscription eligible. OpenCode fallbacks run Go → Zen free → Nvidia.

`bin/router-health.mjs` reports both paces and effective chains. `node bin/codex-pace.mjs status --json` shows the Codex windows. Set `ORCH_POOL_PROFILE` to `codex`, `claude` or `opencode` for a single harness. Set `ORCH_SUBSCRIPTION_FIRST=0` for the previous auto policy.

`rules/01-orchestrator-models.md` is the only place with model IDs, prices and allowances. Do not copy them
elsewhere; `bin/check-routing.mjs` lints the dispatch files against it. Role agents (`agents/`; each pins its
own model so a spawn cannot inherit the orchestrator's):

| Agent | Role |
|---|---|
| `scout` | Cheap read-only search; file:line evidence, never edits. |
| `worker` | Routine code worker: one Mandate, one worktree, tests, commit, report. |
| `worker-strong` | Same contract, for harder tickets. |
| `worker-nvidia` | Same contract; free tier (cannot sign off). |
| `worker-free` | Zen free fallback before Nvidia. |
| `worker-qwen4-free`, `critic-qwen4-free`, `scout-qwen4-free` | Qwen4 35B A3B on Nvidia, $0 and vision-capable; the critic sits behind the bake-off-proven `critic-free`. |
| `critic-go` | Go-hosted paid critic (DeepSeek), right behind `critic` in the OpenCode part of the chain; its verdicts count normally. |
| `worker-kaggle`, `critic-kaggle` | Opt-in Kaggle box; in no static chain, inserted only while its probe answers. |
| `codex-worker`, `codex-worker-strong`, `codex-critic` | Codex subscription heads, run by `oc-worker` (not files in `agents/`); model from `codex.models` in `usage-limits.json`, else the Codex CLI default. |
| `cc-worker`, `cc-worker-strong`, `cc-critic`, `cc-senior` | Headless Claude Code subscription heads, run by `oc-worker`. |
| `critic` | One review pass of a diff against the Mandate; APPROVED or CHANGES_REQUESTED with file:line findings; never edits. |
| `critic-free` | Free-tier critic; its APPROVED counts only via `verdict-gate --free` plus a paid or human sign-off. |
| `senior` | Final blockers-only review of an already critic-approved diff, when a critic or the ticket asks for it. |
| `orchestrator` | Runs one ticket end to end headless (worker, critic, senior loop). |
| `orchestrator-free` | Last-resort free orchestrator; its tickets end READY and need human or senior review. |

`scout`, `worker`, `critic` and `senior` install to both harnesses. See `manifest.json` for the complete list of role variants and their targets.
Availability: `bin/router-health.mjs` (per-role first healthy agent, `--probe`, `--decide <provider> ...`
for provider policy) on top of `bin/pool-health.mjs`. Session continuity across `/clear`: `bin/handoff.mjs`
with the `/frood-next` command. Refreshing the table: `/frood-model-router-refresh`.

## Tests

```
npm test
```

### Test safety

For focused runs use `node --import ./bin/no-window.mjs --import ./tests/support/run-tmp.mjs --import ./tests/support/real-home-guard.mjs --test --test-isolation=none tests/zz-real-home-canary.test.mjs`.
The guard gives tests and their children a private home even after a fixture unsets `ORCH_HOME`.

Machine rule: agents run at BelowNormal priority and only one heavy run at a time (the laptop is shared by
every agent and was hard-restarted once by parallel suites). Never raise priority to speed a run up.

## Harness parity

`frood-desk`, `frood-orchestrator`, `frood-next`, `frood-ticket`, `frood-handback` and `frood-harness` install to both harnesses; the others are harness-specific (see `manifest.json`).

### Taking a stream over and handing it back

A stream is leased to a harness (`cc` or `oc`), not to a session: `/frood-next <n>` claims it with `handoff.mjs claim`. If
the other harness holds it, `/frood-next` asks the owner and takes it over only on a yes; the other side's `write`, `note`
and the `/frood-orchestrator` lease guard then refuse it. `/frood-handback <n>` writes the handoff, stops this harness's desk
watcher and releases the stream to the other harness, which picks it up with `/frood-next <n>`.

### Repo desk seat

The top-level orchestrator is the interface for desk notices. The owner chose to let even urgent
items wait when no session is available. Holder and nested-parent mail still go directly to them.
Use `node orchestrator/bin/desk.mjs seat claim --session <peer-mail-id> [--repo <dir>]`
from a top-level session. Linked worktrees share the main checkout's seat. Use `seat heartbeat`
and `seat release` with the same flags. A live holder blocks takeover unless you use `--force`.
Activity in peer-mail, OpenCode or a heartbeat keeps a seat live for `ORCH_SEAT_LIVE_MIN` (120 by default).

`seat show [--repo <dir>] [--json]` lists the holder and unsent items. The daemon batches up to
20 per tick, urgent first. Digests wait for `ORCH_DIGEST_MIN`. The queue keeps 200 per repo,
evicting oldest digests first, and expires entries after seven days. Read delivered mail in the
session inbox. To restore watcher and desktop paging use `settings.mjs set desk_desktop_notify true`
or `ORCH_DESKTOP_NOTIFY=1`.

The two harnesses legitimately differ in three places:

- **Watcher**: Claude Code uses `Monitor`; OpenCode blocks on `node {{ORCH_REPO}}/bin/desk.mjs watch --events --by oc --until-event 1800`.
- **Critic**: Claude Code spawns `Agent(subagent_type: "critic")`; OpenCode runs `node {{ORCH_REPO}}/bin/oc-worker.mjs --agent critic …`.
- **Background launch**: Claude Code uses `run_in_background`; OpenCode uses `shell` with `background: true`.

Streams and `desk-watch.lock` are harness-agnostic, so a stream started in one harness is finished by a desk in the other — one desk at a time across both.

OC commands now install to `~/.config/opencode/commands/`; the legacy singular `command/` copies are removed by install (and backed up).

## Desk housekeeping — *so the owner does not have to*

On 2026-12-16 the owner asked why a zombie ticket needed a human to close it. Fair question. The desk daemon now does
the chores itself:

- **Zombie sweep.** Each tick (throttled by `ORCH_SWEEP_EVERY_S`) runs `board.mjs watch`: a `working` ticket whose
  worker is dead, with stale output and a stale heartbeat, goes to `blocked` after two sweeps, and the stream holder
  gets one page.
- **A fair start queue.** `sweepStartQueue` starts the row it tried least recently (never-tried rows first), and a
  held row backs off (`ORCH_START_EVERY_S * 2^fails`, capped at `ORCH_START_BACKOFF_CAP_S`). A handful of held tickets
  can no longer starve everything queued behind them.
- **An honest escalation ledger.** `desk status` stops counting escalations for child records, resolved acks,
  confirmed prunes and tickets that are shipped or closed. Pruning a done stream (more than 14 days old) writes a
  tombstone under `streams/.pruned/` before deleting the pointer. A stream that vanished another way can be
  tombstoned by hand: `handoff.mjs tombstone <name> --by human --note <why>`. A live pointer always wins over an old
  tombstone, so reusing a stream name cannot hide its pages.
- **Patience with humans.** A ticket that is only waiting for a sign-off, gates or `ready` no longer blocks as stale
  after two missed heartbeats. It gets `awaiting_owner_hours` (72 by default) before `watch` gives up on it.
- **Quiet holds.** A queued ticket that is merely waiting its turn goes to the orchestrator's digest, not to the
  owner's desktop.
- **Resumed runs stay attached.** When the desk resumes a worker it passes the ticket and owner, so the board knows
  the new process is alive and does not declare it dead while it is typing.
- **Moved heads.** A sign-off for an older commit no longer makes a ticket look finished: the branch head has to be
  the commit that was signed.

## Off-switches

- `~/.config/orchestrator/dashboard.off` (empty file): `hooks/cross-harness-statusline.js` stops its
  background dashboard rebuilds and `bin/oc-worker.mjs` skips its dashboard kick (use it if console windows flash). Delete the file to re-enable.
- `ORCH_MAIL_LIVE_H` (default 24): the peer-mail badge counts only unread mail whose recipient was active
  within this many hours; mail to sessions that have gone quiet is reported as idle, not counted.
- `ORCH_ORPHAN_MIN` (default 60): minutes of holder silence after which an escalation on a held stream counts as
  orphaned and the daemon pages the owner once (see `docs/designs/desk-daemon.md`, "Orphaned streams").
- `ORCH_LAUNCH_CMD`: command the orphan notice action runs (`sh -c`, `{stream}` and `{harness}` substituted, plus
  `{session}` — the holder session id, empty when there is none); overrides `launch.json`. Without it the action
  follows `~/.config/orchestrator/launch.json` (`{"mode": "desktop"|"terminal"|"custom", "cmd"?}`), written at setup by
  `ops/systemd/install.mjs` / `setup.sh` and changed with `node bin/launch-config.mjs --set desktop|terminal|custom
  [--cmd "<tpl>"]` (no args prints the effective mode). `desktop` opens the Claude desktop app via
  `claude://code/new?q=/frood-next <stream>&folder=<repo>`; `terminal` runs `xdg-terminal-exec -- claude "/frood-next
  <stream>"`. OpenCode-held streams always use `opencode --prompt` in a terminal. With no file the mode is detected
  (desktop if `xdg-mime query default x-scheme-handler/claude` has a handler).
- Orphan notices: when a holder session still exists (idle, waiting on the owner) the notice reads
  "<stream>: N escalation(s) waiting on you — session \"<title>\" idle <age>" and the button reads `Open session`;
  terminal mode resumes the holder (`claude --resume <id>` / `opencode --session <id>`) instead of opening a new
  session, and desktop mode opens the app without a new session. When the holder session is gone the text and plan
  are unchanged ("no live session", "Resolve in new session" → `/frood-next <stream>`). Escalations whose board
  ticket is `closed` or `shipped` are no longer reported as open (a missing ticket stays open).

## Fresh successor sessions

A long session gets slower and costlier every turn, because it re-reads its whole context. So when a top-level
orchestrator session finishes a stream (DONE) and the follow-on work is a new plan or version, or when it has done
several modules in one session, it hands off to a fresh session instead of carrying on. This wins over
auto-starting the next nested module, and it only fires when nothing is in flight (no live worker run, no open
owner question, status READY or DONE):

- It writes the handoff (plan file `## Handoff` and the stream handoff), then starts a fresh top-level successor
  whose first message is `/frood-next <stream>`, and tells you the old session can be closed.
- In the desktop app the successor is detached at once, so it is not nested and is not archived with the old
  session. On a turn started by an automated event the app cannot start sessions; you get a card instead, and the
  successor starts (and is detached) when you click it or say go.
- In OpenCode (and terminal `claude`) the successor is a fresh tab whose first message is `/frood-next <stream>`.
- A nested session never starts a successor; it reports to its parent.

Turn it off with `node bin/settings.mjs set fresh_successor false`.

`repo_scoped_streams` (default true) scopes `handoff.mjs show`/`claim`/`consume` and the desk's holder mail to the
main checkout root of the cwd's repo (resolved worktree-proof via `git rev-parse --git-common-dir`); `show --stream
<n>`, `claim`, `consume` of another repo's stream exit 7 (`/frood-ticket <repo> <task>` then stop). `settings.mjs set
repo_scoped_streams false` restores today's global behaviour.

## Workstation guards (Linux)

The laptop is shared by every agent, and concurrent full suites (pytest with a headless Chromium, vitest at
`cpus-1` forks, `tsc`, `make check`) once drove the 1-minute load average to 15.75 on an i3-1215U. Three guards
close the gaps, installed by `node bin/install.mjs` on Linux:

### Agent priority guard

`orchestrator/ops/workstation/agent-priority.mjs` is installed to
`~/.local/lib/frood-workstation/agent-priority.mjs` and run as the systemd user service
`frood-agent-priority.service` (`Restart=always`). It loops every 15 s (`FROOD_WS_INTERVAL_MS` overrides) and
renices every thread of every agent process tree to nice >= 10, never lowering a nice value and never touching a
non-agent tree.

Agent roots are matched by name (`claude`, `opencode`, `codex`, `gemini`, `aider`, `cursor-agent`, `copilot`,
`copilot-runtime`, `goose`, `amp`, `.exe` stripped) or by interpreter (`node`/`bun`/`python`/`python3`/`deno`)
whose argv names an agent package (`@openai/codex`, `@google/gemini-cli`, `@github/copilot`, `opencode-ai`,
`@sourcegraph/amp`, `aider`, `claude-code`). A shell or `grep`/`rg` never becomes a root through its arguments,
and anything under `/usr/lib/claude-desktop/`, `/opt/Claude` or `/usr/lib/electron*` (the Claude desktop UI) is
never a root — Claude Code under `~/.config/Claude/claude-code/` matches by name instead.

The proc root is `ORCH_PROC_ROOT || /proc` (the same name `slots.mjs:21` uses). The pause file is
`~/.local/state/frood-workstation/priority-guard.off` (state dir overridable with `FROOD_WS_STATE`); while it
exists a pass does nothing. `--once` runs one pass and prints what it lowered. The log is
`~/.local/state/frood-workstation/priority-guard.log`, rotating at 512 KB. `oc-worker.mjs`'s own nice-10 on
opencode children is unchanged — this guard is the box-wide equivalent for every agent tree.

### Box-wide suite lock

`orchestrator/ops/workstation/suite-lock.sh` is installed to
`~/.local/lib/frood-workstation/suite-lock.sh`. It is the same arrival-order queue / heartbeat / two-read stale
break / token-checked release as the per-repo locks, but the root is `SUITE_LOCK_ROOT`, defaulting to
`~/.local/state/frood-workstation/suite-lock`, so every repo on the box shares ONE lock and one queue. `SUITE_LOCK=0`
skips it (loudly) for emergencies; `POLL`, `BEAT`, `STALE`, `WAITER_STALE` and `REPORT` are overridable.

`make test` now waits for the box-wide lock before running pytest; `SUITE_LOCK=0 make test` bypasses it. `make
check`'s lint step is not locked, and its test step takes the lock once. `FROOD_SUITE_LOCK_HELD=1` stops a nested
`make test` spawned under pytest from deadlocking. Frood had no suite lock before; `make check` never queued.

If `SUITE_LOCK_ROOT` and `HOME` are both unset and no passwd home exists, or the lock root cannot be created,
`suite_lock_acquire` fails fast: it prints an `==> suite lock: ERROR:` line to stderr and returns 2 instead of
waiting forever, so `make test` exits at once (`suite_lock_acquire … || exit 1`).

A held box-wide suite lock is bounded load, not a reason to cut workers to the floor of 2: while
`<suite-lock>/held/owner` is younger than 300 s, `orchestrator/bin/slots.mjs` treats the sample as
`suiteLockHeld` — it ignores the load5 rule and raises the PSI clear ceiling to `SLOTS_SUITE_CPU_CEIL`
(default 40, the memory rule stays), then applies a memory ceiling in dynamic mode
`max(cfg.min, held + floor((MemAvailable - 4 GiB) / SLOTS_WORKER_GIB))` (`SLOTS_WORKER_GIB` default 0.8)
so the cap never falls below `WORKER_SLOTS_MIN`; a fixed `WORKER_SLOTS=N` wins outright and is untouched. The decision log, dispatch's advisory cap and desk status
name it as `suite held` / `mem ceiling` in the reason text.

### Recommended parallelism caps (documented, not enforced)

None of Frood's runners are capped by this ticket; set these where you run them:
- vitest: `maxWorkers: process.env.VITEST_MAX_WORKERS ?? '50%'`
- pytest-xdist: `-n` ≤ 4

Frood's own `make test` has no xdist, so it is unchanged.

## Worktree fence

Workers must not write outside their own worktree. `bin/oc-worker.mjs` enforces this with the `bin/worktree-fence.mjs`
module (no opencode, no slots — pure logic), wired into every headless run.

### Detection

Two independent checks run on every attempt:

**B) Exact (from the run's own events).** After each attempt, scan the events the run wrote (`<out>.events.jsonl`)
for write-file `tool_use` parts (`edit`, `write`, `patch`, `multiedit`, and any tool with `filePath` or `path` plus
text). OpenCode 2.4.1 emits `{ type: "tool_use", part: { type: "tool", tool: "edit", state: { status, input: { path,
oldString, newString } } } }`. Paths are resolved against `--dir` (lexical path first, then realpath, so a symlink like
`D/.venv` that points outside is never an escape) and compared against the allowed roots: `--dir`, the directory of
`--out`, `os.tmpdir()`, `/tmp`, and — when `--report` is given — the report's directory.

**C) Backstop (main checkout, attribution not exact).** If `--dir` is a linked worktree (`git -C <dir>
rev-parse --git-common-dir` differs from `--git-dir`), the main checkout is the parent of the common dir. A
`git status --porcelain -z` snapshot is taken before the run and again after each attempt. Paths that turned dirty
during the run are `suspected`: never reverted (another session may own them), only warned about.

### Response

For each exact escaped path inside the main checkout's git tree:
- its `git diff` is appended to `<out>.escaped.patch` (created if needed);
- if it was clean in the pre-run snapshot, it is restored with `git -C <main> checkout -- <path>`;
- if it was already dirty before the run, it is left alone and listed in `escaped.left`.

Paths outside any git tree are recorded only.

The receipt gains an `escaped` field (`paths`, plus `restored`, `left`, `suspected` when non-empty) and an
`errors[]` entry starting with `escaped-worktree:`. A run with exact escapes exits non-zero (status 5, receipt
`exit: "escaped-worktree"`) so the desk escalates instead of sending it to a critic. This also replaces status 4
for a timed-out or stalled run; a run killed by a signal keeps the signal's exit code. Only a completed write counts:
an attempted-only escape is recorded with the run's own exit. Suspected-only results are a
warning in the receipt; the exit is unchanged. Git failures never throw — they become receipt notes.

### Prevention

**Prompt footer.** `oc-worker` appends a paragraph: "Your worktree is `<D>`. Create and edit files only under it
(plus the report folder). A path outside it, such as `<main>/orchestrator/…`, is another checkout's copy: read it if
you need to, but make the edit to the same relative path under `<D>`." The `<main>/…` example is included only when
a linked worktree / main checkout was found.

**OpenCode edit permission (default off).** `ORCH_EDIT_FENCE=1` merges a per-run OpenCode config into
`OPENCODE_CONFIG_CONTENT`:
```
{"permission":{"edit":{"*":"deny","<D>/**":"allow","<report-dir>/**":"allow","/tmp/**":"allow"}}}
```
It is opt-in because no live pool was available to verify it with one real `opencode run`. Unit tests cover the
config text and the merge only. Set `ORCH_EDIT_FENCE=0` to explicitly opt out.
