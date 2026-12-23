#!/usr/bin/env bash
#
# ops/train.sh — board verify -> pinned pytest or node --test -> receipts -> local-HEAD sha readback
#
# Usage: train.sh <ticket>
#
# Runs the per-ticket gate (lint + the pinned tests for the ticket),
# writes <report>/receipt.md, and prints the local-HEAD sha read back from
# `git rev-parse HEAD`. There is no deploy target — Frood public has no prod;
# the readback is local `git rev-parse HEAD` only.
#
# Pinned-test resolution (step 2, first hit wins, source printed to the receipt):
#   a. tests/test_<ticket>_demo.py then tests/test_<ticket>.py        (python convention)
#   b. $main_root/.opencode/board/tickets/<ticket>.json  blast_radius[].test values
#   c. $main_root/.opencode/reports/<ticket>/mandate.md      ^tests: line
#   d. none -> exit 1 "test failure" receipt naming every source tried
# *.py runs under `timeout -k 10 $TRAIN_PYTEST_TIMEOUT <pytest-python> -m pytest <file> -q`
# where <pytest-python> is "$repo_root/.venv/bin/python" when executable, else `python3`
# (venv-first rule; PATH is never changed). (default 1200, log pytest.log);
# *.test.mjs / *.test.js under
# `timeout -k 10 $TRAIN_NODE_TIMEOUT node --test <file>` (default 600, log
# node-test.log). Both logs are emptied at the start of each run, then appended
# per file. Files run serially, one at a time; the first failure stops
# the run. Paths with spaces are not supported (Mandate tests: line).
#
# Box-wide suite lock: before the test gate, train.sh sources
# $repo_root/orchestrator/ops/workstation/suite-lock.sh if it exists, else the
# installed $HOME/.local/lib/frood-workstation/suite-lock.sh, else runs
# unlocked and prints one stderr WARN. It takes the lock with
# suite_lock_acquire "frood train $ticket ($repo_root)" immediately before the
# test loop (lint stays outside it, because lint is cheap and must not queue)
# and releases it on every exit path: an EXIT trap, plus TERM/INT traps that
# kill a running test child first (TERM, wait up to 2 s, then KILL) and then
# release and exit 143/130. While the lock is held, FROOD_SUITE_LOCK_HELD=1 is
# exported to test children so a test that itself runs `make test` cannot
# deadlock on the lock. If the caller already holds the lock
# (FROOD_SUITE_LOCK_HELD=1 in the environment), acquire and release are skipped
# entirely (same rule as the Makefile test target). SUITE_LOCK=0 keeps the
# library's existing behaviour: it warns and takes no lock. Never fail the
# train for a missing lock library.
#
# The receipt gains two lines next to tests_source: — suite_lock_wait_s: N
# (wall seconds spent in acquire; 0 when skipped) and suite_lock:
# held|skipped (FROOD_SUITE_LOCK_HELD)|skipped (SUITE_LOCK=0)|unlocked (no
# lib).
#
# Train marker: after the main-checkout paths are resolved (below `main_root`),
# before lint, train.sh holds a marker
# $main_root/.opencode/board/trains/<ticket>.json =
# {"ticket", "pid": $$, "starttime": <field 22 of /proc/$$/stat, or null
# when /proc is absent>, "started": ISO-8601 UTC, "host"} (host is
# informational) so `dispatch.mjs cap --kind train` counts trains actually
# running instead of `ready` tickets. The marker is written atomically (temp
# file + ln, never an overwriting mv) and removed on every exit: an EXIT
# trap plus TERM/INT/HUP traps (the suite-lock release pattern below), with
# release_marker removing the file only when its pid is still ours — never
# another ticket's or another run's marker. A train waiting on the suite
# lock counts as running (its marker is held from before lint). When a live
# marker for the same ticket already exists the train prints
# `train: <ticket> already running (pid N)` and refuses with exit 4; a stale
# marker (dead pid, pid reused, or junk) is replaced.
#
# Exit codes: 0 = pass, 1 = test failure, 2 = lint failure, 4 = same ticket already running.
set -uo pipefail

