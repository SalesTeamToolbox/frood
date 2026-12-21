---
description: Continue from a stream handoff (paste into a fresh session — that IS the clear)
---

Continue the orchestrated work from a stream handoff. This is the first thing to do in this session. Every workstream
has a named stream in `~/.config/orchestrator/streams/` (`<name>.json` = the pointer, `<name>.events.jsonl` and
`<name>.acks.jsonl` = what the desk logged).

<!-- cc-only -->
Run this as the first message of a session the orchestrator started with `start_session` (nested under it), or of
a tab the owner opened by hand — that fresh context IS the clear.

**Model (owner rule 2026-12-11):** a session that implements a Mandate runs on Sonnet; whoever starts it passes
`model: "sonnet"` to `start_session`. If `get_session self` shows this session on Opus or Fable and the stream is
a ticket/module (not a fresh successor orchestrator), switch it with `set_session_model` to `sonnet` before step 1;
where that tool is absent, say so in one line and go on. Spawn no subagent on Fable or Opus except `senior`, and
run the senior at most once per ticket (`/frood-orchestrator` Standing rules).
<!-- /cc-only -->
<!-- oc-only -->
Run this as the first message of a fresh session / new tab — that fresh context IS the clear.
<!-- /oc-only -->
Do not /clear an existing session into it.

**Interrupted parent or stale child** — A parent interruption can also end nested and background runs.
Checkpoint each piece with a commit, board evidence and a stream note. Check recent peers, the lease,
board assignment, live processes, receipts and worktree before resuming. Coordinate with any live holder.
For a confirmed dead session, get explicit owner approval before takeover. Only a supported replacement
session may use step 3 with its own identity and `--takeover` if required. Nested replacements must
pass `--session <own-id> --parent <parent-id>` so the parent receives escalations. Stop if either ID
is missing.
Codex must never claim a legacy lease as cc or oc, even a stale one. Use native ownership or stop.
A lease change leaves board ownership intact. Have the assignee release the ticket or refer a dead
assignment to the human owner for release before reclaiming it. Preserve the tree or integrate only
missing commits onto a freshly fetched base. If the parent owns review, the implementation
child returns the report, HEAD and tests before running a critic or invoking `ready`.

The tab title is set by the `orchestrator-handoff.js` hook to `[<stream>] <repo>: <module> — <what>` (truncated to
60 chars). This helps distinguish which stream a tab belongs to.

<!-- Repo scope (owner rule, 2026-12-03): an orchestrator picks up only streams/tickets of the repo it runs in.
   "Current repo" = the main checkout root of the cwd's repo, resolved worktree-proof as the parent of
   `git rev-parse --path-format=absolute --git-common-dir` (as board.mjs/dispatch.mjs resolve it), so a cwd inside
   a linked worktree still names its main checkout — not the worktree path. Cwd not in a git repo means nothing is
   in scope. A stream is in scope when its `repo` equals the current repo; an empty-`repo` stream is in scope only
   when its `plan` resolves inside the current repo, otherwise fail closed. The behaviour is gated on
   `repo_scoped_streams` (default true) in `orchestrator/bin/settings.mjs`; `settings.mjs set repo_scoped_streams
   false` restores today's global behaviour (the off switch, also noted in the Standing rules).
   A stream outside this repo: `show --stream <n>`, `claim`, `consume` exit 7 with
   `handoff: stream <n> belongs to <repo> — this orchestrator runs in <cwd repo>; cross-repo work goes to
   /frood-ticket <repo>` — run `/frood-ticket <repo> <task>` for that repo's next orchestrator, then stop. -->
1. An explicit name: `$ARGUMENTS` is a stream name when it matches `^[a-z0-9][a-z0-9-]{0,39}$` and
   `~/.config/orchestrator/streams/<name>.json` exists. With a name, run
   `node {{ORCH_REPO}}/bin/handoff.mjs show --stream <name>`.
   - If its state is `parked` or `done`, say so in one line and ask the owner what to work on - do not consume it.
   - Otherwise (pending, consumed or stale) use that stream and continue at step 3 (claim it).
