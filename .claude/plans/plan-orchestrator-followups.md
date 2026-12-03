# Plan: orchestrator-followups

## Handoff

- Done:      M1 worker-kill-stops-agent SHIPPED 2026-11-25 (ff main to 403764f0).
             - Critic minors left open (fold into M4): the provider slot is unguarded while waiting for the machine
               slot (oc-worker.mjs:1098); a signal during post-processing marks a clean run "killed" (:1352);
               startHungStream duplicates startHung (oc-worker.test.mjs:1896).
             M2 test-orphans SHIPPED 2026-11-25 23:17Z. Merge ec3186d3 (reviewed sha 88538fa5).
             - fake-opencode exits 124 after FAKE_OC_MAX_MS (default 5 min).
             - tests/fixtures/fixture-guard.mjs tags children with FAKE_OC_SUITE; an after() reaps survivors and
               fails the suite. Wired into oc-worker, slots and pool-health tests.
             - The 5 strays were killed by pid at 22:04Z.
             - r1 worker-nvidia hit a 429, and r2 found no pool. r3 resumed the same session and finished it.
             - The critic APPROVED with no findings. make check passed (2192), install --check is OK, board
               shipped, and wt-finish ran.
             - The desk escalated `senior` on a misfire (see M4). Senior was skipped: a test-only diff, no guarded
               paths, and 0 counted rounds on the board.
             - npm test has 4 failures outside M2's scope: desk.test.mjs x3 and oc-worker-active.test.mjs
               "elapsed 26m". The worker and the critic call them load/timing flakes. Nobody checked them against
               base. Fold into M4 if they recur.
             M4 split 2026-11-26 01:12Z. worker-liveness (another stream) is editing oc-worker.mjs and
             oc-worker.test.mjs now, so M4 = ticket `desk-senior-rounds` (desk.mjs, desk.test.mjs, statusline prose):
             senior and rounds-exhausted from board counted rounds, criticRound per-lap floor, the WORKER_SLOTS test fix.
             worker-r1 launched (--role worker, --stream). Base check on main 9e5170b1: desk.test.mjs x3 fail
             DETERMINISTICALLY, not load: the tests assume WORKER_SLOTS=3 in the caller's env; without it slots are
             dynamic. oc-worker-active passed in isolation (load flake). Both in M4's Mandate.
             M4b (after worker-liveness merges): the M1 critic minors in oc-worker.mjs (:1098 provider slot, :1352
             killed-after-clean) + startHungStream dup, and the stale-tree-preflight nits (exit-10 tests for --role
             worker / worker-nvidia, failed-fetch test, `origin/-…` guard).
             M4 status 02:29Z: branch worktree/desk-senior-rounds @ 39129329 (one commit on 9e5170b1). Rounds:
             r1 CR (atlas+README doc lines), r2 CR (r2 fixed the atlas page but left it uncommitted), r3 critic
             APPROVED with no findings (desk 80/80 with WORKER_SLOTS unset, full npm 816/1 known flake, make check
             2192). BUT verdict-gate.mjs:43 flipped it to CHANGES_REQUESTED: `/\bUNREQUESTED\b/` matched the
             critic's own "no UNREQUESTED callers" blast line -> desk ESCALATE rounds-exhausted (acked).
             Board has 0 rounds recorded for this ticket. Not merged. Decision needed (parent/owner):
             (a) fix verdict-gate negation first (small ticket; UNREQUESTED only as the entry's tag, e.g.
             `— UNREQUESTED:`), then re-run `desk.mjs verdict` on findings-r3 and merge; or (b) orchestrator override.
             2026-11-26 04:3xZ: owner chose (a). Ticket gate-unrequested-tag: r1 ffe09f04, r2 (no change; stray
             cherry-pick e4c62d95 = main's 76309c00 landed on the branch from another session), senior-r2 2 blockers,
             r3 26d90cc7, senior-r3 1 blocker, r4 3c22d98f = senior's checked rule; native Sonnet critic APPROVED
             (findings-r4.md). BLOCKED: main's pre-fix gate flips findings-r4 (its blast line quotes the tag), so
             `board round` records CHANGES_REQUESTED; the board also wants a senior signoff (false trigger: board
             base_sha 470b5750 is not an ancestor). Needs an owner decision: human signoff/override path.
             M3 root-bin-cleanup (owner: delete all 13): r2 94e43fd8 critic APPROVED, board round 1 recorded; r3
             reverts the worker's edits to 4 .claude/plans files (other streams' notes); then senior (ops guarded).
             SHIPPED 2026-11-26: gate-unrequested-tag = merge 526d74ef (reviewed 3c22d98f, owner human signoff);
             M4 desk-senior-rounds = merge 7801a427 (reviewed f70e73a1 = 39129329 + the stray identical cherry-pick;
             README adjacent-row conflict resolved; merged tree desk+gate 94/94 with WORKER_SLOTS unset). Both:
             install --check OK, desk daemon restarted, board shipped, wt-finish OK. Not pushed.
             M3 root-bin-cleanup BLOCKED 2026-11-26: critic APPROVED r2+r3 (4023650f, board 2 counted rounds), but
             senior-r3.md blocker: sales-team-toolbox ops/lib/orch-board.sh:23-25 resolves `<frood>/bin/board.mjs`;
             after the delete its train falls to the retired ~/projects/orchestrator copy (or "not found"). Fix that
             resolver (try `$c/orchestrator/bin/board.mjs` first + its test-orch-board.sh:219-236) BEFORE merging M3.
             Cross-repo: needs the owner/parent to route it.
             M3 SHIPPED 2026-11-26: merge 44ad0da7 (reviewed 4023650f). STT resolver fix 6e058de6 landed first;
             senior-r4 APPROVED. Root bin/ now holds only frood.js, frood-learn, frood-learn.mjs. Not pushed.
             Owner items from senior-r4: pull ~/projects/sales-team-toolbox before it runs the train; 9 older STT
             worktrees still carry the old resolver (merge brain-backend before training from them);
             `ops/install.mjs --global --check` reports drift on ~/.claude/commands/frood-setup.md and
             frood-train.md (pre-existing, unexamined).
             2026-11-26: scope-fence merged 8604fec2 and main pushed. Owner: start M6 and M5 now, each in its own stream
             and plan (plan-followups-m6.md, plan-followups-m5.md) so they don't share this Handoff.
             2026-11-26/27 ALL SHIPPED AND PUSHED: M6 791ef673, M5 (52 escalations resolved), proc-start-skew ab0a8e70,
             gate-decorated-tags a0dd1213, desk-unit-path 533c97f6 (drop-in removed), worker-sleep-small-edits e8a2695d,
             worker-prompts-keep-awake 1db93331, M4b followups-m4b 441337ee (6 rounds; OpenCode senior approved).