ticket="${1:?usage: train.sh <ticket>}"

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

# Scrub provider credentials/base URLs from test-child environments. Sourcing
# defines scrub_provider_env() and does NOT run make (see ops/gate-check.sh).
. "$repo_root/ops/gate-check.sh"

# pytest interpreter: the checkout's own .venv/bin/python when executable,
# otherwise python3. Picked once here; never exported, PATH never changed.
if [ -x "$repo_root/.venv/bin/python" ]; then
  PYTEST_PYTHON="$repo_root/.venv/bin/python"
else
  PYTEST_PYTHON="python3"
fi

# ── suite lock library (box-wide lock shared by every repo on this box) ──
suite_lock_lib=""
if [ -f "$repo_root/orchestrator/ops/workstation/suite-lock.sh" ]; then
  suite_lock_lib="$repo_root/orchestrator/ops/workstation/suite-lock.sh"
elif [ -n "${HOME:-}" ] && [ -f "$HOME/.local/lib/frood-workstation/suite-lock.sh" ]; then
  suite_lock_lib="$HOME/.local/lib/frood-workstation/suite-lock.sh"
fi

# suite_lock_* state: set before the test gate and reported on the receipt.
suite_lock_held=0            # 1 = we acquired the lock; only we release it
suite_lock_wait_s=0          # wall seconds spent in acquire (0 when skipped)
suite_lock_line="unlocked (no lib)"

if [ -n "$suite_lock_lib" ]; then
  # shellcheck source=../orchestrator/ops/workstation/suite-lock.sh
  . "$suite_lock_lib"
else
  echo "train: WARN: suite-lock.sh not found — running the test gate without the box-wide lock" >&2
fi

REPORTS_ROOT="${FROOD_REPORTS_ROOT:-$HOME/.opencode/reports/frood-public}"
report_dir="$REPORTS_ROOT/$ticket"
receipt="$report_dir/receipt.md"
lint_log="$report_dir/lint.log"
pytest_log="$report_dir/pytest.log"
node_test_log="$report_dir/node-test.log"

mkdir -p "$report_dir"

started="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

TRAIN_PYTEST_TIMEOUT="${TRAIN_PYTEST_TIMEOUT:-1200}"
TRAIN_NODE_TIMEOUT="${TRAIN_NODE_TIMEOUT:-600}"

# main_root: the main checkout holding the untracked board ticket and Mandate
# (a worktree does not have them). Fall back to repo_root if the command fails.
main_root="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null | sed 's|/\.git$||' || true)"
if [ -z "$main_root" ]; then
  main_root="$repo_root"
fi
ticket_json="$main_root/.opencode/board/tickets/$ticket.json"
mandate_path="$main_root/.opencode/reports/$ticket/mandate.md"

# ── train marker: one live marker per running train ─────────────
# Held from here (before lint) until every exit, so the lint-failure,
# no-tests and test-resolution exits below remove it too, and so a train
# waiting on the suite lock still counts as running. Cleanup never depends
# on the lock library.
train_trains_dir="$main_root/.opencode/board/trains"
train_marker="$train_trains_dir/$ticket.json"
train_marker_tmp=""

# proc_starttime <pid>: field 22 of /proc/<pid>/stat (the starttime), or
# nothing when /proc is absent or unreadable. The comm field may hold
# spaces or parens, so everything through the pid and comm is stripped with
# sed first (the remainder starts at the state field; starttime is then
# field 20 of it), and the state letter is validated before trusting the
# field number.
proc_starttime() {
  local pid="$1" stat_text rest cur
  [ -r "/proc/$pid/stat" ] || return 1
  stat_text="$(cat "/proc/$pid/stat" 2>/dev/null)" || return 1
  rest="$(printf '%s' "$stat_text" | sed 's/^[0-9][0-9]* (.*) //')"
  case "$rest" in [A-Z]\ *) ;; *) return 1 ;; esac
  cur="$(printf '%s' "$rest" | awk '{print $20}' 2>/dev/null)"
  case "$cur" in ''|*[!0-9]*) return 1 ;; *) printf '%s' "$cur" ;; esac
}

