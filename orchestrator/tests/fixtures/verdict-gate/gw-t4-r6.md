VERDICT: APPROVED

TESTS: `PYTHONDONTWRITEBYTECODE=1 timeout 300 .venv/bin/python -m pytest tests/test_frood_cc_launcher.py -q -p no:cacheprovider` -> `31 passed in 0.04s` (exit 0); `.venv/bin/ruff check .` -> `All checks passed!` (exit 0); `timeout 1500 make test` -> `2304 passed, 2 skipped, 5 warnings in 142.99s (0:02:22)` (exit 0). Independent CLI smoke (no network, no writes): no-arg -> exit 2, `zen` -> `'zen' is retired. Use: go | nvidia | cc | status  (targets the Frood gateway at /gw)...` exit 2, `cc --print-cmd` -> `python3 <abs>/frood-cc-launcher.py cc --here` exit 0. `git status --porcelain` empty before and after; the worktree's untracked `.env` mtime is unchanged (16:02) after all runs, so my review did not touch it. I wrote no files anywhere.

BLAST RADIUS:
- intended — `.claude/commands/frood-cc.md:25` (`/frood-cc go|nvidia|cc|status`): body is now `python3 frood-cc-launcher.py $ARGUMENTS` from the repo root; `ops/install.mjs:91-94` (`renderGlobal`) injects the "Frood repo root: …" note, so the relative path resolves after install; modes now target `/gw`.
- intended — `bin/frood.js:91,124-134` (`node bin/frood.js cc <mode>`): `spawnSync('python', [...launcher, ...args], {cwd: WORKTREE_ROOT})` forwards argv unchanged, so `go|nvidia|cc|status` reach the launcher and a bare `cc` now prints usage and exits 2 (the interactive menu is removed by the Mandate). `usage` on line 90 still lists retired modes — help text only, already reported as follow-up 6.
- intended — `cc.bat:11` (`cc %*`): forwards argv unchanged; `zen|opencode|cmdcode|openrouter` now exit 2 with the pointer, and bare `cc` prints usage exit 2 (menu removal, mandated).
- intended — `cc-cc.bat:5` (`python … cc`): still launches subscription mode; the child env is now the allowlist only, with no inherited `ANTHROPIC_*`/`CLAUDE_CODE_*`, which is what the Mandate specifies for `cc`.
- intended — `cc-zen.bat:5` (`python … zen`): now exits 2 naming the new modes (old-mode rule); Mandate-listed follow-up file, not edited.
- intended — `claude.bat:13` (bare): menu removed, so usage + exit 2; `claude.bat:18` (`zen`): exit 2 with the pointer. Both are Mandate-listed follow-ups, unchanged.
- unchanged — `claude.bat:23/28/32` (`cc`, `status`, passthrough): `cc` still launches (clean env), `status` now prints the five mandated lines instead of the old table, passthrough unchanged.
- unchanged — `frood-cc-launcher.ps1:1-264`: a separate PowerShell implementation; it never invokes the Python script, and its own old-mode text is a Mandate follow-up.
- unchanged — `README.md:136-181` and `CLAUDE.md:26-33`: still document `zen`/`opencode`/`cmdcode`/`openrouter`; both are Mandate-listed follow-ups and outside Scope.
- unchanged — `ops/install.mjs:45` (VENDORED manifest) and `renderGlobal` (`:91-94`): the file name is unchanged and the injected repo-root note keeps the relative launcher path valid; no installer change needed.
- unchanged — `get_frood_models`, `check_frood_status`, `get_env_for_provider`, `launch_claude`, `show_status`, `show_menu`, `find_claude_exe` (old launcher at `8edde8b1:frood-cc-launcher.py`): all removed; `git grep` over the whole repo finds no remaining reference to any of them.
- unchanged — `dashboard/server.py:490` (`/health`) and `dashboard/gateway.py:41-43` (`DEFAULT_GO_MODELS`), `:477-497` (`GET /gw/v1/models`), `:152-165` (`check_gateway_auth`): untouched. The go tier ids the launcher checks (`kimi-k3`, `glm-5.3-flash`, `deepseek-v4.1-flash`) are all in `DEFAULT_GO_MODELS:42`, so preflight passes against the real gw-t1 gateway; nvidia ids are absent until T3, which is why `--no-check` matters, and the 503 path matches the gateway's `error.message` shape.
- unchanged — `tests/test_llm_proxy.py` / `/llm/models`: the route is untouched; the launcher simply stops calling it.

ATLAS: no finding. `docs/ATLAS.md` exists; `grep -i "frood-cc\|launcher" docs/ATLAS.md` matches only unrelated orchestrator cc-agent prose (lines 463, 468, 522 — "the launcher's chain"/"the launcher re-spawns" about oc-worker). The map carries no launcher line (Mandate: T5 adds it), and the diff renames or reshapes no mapped symbol, route or model (`dashboard/`, `core/` untouched).