- Next:      THIS PLAN IS COMPLETE (2026-11-28); the parent session closed. Everything below is shipped and pushed.
             The last three follow-ups are tickets with streams, each for a fresh session: `/frood-next
             board-diff-no-renames`, `/frood-next oc-worker-done-no-commit`, `/frood-next nemotron-special-tokens`
             (all queued, unclaimed; check `handoff.mjs list` for the exact names).
             History of the follow-up rounds:
             Candidate follow-ups (all now ticketed or shipped): board.mjs exact pid_start compare (use sameStart);
             desk escalates every cc-worker run instead of starting a critic; `board ready` refuses on a critic's
             advisory `SENIOR_REVIEW: needed` even when the orchestrator skips senior; oc-worker tests spawn the real
             systemd-inhibit (set ORCH_NO_INHIBIT=1 in the shared test env); `ops/install.mjs --global --check` drift
             on frood-setup.md / frood-train.md; three scope-fence critic minors.
             2026-11-27: ticketed as board-followups, oc-worker-tests-no-inhibit, global-install-drift (shipped 1f41c45f);
             the desk item was already fixed by a25ccf1f. New, not ticketed: board senior triggers come from
             base_sha..HEAD, so merging main into a branch pulls main's guarded paths (install.mjs) into the ticket
             (oc-worker-tests-no-inhibit hit it); use merge-base(main, HEAD) instead. Also: the DeepSeek-flash critic
             dropped the `- ` bullet on every blast line (findings-r1 INVALID).
             2026-11-27 evening: board-followups SHIPPED (merge 34777c48, reviewed 48e074a4, OpenCode senior approved;
             adds `board ready --senior-skip`) and oc-worker-tests-no-inhibit SHIPPED (merge d24380db, reviewed
             49bce493). Both on origin/main. Open, not ticketed: the base_sha..HEAD senior-trigger bug above;
             board.md design doc lines for --senior-skip; worker-nvidia cannot emit a literal `<s>` (likely a special
             token), so don't ask it to.
             2026-11-28: both SHIPPED and on origin/main: nvidia-literal-tokens (merge 9c4cfdd7, reviewed 5fc62d51,
             first --senior-skip use) and board-senior-merge-base (merge 76fc6a2a, reviewed 0e341c32, OpenCode senior
             approved; senior triggers now diff from the merge-base). Open, not ticketed: the senior diff lacks
             --no-renames (pre-existing); oc-worker could flag "RESULT: DONE with no commit" as a stall; which other
             special tokens Nemotron drops (`</s>`, `<unk>`, chat-template tokens) is unconfirmed.
- Waiting:   nothing. frood-learn-m1b-security-egm was CLOSED 2026-11-27 on the owner's instruction (sha 1e60c7ba).