# marker_pid_live <pid> <starttime>: 0 when that process is alive.
# kill -0 succeeding means alive; EPERM ("Operation not permitted") also
# means alive — the process exists, it is just not ours. Anything else
# (ESRCH, a missing or non-numeric pid) means stale. When a starttime is
# given and /proc/<pid>/stat reads, it must still match, so a recycled pid
# never counts as the marker's owner.
marker_pid_live() {
  local pid="$1" want="$2" err cur
  case "$pid" in ''|*[!0-9]*) return 1 ;; esac
  # LC_ALL=C: the kill builtin's message is localised, so force English
  # before matching EPERM below.
  if err="$(LC_ALL=C kill -0 "$pid" 2>&1)"; then
    :
  else
    case "$err" in
      *"Operation not permitted"* | *"operation not permitted"*) ;; # EPERM: exists, not ours -> alive
      *)
        # A localised EPERM looks like any other failure: when /proc/<pid>
        # still exists the process is alive (identity is checked below by
        # starttime). A truly dead pid has no /proc entry.
        [ -r "/proc/$pid/stat" ] || return 1
        ;;
    esac
  fi
  if [ -n "$want" ]; then
    case "$want" in *[!0-9]*) return 1 ;; esac
    cur="$(proc_starttime "$pid")" || cur=""
    [ -z "$cur" ] || [ "$cur" = "$want" ] || return 1
  fi
  return 0
}

# read_marker_ids <file>: print the marker's pid and starttime, one per
# line (each empty when the file is junk or unreadable).
read_marker_ids() {
  python3 - "$1" 2>/dev/null <<'PY' || { printf '\n\n'; return 0; }
import json, sys
try:
    d = json.load(open(sys.argv[1]))
    pid = d.get("pid")
    st = d.get("starttime")
    print(pid if isinstance(pid, int) else "")
    print(st if isinstance(st, int) else "")
except Exception:
    print("")
    print("")
PY
}

json_escape() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'
}

# Remove our marker, and only ours: the file must still carry our pid, so
# we never delete another ticket's marker or another run's replacement. A
# leftover acquire temp file is dropped too. Safe on every exit path.
release_marker() {
  [ -n "$train_marker_tmp" ] && rm -f "$train_marker_tmp"
  train_marker_tmp=""
  [ -n "$train_marker" ] || return 0
  [ -f "$train_marker" ] || return 0
  local cur_pid
  cur_pid="$(read_marker_ids "$train_marker" | sed -n '1p')"
  if [ "$cur_pid" = "$$" ]; then
    rm -f "$train_marker"
  fi
}