2. No name: run `node {{ORCH_REPO}}/bin/handoff.mjs show`.
   - Exit 0 printed one pending stream as JSON: use it and continue at step 3 (claim it).
   - Exit 1 is either no handoff or the table of only this repo's in-scope streams. The table ends with
     `N stream(s) in other repos hidden (--all-repos to list)` when N>0 — those are not this orchestrator's to
     pick up; cross-repo work goes to `/frood-ticket <repo> <task>`. Show the table and ask the owner which stream
     to continue. That is not the same as "no handoff" - never guess a stream, and never start other work first.
   - Use `--all-repos` only for read-only inspection of every stream on the box.
   - Exit 1 may also end with `unstreamed tickets in <cwd>:` - tickets on this repo's board (or hand-written files
     under `.opencode/board/tickets/`) that no stream names. Offer those alongside the streams, by id, saying which
     are `queued, not in any stream` and which are `hand-written, not on the board`. If the owner picks one:
     register it as a stream before doing anything else - steps 4-5 of `/frood-ticket` - writing the Mandate
     (`<repo>/.opencode/reports/<id>/mandate.md`) and the plan file from the ticket's content first when it is
     hand-written or has no Mandate yet, then `handoff.mjs write --stream <id> …`. Then continue at step 3 (claim it).
