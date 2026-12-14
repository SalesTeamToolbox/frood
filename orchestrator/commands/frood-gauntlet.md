---
description: Execute one plan module under the realistic gauntlet with receipts (any repo)
argument-hint: "[plan-path] [module]"  # cc-only
---

Run one module from the plan file: `/frood-gauntlet [plan-path] [module]`. One module
per run. Repo-specific conventions (base branch, gates, deploy) come from that
repo's instructions (`CLAUDE.md` / `AGENTS.md` / `.opencode/*-notes.md`) and its
board adapter (`.opencode/board/adapter.json`, when present), which override this file.

## Arguments

This run's arguments: $ARGUMENTS

- Plan path (first argument): the plan file for this run. Accepts a repo plan
  (`.claude/plans/plan-<slug>.md` or `.opencode/plans/plan-<slug>.md`) or a Plan-mode
  plan (`~/.claude/plans/<slug>.md` or `~/.opencode/plan/<slug>.md`).
  Module: the second argument.
  If either is omitted, ask which plan and which module — never guess.
- If the command is unknown in this session (no `/frood-gauntlet` resolves), stop and ask
  the user — do not improvise a workflow under its name.

## Preconditions (refuse if unmet)

- On an isolated branch for this unit of work (worktree where the repo uses them).
- The worktree is FRESH: after `git fetch origin <base>`, `git merge-base --is-ancestor origin/<base> HEAD`
  succeeds (a repo's create-worktree script may branch from a stale local ref — check, don't trust).
  Quote the base sha. A fresh `--stream` worker run is refused by `oc-worker` itself (exit 10, before
  `queued`/spawn) when the tree is stale or dirty. Reads for planning/review come from this worktree or
  `origin/<base>`, never a shared checkout.
- The repo's boundary gates green BEFORE touching guarded paths.
- No uncommitted work in the files you will touch. Another session's work: stop and
  tell the user, do not edit around it.

## Worktree discipline

- `cd` does not hold between calls. Verify the tree once per edit sequence with
  `git rev-parse --show-toplevel`, then use that absolute path (or `git -C <tree>`)
  for every command. A wrong workdir writes into the wrong tree — check before
  editing, and if an edit lands outside the worktree, revert it there first.

## Shell discipline (Windows)

- pwsh has no `head`/`tail`, and a pipe returns the last command's exit status, so
  piping through `tail` both breaks and masks failures. Never pipe through them:
  use `Select-Object -First/-Last`, or run shell work in Git Bash where `.sh` scripts live.
- Quote gate output, don't summarize counts from memory.

<!-- cc-only -->
**Claude plan usage (Claude Code desktop only).** At session start, before each dispatch and at each module
boundary, call the `get_usage` tool and write its JSON through
`tee {{HOME}}/.config/orchestrator/cc-app-usage.json` before piping it to
`node {{ORCH_REPO}}/bin/cc-usage.mjs snapshot --from-app -` (equivalently, write the file then import it).
Skip silently where the tool is absent or the call fails; never block on it. This only makes future app
snapshots available to the deterministic desk tick — it does not create data when `get_usage` is unavailable.
<!-- /cc-only -->

## Reviews and model budget (owner rule 2026-12-11)

- **Senior: one pass per ticket**, only when the diff touches a guarded path (the adapter's `guarded_paths` /
  `egm_paths`) or a money/tenancy trigger. Never re-run it after critic or senior fix rounds: the worker fixes the
  blockers, the critic verifies the fixes, and you merge the reviewed sha. Record the pass with
  `board.mjs signoff --by senior` (APPROVED or CHANGES_REQUESTED); a second one is refused without
  `--override "<reason>"` (owner's call), and `board ready` carries the pass once a paid critic signs the fixed sha.
<!-- cc-only -->
  Claude Code: `Agent(subagent_type: "senior")` (Fable, effort medium), once.
- **EGM reviewers on Haiku.** The in-gauntlet review loop (`/egm:egm-review-loop <changed files>`) and any other EGM
  dispatch passes `model: "haiku"` explicitly to every reviewer: the plugin's agents are `model: inherit` and would
  run on Opus.
- **No subagent on Fable or Opus except `senior`**; built-in types get `model: "haiku"` or `model: "sonnet"`.
- **This session runs on Sonnet** when it implements a Mandate; a `start_session` it makes passes `model: "sonnet"`.
- **Context guard:** at the module boundary run `node {{ORCH_REPO}}/bin/context-size.mjs`; on `OVER` (exit 3, past
  ~200k) write the handoff and ask for a fresh successor instead of starting the next module here.
<!-- /cc-only -->
<!-- oc-only -->
  OpenCode: `subagent({ agent: "senior" })`, once. EGM reviewers use the models pinned in the `frood-egm-*` wrappers.
<!-- /oc-only -->

## Per-module loop

1. Build on the existing stack (reuse, do not greenfield).
2. Focused tests for the module, in the repo's own runner (pytest / vitest /
   `npm test` — detect, don't assume). For orchestrator/ code: `node orchestrator/bin/affected-tests.mjs --run`.
3. Live smoke (two windows/sessions where stateful) + soak per the plan's pass bars.
4. Reconnect/kill: restores state, no duplicates.
5. Adversarial: injection via user inputs; privileged actions refused at the enforcement
   layer, not just the UI; tenant/customer data scoped correctly.
6. Failure analysis -> refine -> re-run until the pass bars hold.

Stop the module only when its gates pass. No fantasy concurrency or latency targets;
fit the plan's pass bars to the actual infra.

## Multi-repo tasks

One worktree and one receipt per repo. Per-repo gates, per-repo deploy truth. Land each
repo in its own commit(s); never mix trees in one commit. A merge is not a deploy in
any of them.

## Close-out (every run)

- Stage files by name, commit. Never blanket-add (`add -A` / `.` / `commit -a`).
- Re-run the repo's gates and quote the result.
- Write the receipt `[Module] -> [Tests run] -> [Failures / fixes] -> [Metrics]` with `tokens: <A>/session, <B>/use (<surfaces>)` taken from `node {{ORCH_REPO}}/bin/token-check.mjs --dir <worktree> --base <base>`'s summary line, and the deploy truth (verified
  deployed sha, or the stated gap) to the plan file or report, not to chat.
- Board the branch (`board ready` → train `board`), then start the departure
  DETACHED (`depart-bg` where the repo offers it — it survives session death
  and the conductor restarts a dead departure).
- **Train-and-build: never wait on the train.** The moment the departure is
  detached, this run's shipping work is done — the train's log and the board
  ticket answer everything on return. Do NOT poll `train.sh status`, do NOT
  sleep-loop waiting for prod to move, do NOT hold the session open "until it
  lands". Instead, immediately continue to the next buildable work: the next
  module's ticket/mandate/worktree, the next backlog item, or the next owner
  question. The shipped verification (prod sha readback, `board shipped`) is
  deferred work, done at the NEXT session start (or on a desk/peer-mail event),
  never by waiting in this one. A session that boards + departs and then idles
  on the train has stalled — the rule above is what restarts it.
- End the message with the handoff card (`/frood-orchestrator`, "At every module boundary"): status first, then `You:`
  and `Next:`. The card includes the `Pace:` line, filled and
  omitted by the rules in `/frood-orchestrator`. Put an unverified deploy under `You:`. Nothing goes after the card.
- Token hygiene: clear before the next module; orchestrator on the strong model,
  workers on the routed cheap agents (`rules/01-orchestrator-models.md`); noisy
  investigation to subagents with isolated context.