# Create our marker with ln (create-if-absent, never an overwriting mv).
# A live same-ticket marker refuses with exit 4; a stale one is replaced.
acquire_train_marker() {
  local self_start started host tmp ids epid estart start_json n
  self_start="$(proc_starttime "$$")" || self_start=""
  started="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  host="$(hostname 2>/dev/null || printf 'unknown')"
  mkdir -p "$train_trains_dir"
  if [ -n "$self_start" ]; then start_json="$self_start"; else start_json="null"; fi
  for n in 1 2 3; do
    tmp="$(mktemp "$train_trains_dir/.${ticket}.XXXXXX")" || {
      echo "train: cannot create marker temp file in $train_trains_dir" >&2
      exit 1
    }
    train_marker_tmp="$tmp"
    printf '{"ticket":"%s","pid":%s,"starttime":%s,"started":"%s","host":"%s"}\n' \
      "$(json_escape "$ticket")" "$$" "$start_json" "$started" "$(json_escape "$host")" >"$tmp"
    if ln "$tmp" "$train_marker" 2>/dev/null; then
      rm -f "$tmp"
      train_marker_tmp=""
      return 0
    fi
    rm -f "$tmp"
    train_marker_tmp=""
    ids="$(read_marker_ids "$train_marker")"
    epid="$(printf '%s' "$ids" | sed -n '1p')"
    estart="$(printf '%s' "$ids" | sed -n '2p')"
    if [ -n "$epid" ] && marker_pid_live "$epid" "$estart"; then
      echo "train: $ticket already running (pid $epid)" >&2
      exit 4
    fi
    # Stale (junk, or vanished) marker: another run died holding it. Remove
    # it only if it is still the file just inspected — a concurrent
    # same-ticket run may have replaced it meanwhile, in which case loop
    # around and re-evaluate instead of deleting its marker (the next pass
    # then sees it live and exits 4, or claims the freed slot).
    if [ "$(read_marker_ids "$train_marker")" != "$ids" ]; then
      continue
    fi
    rm -f "$train_marker" # stale marker: another run died holding it
  done
  echo "train: cannot acquire marker for $ticket (another train is racing it)" >&2
  exit 4
}

# The marker is held from here (before lint): exactly one EXIT trap at a
# time, plus early TERM/INT/HUP traps that exit with the usual codes — the
# EXIT trap below removes the marker on each of them.
trap 'release_marker' EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
trap 'exit 129' HUP
acquire_train_marker

# Resolution globals. tests_receipt_lines is written into the receipt after
# local_head_sha: and before the detail; it is empty for a lint failure
# (exit 2), which happens before any test resolution.
tests_source="none"
tests_list=""
tests_receipt_lines=""

# Private temp root for the test children (2026-11-28 inode exhaustion: a bare
# `node --test` does not load run-tmp.mjs, so the train gives its pytest and
# node --test children a private TMPDIR removed on every exit path). Declared
# here with the other globals BEFORE the trap block: the script runs
# `set -u`, and an early exit (lint exit 2, no tests, lock unavailable) runs
# the EXIT trap before this would otherwise be assigned. Every read uses
# ${train_tmp:-}.
train_tmp=""

write_receipt() {
  local status="$1" exit_code="$2" detail="${3:-}"
  cat >"$receipt" <<EOF
# train receipt — $ticket

status: $status
started: $started
finished: $(date -u +%Y-%m-%dT%H:%M:%SZ)
exit_code: $exit_code
local_head_sha: $(git rev-parse HEAD)
$tests_receipt_lines
$detail
EOF
}

# ── 1. board verify: lint ───────────────────────────────────────
if [ -x "$repo_root/.venv/bin/ruff" ]; then
  lint_cmd=(make lint)
  lint_label="make lint"
else
  # No project venv in this checkout; fall back to ruff on PATH so the gate
  # still runs (and so train.sh works from a fresh clone before install-dev).
  lint_cmd=(ruff check .)
  lint_label="ruff check . (no .venv; make lint unavailable)"
fi

echo "train: $ticket — $lint_label"
if ! ( scrub_provider_env; exec "${lint_cmd[@]}" ) >"$lint_log" 2>&1; then
  write_receipt "lint failure" 2
  cat "$lint_log" >&2
  echo "train: lint failed (exit 2)"
  exit 2
fi

# ── 2. pinned tests for the ticket ─────────────────────────────
# (a) python convention — <ticket> used verbatim (no hyphen->underscore mapping).
test_file="tests/test_${ticket}_demo.py"
if [ ! -f "$test_file" ]; then
  test_file="tests/test_$ticket.py"
fi

if [ -f "$test_file" ]; then
  tests_source="python-convention"
  tests_list="$test_file"