3. Claim the stream lease before reading the plan. Without the claim the desk cannot mail this session
   its escalations. The holder is the harness, not the session:
   <!-- cc-only -->
   `node {{ORCH_REPO}}/bin/handoff.mjs claim --stream <name> --by cc --session <your peer-mail session id>`
   (the id injected at session start, "your session id for the peer_* messaging tools is ..."). `--session` is
   required here: without it the desk daemon cannot mail escalations to this session and they sit unseen.
   If `get_session self` shows `parentSessionId`, this session is nested: append
   `--parent <that parentSessionId>` to the claim, so the desk mails the parent alongside this session and
   wakes the parent (never the owner) when this session goes idle with an open escalation.
   <!-- /cc-only -->
   <!-- oc-only -->
   `node {{ORCH_REPO}}/bin/handoff.mjs claim --stream <name> --by oc --session "$OPENCODE_SESSION_ID"`
   (the `OPENCODE_SESSION_ID` environment variable of the shell tool). If `echo $OPENCODE_SESSION_ID` prints
   nothing, only a top-level session may claim without `--session`.
   <!-- /oc-only -->
   The stream's `pool_profile` (set with `handoff.mjs write --pool <claude|opencode|auto>` (or the
   shorthand `--claude` / `--opencode`) or `handoff.mjs pool --stream <name> <claude|opencode|auto>`)
   is inherited by `/frood-next`: workers, critics and seniors you launch with `--stream` run on that
   profile only — `claude` pins them to headless Claude Code agents, `opencode` pins them to
   OpenCode-connected providers (cc never prepended), and `auto` keeps today's cross-harness hopping.
   A missing `pool_profile` reads as `auto`. `desk.mjs status` shows `pool_profile` per stream, so you
   can confirm which harness a stream is pinned to before dispatching.
   - Exit 0: the stream is ours; continue at step 4.
     <!-- cc-only -->
     If `get_session self` shows `parentSessionId`, this session is nested: after the claim (or the
     `--takeover` claim) exits 0, record itself on the stream with its transcript id so `/frood-learn
     <stream>` can find and review it:
     `node {{ORCH_REPO}}/bin/handoff.mjs child --stream <name> --session "$CLAUDE_CODE_SESSION_ID" --harness claude-code --role nested`.
     <!-- /cc-only -->
   - Exit 3: another harness holds it. stderr is `handoff: stream <n> held by <h> (session <s|->) since <iso>`.
     Show that line and ask the owner one question: "Stream <n> is held by <h> since <t>. Take it over?" with the
     options **Take over** / **Leave it**
     <!-- cc-only -->
     (AskUserQuestion).
     <!-- /cc-only -->
     <!-- oc-only -->
     (a numbered list).
     <!-- /oc-only -->
     **Leave it** stops with the **NEEDS YOU** handoff card. Never take over without that yes. On **Take over**, run
     the same claim again with `--takeover`; then, if the previous `held_session` (from the refused line) is listed
     by `peer_sessions`, `peer_send` it: `stream <n> taken over by <h> at <iso>. Stop acting on it. Wait for a
     handback message, then run /frood-next <n>.` (`<h>` is this harness, `<iso>` the time now.)
   - Exit 4: a live session (same harness, different id) already claimed this stream. stderr is
     `handoff: stream <n> claimed by session <s> (<age> ago); re-run with --takeover to take it over`.
     Show that line and ask: "Stream <n> is claimed by session <s> since <t>. Take it over?" with options
     **Take over** / **Leave it**. **Leave it** stops with **NEEDS YOU**. On **Take over**, re-run the claim with
     `--takeover` (records `taken_from`); no peer-mail needed since it's the same harness.
   - Exit 6: the stream's board ticket is `working` under another live session — that session owns the board ticket
     but never took the stream lease, so a second session can still run `claim`/`consume` and race it. stderr is
     `handoff: stream <n> ticket <id> is worked by session <session> (board, updated <age> ago); re-run with --takeover to take it over`.
     Show that line and ask: "Stream <n>'s ticket <id> is worked by session `<session>` on the board. Take it over?" with options
     **Take over** / **Leave it**.
     <!-- cc-only -->
     (AskUserQuestion).
     <!-- /cc-only -->
     <!-- oc-only -->
     (a numbered list).
     <!-- /oc-only -->
     **Leave it** stops with **NEEDS YOU**. Never take over without that yes. On **Take over**, re-run the claim with
     `--takeover` (audit-logged to the stream's `lease.jsonl` like a lease takeover); no peer-mail needed since it's
     the same harness.
     In a nested session report it as `NEEDS OWNER: stream <n> ticket <id> worked by session <session> on the board` and
     stop; never ask the owner directly (no AskUserQuestion).
   - Exit 2: usage error (often a bad `--session`).
     <!-- cc-only -->
     Fix the session id and retry once; if it still fails, show the error and stop.
     <!-- /cc-only -->
     <!-- oc-only -->
     Retry the claim once without `--session`; if it still fails, show the error and stop.
     <!-- /oc-only -->
   - Exit 1: the stream is parked or done (or missing). Say so in one line and ask the owner what to work on.
   - Exit 0: name this session's tab NOW, before reading anything else — the owner tells tabs apart by title, and the default `next <stream>` title says nothing about the work.
     <!-- cc-only -->
     The `orchestrator-handoff.js` hook retitles automatically on `/frood-next`; skip this step if the tab already shows `[<stream>]`.
     <!-- /cc-only -->
     <!-- oc-only -->
     OpenCode has no title hook, so do it explicitly: `node {{ORCH_REPO}}/bin/session-title.mjs --title "[<stream>] <repo>: <module> — <what>"` (≤60 chars, plain words — the same title a stranger would need to pick this tab out of ten). Do not skip this: the 5-minute desk-check only converges titles, it does not write the first one.
     <!-- /oc-only -->
4. Read the plan file the stream names, starting with its `## Handoff` section (what is done, what is next, what is
   waiting on the owner). Then follow the `/frood-orchestrator` command's rules for the next module: router health first,
   Mandates with blast radius, the EGM gate, workers on the routed pools, paid critic sign-off, senior when triggered.
   Workers you launch with `--stream` are handed to the desk (critic, rounds, merge): launch, set the worker todo
   `in_progress`, move on — and after any wait, check this session's `peer_inbox` before saying anything about the
   ticket, because the desk daemon peer-mails you the merge/senior/sign-off instead of paging the owner. Do not
   review or merge them here, and never tell the owner to watch `/frood-desk` or `desk.mjs status`. After
   handling a desk escalation mail (senior review done, merge done, sign-off reported), close it with
   `node {{ORCH_REPO}}/bin/desk.mjs resolve <stream> <key> --note "<what you did>"` — `peer_ack` alone
   does not close it, and the escalation stays open until resolved.
   When the stream's ticket is held by dispatch (`dispatch.mjs plan` says held, or ticket-start exits 3), enqueue it
   — `node {{ORCH_REPO}}/bin/desk.mjs enqueue <id> --stream <name> --notify <this session's peer-mail id>` (skip if
   `desk.mjs queue` already lists it) — and stop. Never wait in the session for dispatch, and never arm a watcher on
   `dispatch.mjs plan`: the desk daemon starts it and mails this session.
   <!-- cc-only -->
   If `get_session self` shows `parentSessionId`, this session was started by a parent: at its module boundary it
   writes the handoff, reports in one line, and stops — it does not start the next module (the parent does, without
   asking the owner, when `auto_next_module` is on). If `followups.mjs list --plan <plan>` reports open items, add
   `FOLLOW-UPS: <n> open in <plan>#handoff` to the report and do not write `--status done`; the parent tickets them.
   Its
   final report names the merged commit sha(s) of its module, so the parent can check them before archiving. If the
   owner talks to this session directly and tells it to go on, it continues in place. A nested session never starts
   a fresh successor itself; if a top-level `/frood-next` session finishes a stream, the frood-orchestrator
   **Fresh successor** rule applies.

   **A nested session reports to its parent, never to the owner.** The parent is the owner's only thread: it relays
   status and carries every question and approval both ways. So in a nested session:
   - Every turn report (and the start card in step 6) is written for the parent: what changed, what is running, what
     is blocked. No `You:` line; it becomes `Parent:` (see step 6).
   - Anything that needs the owner — an approval, a decision, a take-over question from step 3 — goes in the report
     as `NEEDS OWNER: <one line>`, and the session stops on it. Never ask the owner directly (no AskUserQuestion),
     and never address the owner in prose.
   - An edit to the owner's harness config (`~/.claude/settings.json`, hooks, permissions) is done by the parent,
     even when the approval is relayed to you: report the exact change as `NEEDS OWNER`, do not make it.
   - A nested session never ends a turn only to say it is still waiting. Put the wait inside ONE
     background command whose until-loop exits on the next real state change (receipt, verdict,
     gate result, train exit), and end the turn when there is something new for the parent: a
     result, a NEEDS OWNER, a READY or a blocker. A turn that would report no change is not ended;
     keep waiting.
   - The rule lifts only when the owner talks to this session directly; then answer them in place.
   <!-- /cc-only -->
5. Run `node {{ORCH_REPO}}/bin/handoff.mjs consume --stream <name> [--session <id>] [--takeover]` once you have loaded the
   plan, so a second `/frood-next` does not replay it. `consume` accepts a pending, consumed or stale stream and refuses
   `parked` and `done`; without `--stream` it works only when exactly one stream is pending. With `--session` it enforces
   the same claim rules as step 3 (exit 4 if a live session holds it, exit 6 if the stream's board ticket is worked
   by another live session; `--takeover` overrides both); without `--session` it is byte-identical to the previous
   behaviour.
6. Tell the owner what you are about to do in the start card below, then do it:

   ```
   == START <stream> ==
   Doing: <plain-language outcome, ≤12 words> (<ticket or module>)
   You:   nothing | <owner items from the handoff, one line each>
   Desk:  <live run> (pid <P>) → desk daemon → peer-mail to this session → I report to you | none
   ```

   `Doing:` names the work the way you would explain it to someone with no context — no ticket slugs, shas, or harness jargon as the message; those go in parentheses after it. `You:` stays an action list.
   `Desk:` names the live run and who wakes whom, so the owner knows the merge reaches them through this
   session and not by watching `desk.mjs status`: `worker-r1 (pid 3356015) → desk daemon → peer-mail to this
   session → I report to you`. With no live run, omit the line.

   <!-- cc-only -->
   In a nested session the card is for the parent: replace `You:` with
   `Parent: nothing | NEEDS OWNER: <item> (one line each)`, and end `Desk:` with `→ I report to the parent`.
   <!-- /cc-only -->

   Mention items waiting on the owner once. Block on them only when the next step needs them (then stop with a
   **NEEDS YOU** handoff card). Every stop in this session ends with the handoff card from `/frood-orchestrator`
   ("At every module boundary").

   When the stream is held or waiting — the board ticket is held, or this session started a run whose report is
   awaited — the report ends with exactly one fenced block tagged `bash` holding one line:

   ```bash
   node {{ORCH_REPO}}/bin/status.mjs <tickets this stream waits on>
   ```

   — no `$`, no output in the fence, nothing after it. A held ticket's report is one line why held, then the fence.

<!-- cc-only -->
**Claude plan usage (Claude Code desktop only).** At session start, before each dispatch and at each module
boundary, call the `get_usage` tool and write its JSON through
`tee {{HOME}}/.config/orchestrator/cc-app-usage.json` before piping it to
`node {{ORCH_REPO}}/bin/cc-usage.mjs snapshot --from-app -` (equivalently, write the file then import it).
Skip silently where the tool is absent or the call fails; never block on it. This only makes future app
snapshots available to the deterministic desk tick — it does not create data when `get_usage` is unavailable.
<!-- /cc-only -->

Extra instructions from the owner (optional): $ARGUMENTS