## Pools (2026-11-25 evening)
- CommandCode is removed from the harness for good.
- opencode-go is over quota until 2026-11-26 21:00Z.
- The opencode free pool is out until about 2026-11-26 00:04Z.
- Nvidia is up. The adaptive cap is now live (merge 6f478d2b): up to 3 runs, 1 during a 429 cooldown.

Route workers through `--role worker`: Nvidia comes first, and models absent from `opencode models` are skipped
now. Use the Claude Code `worker` only with the owner's OK. The critic is the paid Claude Code Sonnet `critic`
while Go is out.

## Backlog (build order)
1. **M1 worker-kill-stops-agent.** A SIGTERM, SIGINT or SIGHUP to oc-worker must kill its agent tree, release its
   slots, and write the receipt and run-done. The Mandate is
   `.opencode/reports/worker-kill-stops-agent/mandate.md` (board ticket `worker-kill-stops-agent`).
   Why: on 2026-11-25 a killed wrapper left its opencode agent writing to the main checkout.
2. **M2 test-orphans.** Some orchestrator test leaves `fake-opencode.mjs run` children alive. Five of them from the
   deleted `worker-done-detection` worktree have been alive for hours.
   - Find which test leaks them, e.g. run each test file and diff `ps` before and after.
   - Fix it so every spawn has a timeout and is reaped.
   - Add a suite-level guard: an `after()` hook asserts no fixture child pid survives.
   - Kill the five strays by pid once they are confirmed to be fixture children.
3. **M3 root bin copy (owner decision).** `bin/desk.mjs` and `bin/router-health.mjs` at the repo root are the
   "sanitized generic copies" imported in 4e262982. `ops/install.mjs:49-50` still ships them, and they still name
   the removed CmdC agents. Options:
   - (a) regenerate them from orchestrator/bin;
   - (b) stop shipping and delete them.

   `ops/**` is a guarded path, so this needs the owner's choice plus a senior review.
4. **M4 small review follow-ups** (one ticket):
   - The board round floor in desk.mjs criticRound (`rounds.length + 1`) ignores reopen laps, so a reopened
     ticket can page `rounds-exhausted` early. Use the per-lap count that board.mjs:994-996 uses.
   - Stale CommandCode prose at orchestrator/hooks/cross-harness-statusline.js:1182.
   - desk.mjs:1133 `verdictRound > 2` takes the round from the findings file name. Worker attempts that never
     reached review (a 429, no-pool) still raise it. On test-orphans, a first clean critic APPROVED at
     findings-r3 escalated `senior` while the board had 0 counted rounds. Use the board's counted rounds instead.
   - M3 (stale-tree-preflight) critic nits:
     - exit-10 tests for `--role worker` and `worker-nvidia`;
     - a failed-fetch test;
     - the `origin/-…` option guard.
6. **M6 UNREQUESTED tag at line start.** The gate fix (gate-unrequested-tag) still reads the tag anywhere after a
   separator, so a critic quoting the tag word in its own prose can trip it (findings-r4.md:7 quoted
   `— UNREQUESTED: …` and both main's and the branch's gate flipped a clean APPROVED). Owner, 2026-11-26: critics
   write UNREQUESTED only as a tag at the START of a blast line, and the gate checks only that.
   - Change the blast-line format in every critic and senior prompt (`orchestrator/agents/critic*.md`,
     `senior*.md`) to `- UNREQUESTED | intended | unchanged — <caller path:line>: <detail>` (tag first).
   - verdict-gate.mjs: a line is UNREQUESTED iff its first word (after `- ` and optional emphasis) is UNREQUESTED;
     keep a transition rule for old-format lines, or say why not.
   - Tests from every senior-r2/r3 line in `.opencode/reports/gate-unrequested-tag/`; re-run the 697-entry corpus.
5. **M5 old escalations.** About 12 desk escalations from before c20f58b2 (dispatch-preflight critic-spawn-failed
   and similar) are still open.
   - List them with `desk.mjs status`.
   - Resolve the ones whose ticket has since shipped or closed.
   - Report any that are still live to the owner.

## Hard constraints
- Run only one heavy suite at a time on this laptop (`make check`, full `npm test`).
- A waiter must never match its own command line: wait on a pid, or use `pgrep -f '[p]attern'`.
- Never edit a worktree while a worker's agent may be alive.
- Workers edit only their worktree. `worktree-fence`, in progress in another session, will enforce this.
- Mandates must end with `RESULT: DONE`.
- After a rebase the board wants a round on the new sha. A merge commit is fine when main moved only in disjoint
  files.

## Pass bars and gates
- Each module's Mandate lists its tests, which must fail before and pass after.
- `make check` in the worktree (link main's `.venv` first).
- After merge:
  - `node orchestrator/bin/install.mjs`, then `--check` must be OK;
  - restart `orchestrator-desk-daemon` when desk.mjs or oc-worker.mjs changed;
  - run board verify and shipped with the full reviewed sha, then `wt-finish`.