else
  # (b) board ticket blast_radius[].test values, array order, de-duped first occurrence.
  board_lines=""
  if [ -f "$ticket_json" ]; then
    board_lines="$(python3 - "$ticket_json" <<'PY' 2>&1
import json, sys
path = sys.argv[1]
try:
    with open(path) as f:
        data = json.load(f)
except Exception:
    print("UNREADABLE_JSON " + path)
    sys.exit(0)
tests = []
for entry in (data.get("blast_radius") or []):
    if not isinstance(entry, dict):
        continue
    t = entry.get("test")
    if t is None or t == "":
        continue
    if t not in tests:
        tests.append(t)
for t in tests:
    print(t)
PY
)"
    if [[ "$board_lines" == UNREADABLE_JSON\ * ]]; then
      write_receipt "test failure" 1 "detail: unreadable board ticket json: $ticket_json"
      echo "train: unreadable board ticket json: $ticket_json" >&2
      exit 1
    fi
  fi

  if [ -n "$board_lines" ]; then
    tests_source="board-ticket"
    tests_list="$board_lines"
  else
    # (c) Mandate ^tests: line (only when the ticket JSON yields nothing).
    mandate_raw=""
    if [ -f "$mandate_path" ]; then
      mandate_raw="$(awk '/^tests:/{sub(/^tests:[ \t]*/,""); print; exit}' "$mandate_path")"
    fi
    if [ -n "$mandate_raw" ]; then
      tests_source="mandate"
      # split on commas and whitespace, drop empties, de-dupe keeping order.
      # set -f: a token is a path, never a glob pattern.
      set -f
      tests_list="$(printf '%s\n' ${mandate_raw//,/ } | awk 'NF && !seen[$0]++')"
      set +f
    fi
  fi
fi

# Build the comma-joined receipt value (empty when none).
tests_csv="$(printf '%s\n' "$tests_list" | paste -sd, -)"
tests_receipt_lines="tests_source: $tests_source
tests: $tests_csv
python: $PYTEST_PYTHON"

# (d) nothing found -> exit 1 naming every source tried.
if [ "$tests_source" = "none" ]; then
  write_receipt "test failure" 1 "detail: no tests found for ticket $ticket (tried tests/test_${ticket}_demo.py, tests/test_$ticket.py, $ticket_json, $mandate_path)"
  echo "train: no test file for ticket $ticket" >&2
  exit 1
fi

# Before running anything, every resolved path must exist under repo_root.
while IFS= read -r f; do
  [ -z "$f" ] && continue
  if [ ! -f "$repo_root/$f" ]; then
    write_receipt "test failure" 1 "detail: listed test not found: $f"
    echo "train: listed test not found: $f" >&2
    exit 1
  fi
done <<< "$tests_list"

# child_pid is the pid of the test child currently running under the lock (the
# timeout wrapper). GNU timeout does not forward signals to the command it
# wraps, so the job is launched with job control (`set -m`), which gives it its
# own process group; the TERM/INT traps signal -$child_pid, i.e. the whole
# group, so the test process itself dies and none outlives train.sh.
child_pid=""

# suite_lock_in_play: set to 1 once we enter the acquire path (we have a queue
# ticket and/or the lock itself). The EXIT/TERM/INT traps then call
# suite_lock_release unconditionally: it guards on SUITE_LOCK_HELD internally,
# so after acquire it releases held/, and mid-acquire (SUITE_LOCK_HELD still 0)
# it removes the leftover queue ticket. Never call it when we never touched
# the lock (SUITE_LOCK_HELD skipped, or no lib loaded).
suite_lock_in_play=0

# Release the suite lock exactly once: only when we are the ones who acquired
# it (suite_lock_release also guards on SUITE_LOCK_HELD internally).
release_our_lock() {
  if [ "$suite_lock_in_play" = "1" ]; then
    suite_lock_release
    suite_lock_in_play=0
    suite_lock_held=0
  fi
}