Previous findings (`findings-r5.md`), all re-checked:
1. [major] r4's `--no-check` never read — still fixed: `frood-cc-launcher.py:372` `if missing and not no_check:`; health/401/503/404 stay unconditional (`:344-368`); `tests/test_frood_cc_launcher.py:290-324` drives `nvidia --no-check --here` to `execvpe` (exit 0) and the no-flag run to exit 1 naming both ids + the T3 hint.
2. [minor] `ensure_token` for `cc`/`status`/`--print-cmd` — fixed: token read/generate only in the go/nvidia branch (`:576-578`); `test_cc_does_not_touch_env` (`:174-190`) asserts it. Verified live: `cc --print-cmd` exits 0 with `HOME=/tmp` and no `.env` present.
3. [minor] empty token re-appended each run — fixed: `read_token` skips empty values (`:143-145`), one generation then reuse; covered by `test_token_empty_regenerated_once`.
4. [minor] raw gateway body echoed — fixed: `_gateway_error_message` (`:317-339`) falls back to `gateway error (HTTP <status>)`, redacts the token and caps at 200; three 503 tests added (`:223-254`).
5. [minor] Windows PATH entries — fixed: `_clean_path` (`:222-239`) applied to PATH in `build_env:256`.
6. [minor] `bin/frood.js:90` stale usage — correctly left as report follow-up (outside Scope).
7. [minor] `status` mis-reported reachability/auth — fixed: `status is None` -> `unreachable` (`:440-447`, `:456-465`) and the models call now sends `Authorization: Bearer` from a read-only `read_token` (no generation/write), so 200 = "auth ok", 401 = "auth required".
8. [minor] `--print-cmd` ran preflight/`find_claude` first — fixed: the print branch is at `:582-584`, ahead of `preflight` (`:587`) and `find_claude` (`:594`). Verified live: prints and exits 0 with no Frood and no `claude` on PATH.
9. [minor] dead `_env_writable` — removed (`grep` finds no occurrence).

New findings (minors only, none holding the round):

1. [minor] `frood-cc-launcher.py:169-178` — `ensure_token` on an existing but unwritable `.env` raises an uncaught `PermissionError`/`UnicodeDecodeError` traceback instead of one clear line. The Mandate requires graceful behaviour only for creation/append, so this is robustness, not a bar; a `try/except OSError` around the read/append that prints one line and exits 1 would finish what r5's finding 3 started (the helper was deleted rather than used).
2. [minor] `frood-cc-launcher.py:370` — `data.get("data", [])` returns `None` (not the default) when a response carries `"data": null`, so the set-comprehension raises `TypeError` instead of the intended "unexpected" line. The gw-t1 router always emits a list (`dashboard/gateway.py:482-496`), so this is a malformed-response guard only: use `data.get("data") or []`.
3. [minor] `cc.bat:2-9` — its header comment still documents the interactive menu and `zen`/`or` modes, and `cc.bat` is missing from the report's follow-up list even though the Mandate lists its siblings (`cc-zen.bat`, `claude.bat`). Comment-only, outside Scope; add it to the follow-ups so the sweep is complete (same class as follow-up 6).
4. [minor] Leftover untracked `.env` in the worktree (64 bytes, `FROOD_GATEWAY_TOKEN` only, mode 0600, mtime 16:02, gitignored at `.gitignore:11`) — created by a real launcher smoke run, not by the committed tests (mtime unchanged by my runs). It is not in the diff and holds only a fresh random token, but Scope says "do not touch `.env`": the orchestrator should know it exists so it is not mistaken for configuration or swept into a later commit when the worktree is finished.
5. [minor] `tests/test_frood_cc_launcher.py:470-482` — the status test reads the module's real `ENV_PATH` when run in isolation (read-only; the value only goes to the mocked transport), and no test asserts the token is absent from *stderr* (pass bar 5 names stderr). Cosmetically short of "tests never touch the real `.env`"; no leak is possible today because no code path writes to stderr and the traceback risk is finding 1.

Note, no action: the Mandate's §Gateway token says "leave an existing file's mode unchanged" while the EGM notes say "after writing `chmod 0600` it (print one line if the mode was looser)". The implementation (`:175-178`) and the test (`:137`) follow the EGM note, which is labelled must-follow; the pass-bar-5 wording is what should be corrected. Also no action: `--print-cmd` still generates the token before printing — the Mandate says "print … only", but without a token the printed command cannot work, and r5 accepted generation.

SENIOR_REVIEW: not-needed — no guarded path is touched (`dashboard/**`, `core/**`, `.env`/`.env.example`, atlas and installer all unchanged; the diff is one standalone script, one command doc, one new test file), rounds 1-5 produced no blocker beyond the mechanical `--no-check` guard that is fixed and tested, and the full suite is green on my own run (2304 passed). Remaining items are output-robustness, one stale Windows comment, and test-hygiene minors.

TOKEN SURFACE:
- ok — none
