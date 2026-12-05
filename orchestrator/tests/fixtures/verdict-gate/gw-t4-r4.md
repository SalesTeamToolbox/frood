VERDICT: CHANGES_REQUESTED
TESTS: `PYTHONDONTWRITEBYTECODE=1 timeout 300 .venv/bin/python -m pytest tests/test_frood_cc_launcher.py -q -p no:cacheprovider` -> `25 passed in 0.21s`; `.venv/bin/ruff check .` -> `All checks passed!`; collateral `pytest tests/test_gateway.py tests/test_llm_proxy.py -q` -> `39 passed, 1 warning in 1.24s`. Full `make test` not re-run (diff touches only the launcher, one command file and one new test file); worktree clean before and after (`git status --porcelain` empty).
BLAST RADIUS:
- intended — `.claude/commands/frood-cc.md` (installed by `ops/install.mjs:45`): rewritten for go/nvidia/cc/status through `/gw`, same file name; installer path unchanged.
- intended — `bin/frood.js:91` (`node bin/frood.js cc <provider>`): args still pass through, so `cc go` works; bare `frood.js cc` now prints the launcher usage and exits 2 because the Mandate removes the interactive menu.
- intended — `cc.bat:5`, `cc-cc.bat:8` (`cc`): mode retained, but the child env is now the allowlist (no `ANTHROPIC_*`), which is what the Mandate asks for `cc`.
- intended — `cc-zen.bat:5`, `claude.bat:18` (`zen`): now exit 2 with the pointer to the new modes — the Mandate's old-mode rule; the Mandate lists these `.bat` files as untouched follow-ups.
- intended — `claude.bat:13` (no argument): interactive menu gone, now usage + exit 2.
- unchanged — `claude.bat:28` (`status`): still runs status (now prints the five mandated lines instead of the old table).
- unchanged — `frood-cc-launcher.ps1`: separate PowerShell script, never invokes the Python launcher.
- unchanged — `tests/test_llm_proxy.py:26-35` (`GET /llm/models`): route untouched; the launcher simply stops calling it (removed `get_frood_models` had no other caller).
- unchanged — `dashboard/server.py:1955` (`/llm/models` handler) and `dashboard/gateway.py:477` (`/gw/v1/models`): not modified by this diff.
- unchanged — `tests/test_gateway.py`: gateway suite unaffected (`39 passed` with `test_llm_proxy.py`).

ATLAS: no finding. The repo has `docs/ATLAS.md`; `grep -n launcher docs/ATLAS.md` matches only unrelated orchestrator prose, so the map carries no launcher line (T5 adds it, per the Mandate), and the diff renames/moves no mapped symbol, route or model (dashboard/ and core/ untouched).

Previous findings: `findings-r3.md` does not exist in the report folder (worker rounds 1–3 were all BLOCKED on public-guard, never reviewed), so there is no earlier finding list to check off. This is the first substantive review of the diff.

1. [major] `frood-cc-launcher.py:324-363` — `--no-check` is parsed, threaded into `preflight(mode_lower, token, flags["no_check"])` at line 551, and then **never read**: the body of `preflight` always runs the tier-id list check and `sys.exit(EXIT_PREFAIL)` on a missing id. This breaks Mandate preflight §2 ("`--no-check` skips this list check, but the health and auth checks still run") and pass bar 6 ("`--no-check` skips only the tier list check"), and makes the message at lines 357-360 self-contradictory ("use --no-check to launch anyway" while the flag does nothing). Consequence today: `dashboard/gateway.py:41-43` lists only the Go ids, so `nvidia` mode can never launch before T3 ships — the exact case the Mandate anticipates. Repro in scratch (health 200, `/gw/v1/models` returns the Go ids, `ensure_token`/`find_claude` stubbed): `argv=['nvidia', '--no-check'] -> exit=1 launched=False`, identical to `argv=['nvidia']`. The report's claim "`--no-check` skips only the list check" (report.md:16) and `.claude/commands/frood-cc.md:30-31` ("unless `--no-check` is passed") are both false. Fix: `if missing and not no_check:` around the print/exit (health, 401, 503 and 404 checks stay unconditional), then add a test that asserts `main(["nvidia", "--no-check"])` gets past a short model list (execvpe/Popen reached, exit 0) while a missing id without the flag still exits 1 — the current `test_preflight_no_check_skips_only_tier_list` (`tests/test_frood_cc_launcher.py:199-218`) only re-tests health-down and 401, so it never exercises the skip.

2. [minor] `frood-cc-launcher.py:533` — `ensure_token(ENV_PATH)` runs before the mode dispatch for every mode, so `python3 frood-cc-launcher.py cc` (subscription, no gateway) creates `.env` and prints "generated a gateway token in .env: restart Frood…". Repro: `cc exit: 0 | .env created: True` with the generated line written. Same for `status` and `--print-cmd`. Move token read/generate into the go/nvidia branch (status may read the token if it wants to report auth state, but should not generate).

3. [minor] `frood-cc-launcher.py:141-143` with `155-190` — `read_token` returns the **first** `FROOD_GATEWAY_TOKEN` match while `ensure_token` **appends**, so an existing empty key (`FROOD_GATEWAY_TOKEN=`) regenerates and appends a new token on every run, and the CLI launched on run N holds a token Frood (dotenv, last-wins) no longer accepts. Repro: two `ensure_token` calls on `FROOD_GATEWAY_TOKEN=\n` leave `FROOD_GATEWAY_TOKEN=` plus two more `FROOD_GATEWAY_TOKEN=<t>` lines and `runs generated different tokens: True`. Skip empty values when scanning (continue instead of returning `None`), or replace the empty line in place.

4. [minor] `frood-cc-launcher.py:318-321` — `_gateway_error_message` falls back to `message = body`, i.e. echoes the raw response body (capped, token-redacted) when the JSON has no `error.message`. The EGM note is "print only `error.message` … Never echo raw bodies". Use a fixed fallback such as `gateway error (HTTP 503) instead of the unparsed body; the 503 test is also missing from the suite.

5. [minor] `frood-cc-launcher.py:369-375` — the Mandate asks to "Remove the Windows paths" before locating `claude`; the base-env `PATH` is copied verbatim and no `/mnt/…`/Windows entries are filtered. Moot on this Linux box, but the Mandate line is unfulfilled — filter those entries or state in the report why not.

6. [minor] `bin/frood.js:90` — outside the Mandate's scope and listed nowhere in the follow-ups: its `usage` comment still advertises `zen, opencode, cmdcode, nvidia, openrouter, cc, status`, all of which now exit 2 except `cc`/`status`/`nvidia`. Report it as a follow-up (the Mandate's follow-up list names `frood-cc-launcher.ps1`, `cc-zen.bat`, `claude.bat`, `README.md`, `CLAUDE.md` but not this file).

7. [minor] `frood-cc-launcher.py:272-276` — `build_env` is documented as "a pure function" but performs `mkdir`/`chmod` for `--isolated` and reads `XDG_CONFIG_HOME`/`HOME` from `os.environ` rather than `base_env`; it also creates the dir on `--print-cmd`. Not a correctness issue (tests isolate via tmp_path); note only.

SENIOR_REVIEW: not-needed — no guarded path is touched (`dashboard/**`, `core/**`, `.env*`, atlas untouched; diff is one standalone script, one command doc and one new test file), and the one remaining major is a mechanical missing `if not no_check` guard plus a test that asserts it.

TOKEN SURFACE:
- ok — none