# Remove the private train temp root on every exit path. Only a path whose
# basename matches frood-train-* is ever removed (never an empty or unrelated
# path). Idempotent: safe to run from both kill_child_release_exit and the
# EXIT trap.
cleanup_train_tmp() {
  local base=""
  if [ -n "${train_tmp:-}" ]; then
    base="$(basename -- "$train_tmp")"
  fi
  case "$base" in
    frood-train-*)
      rm -rf -- "$train_tmp" || true
      ;;
  esac
  train_tmp=""
}

# Kill a running test child (its whole process group, since timeout does not
# forward signals), wait up to 2 s, KILL if still alive, then release the lock
# and exit with the given code.
kill_child_release_exit() {
  local code="$1" i
  if [ -n "$child_pid" ] && kill -0 "$child_pid" 2>/dev/null; then
    kill -TERM -- "-$child_pid" 2>/dev/null || true
    for i in 1 2; do
      kill -0 "$child_pid" 2>/dev/null || break
      sleep 1
    done
    if kill -0 "$child_pid" 2>/dev/null; then
      kill -KILL -- "-$child_pid" 2>/dev/null || true
    fi
    wait "$child_pid" 2>/dev/null || true
  fi
  cleanup_train_tmp
  release_our_lock
  exit "$code"
}

on_term() { kill_child_release_exit 143; }
on_int()  { kill_child_release_exit 130; }
# SIGHUP runs the EXIT trap too; handle it explicitly so the test child dies
# before we release, and we exit 129 instead of silently continuing unlocked.
on_hup()  { kill_child_release_exit 129; }

trap 'on_term' TERM
trap 'on_int' INT
trap 'on_hup' HUP
trap 'cleanup_train_tmp; release_our_lock; release_marker' EXIT

# ── take the box-wide suite lock right before the test gate ─────────────
# Lint (above) stays outside the lock: it is cheap and must not queue.
# The timeouts (TRAIN_PYTEST_TIMEOUT / TRAIN_NODE_TIMEOUT) cover only the test
# run, never the lock wait.
if [ -n "$suite_lock_lib" ]; then
  if [ "${FROOD_SUITE_LOCK_HELD:-0}" = "1" ]; then
    # The caller already holds the lock: skip acquire and release entirely.
    suite_lock_line="skipped (FROOD_SUITE_LOCK_HELD)"
  else
    suite_lock_in_play=1
    lock_start="$(date +%s)"
    if suite_lock_acquire "frood train $ticket ($repo_root)"; then
      lock_end="$(date +%s)"
      suite_lock_wait_s=$(( lock_end - lock_start ))
      [ "$suite_lock_wait_s" -lt 0 ] && suite_lock_wait_s=0
      if [ "${SUITE_LOCK:-1}" = "0" ]; then
        # The library warned and took no lock.
        suite_lock_line="skipped (SUITE_LOCK=0)"
      else
        suite_lock_line="held"
        suite_lock_held=1
        # Test children inherit this: a test that runs `make test` must not
        # deadlock trying to take a lock we already hold.
        export FROOD_SUITE_LOCK_HELD=1
      fi
    else
      lock_rc=$?
      write_receipt "test failure" 1 "$tests_receipt_lines
suite_lock_wait_s: 0
suite_lock: unlocked
detail: suite lock unavailable (rc $lock_rc)"
      echo "train: suite lock unavailable (rc $lock_rc)" >&2
      exit 1
    fi
  fi
fi

tests_receipt_lines="$tests_receipt_lines
suite_lock_wait_s: $suite_lock_wait_s
suite_lock: $suite_lock_line"

# Private train temp root for the test children only — never exported
# script-wide, so the train's own files (receipts, logs under $report_dir)
# never land in it. Passed as env prefixes to the two test children in
# run_test_file only. The EXIT trap (and kill_child_release_exit) removes it.
if ! train_tmp="$(mktemp -d "${TMPDIR:-/tmp}/frood-train-XXXXXX")"; then
  train_tmp=""
  write_receipt "test failure" 1 "detail: cannot create train temp dir"
  echo "train: cannot create train temp dir" >&2
  exit 1
fi
tests_receipt_lines="$tests_receipt_lines
train_tmp: private"

# Run one test file under the lock, in the background so a TERM/INT trap can
# kill the child. `set -m` gives the background job its own process group, so
# the trap addresses the whole group (-$child_pid) rather than just the
# timeout wrapper (which does not forward signals).
run_test_file() {
  local f="$1" rc=0
  set -m
  case "$f" in
    *.py)
      # pytest must be importable by the python interpreter. System python3
      # resolves user site-packages from $HOME; a redirected HOME (e.g. a test
      # fake home) hides pytest installed in the real home's site-packages.
      # Run the python child with a real home so the test gate can always
      # import pytest, without changing train.sh's own HOME usage.
      real_home="$(getent passwd "${LOGNAME:-$(id -un)}" 2>/dev/null | cut -d: -f6)"
      real_home="${real_home:-$HOME}"
      ( scrub_provider_env; exec env TMPDIR="$train_tmp" TMP="$train_tmp" TEMP="$train_tmp" HOME="$real_home" timeout -k 10 "$TRAIN_PYTEST_TIMEOUT" "$PYTEST_PYTHON" -m pytest "$f" -q ) >>"$pytest_log" 2>&1 < /dev/null &
      child_pid=$!
      ;;
    *.test.mjs|*.test.js)
      local guard="$repo_root/orchestrator/tests/support/real-home-guard.mjs"
      local -a node_args=()
      if [[ ${f#./} == orchestrator/tests/* && -f "$guard" ]]; then
        node_args=(--import "$guard")
      fi
      ( scrub_provider_env; exec env TMPDIR="$train_tmp" TMP="$train_tmp" TEMP="$train_tmp" timeout -k 10 "$TRAIN_NODE_TIMEOUT" node "${node_args[@]}" --test "$f" ) >>"$node_test_log" 2>&1 < /dev/null &
      child_pid=$!
      ;;
  esac
  set +m
  wait "$child_pid"; rc=$?
  child_pid=""
  return $rc
}

# Run serially, one file at a time; the first failure stops the run.
# Logs start empty each run, so a failure never dumps a previous run's output.
: >"$pytest_log"
: >"$node_test_log"
while IFS= read -r f; do
  [ -z "$f" ] && continue
  case "$f" in
    *.py|*.test.mjs|*.test.js)
      run_test_file "$f"; rc=$?
      if [ "$rc" -ne 0 ]; then
        if [ "$rc" -eq 124 ] || [ "$rc" -eq 137 ]; then
          case "$f" in
            *.py) detail="detail: pytest timed out after ${TRAIN_PYTEST_TIMEOUT}s: $f" ;;
            *) detail="detail: node --test timed out after ${TRAIN_NODE_TIMEOUT}s: $f" ;;
          esac
        elif [ "$tests_source" = "python-convention" ]; then
          detail=""  # keep today's behaviour: no detail on a plain pytest failure
        else
          detail="detail: test failed: $f"
        fi
        write_receipt "test failure" 1 "$detail"
        case "$f" in
          *.py)
            cat "$pytest_log" >&2
            echo "train: pytest failed (exit 1)" >&2
            ;;
          *.test.mjs|*.test.js)
            cat "$node_test_log" >&2
            echo "train: node --test failed (exit 1)" >&2
            ;;
        esac
        exit 1
      fi
      ;;
    *)
      write_receipt "test failure" 1 "detail: no runner for $f"
      echo "train: no runner for $f" >&2
      exit 1
      ;;
  esac
done <<< "$tests_list"

# ── 3. receipt + local-HEAD sha readback ────────────────────────
write_receipt "pass" 0
echo "local-HEAD sha: $(git rev-parse HEAD)"
exit 0
