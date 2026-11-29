#!/usr/bin/env bash
#
# suite-run.sh — run one command in its own transient systemd user unit.
#
# WHY: heavy test runs started from a Claude Code session live in the desktop
# app's cgroup (app-com.anthropic.Claude-*.scope under app.slice). When the box
# runs out of memory, systemd-oomd kills the biggest swap user in app.slice —
# the whole app scope, 1,300 processes and every session with it (2026-11-28:
# three kills in one evening, 23–25G mem / 47–49G swap peaks). A transient
# `systemd-run --user` unit lands in app.slice as a SIBLING of the Claude scope,
# so the run's memory no longer counts to the app — and with MemoryMax set, a
# runaway suite becomes oomd's candidate instead of the app. MemorySwapMax is
# deliberately NOT capped (a swap-less unit would be invisible to oomd's
# swap-based kill and oomd would pick the app scope again).
#
# Usage: suite-run.sh [--name <unit>] [--memory-max <size>] -- <cmd...>
#   --name        unit becomes frood-suite-<name>-<pid> (default: run)
#   --memory-max  MemoryMax for the unit (default SUITE_RUN_MEMORY_MAX or 6G);
#                 MemoryHigh is set to 5/6 of it so the kernel throttles the
#                 suite before the hard cap kills it
#   SUITE_RUN=0   skip systemd entirely and run the command directly (no WARN)
#
# Without a working systemd user bus the command runs directly with one WARN on
# stderr. Signals TERM/INT/HUP stop the unit (the stop is retried until the
# systemd-run child has exited, bounded ~10 s, so a signal landing before the
# unit registers cannot release the caller while the suite runs) and exit
# 143/130. When the unit's result is oom-kill, print an ERROR line and
# exit 137 so it is never read as a test failure. After every run the unit is
# reset-failed: failed units are not always garbage-collected promptly
# (CollectMode=inactive only sweeps them on a later manager event), and
# reset-failed unloads the dead transient unit at once. If no result line
# was captured at all, the unit is stopped before exiting.
#

NAME="run"
MEMMAX="${SUITE_RUN_MEMORY_MAX:-6G}"

while [ $# -gt 0 ]; do
  case "$1" in
    --name|--memory-max)
      # --name/--memory-max take a value: without one the shift below would
      # fail without shifting and the loop would never terminate.
      if [ $# -lt 2 ]; then
        echo "usage: suite-run.sh [--name <unit>] [--memory-max <size>] -- <cmd...>" >&2
        exit 2
      fi
      case "$1" in
        --name) NAME="$2" ;;
        --memory-max) MEMMAX="$2" ;;
      esac
      shift 2
      ;;
    --) shift; break ;;
    -*) echo "ERROR: suite-run: unknown option $1" >&2; exit 2 ;;
    *) break ;;
  esac
done
[ -n "$MEMMAX" ] || MEMMAX="6G"

if [ $# -eq 0 ]; then
  echo "usage: suite-run.sh [--name <unit>] [--memory-max <size>] -- <cmd...>" >&2
  exit 2
fi
# Untouched copy of the command: the direct fallbacks below run this, never
# the resolved path (resolution can fail or rewrite argv[0]).
ORIG_ARGS=("$@")

# SUITE_RUN=0: direct, silent.
if [ "${SUITE_RUN:-1}" = "0" ]; then
  exec "${ORIG_ARGS[@]}"
fi

warn_and_direct() {  # $1 = reason; the rest is the command, run directly
  local _reason="$1"
  shift
  echo "WARN: suite-run: $_reason, running directly" >&2
  exec "$@"
}

# Probes (each bounded): a systemd-run binary and a reachable user bus.
if ! command -v systemd-run >/dev/null 2>&1; then
  warn_and_direct "systemd-run not found" "${ORIG_ARGS[@]}"
fi
if ! timeout 5 systemctl --user show-environment >/dev/null 2>&1; then
  warn_and_direct "no systemd user bus" "${ORIG_ARGS[@]}"
fi

# Resolve argv[0] to an absolute path: systemd-run does not use the caller's
# PATH for the command, and the unit gets only the allowlisted environment.
# A `command -v` result with no slash is a shell builtin, function or alias —
# not runnable in a unit — so run it directly with the WARN instead of
# rewriting it to a bogus $PWD path.
CMD_ABS="$(command -v "$1" 2>/dev/null)" || CMD_ABS=""
if [ -z "$CMD_ABS" ]; then
  echo "ERROR: suite-run: command not found: $1" >&2
  exit 127
fi
case "$CMD_ABS" in
  */*) ;;
  *) warn_and_direct "command is a shell builtin or function: $1" "${ORIG_ARGS[@]}" ;;
esac
case "$CMD_ABS" in
  /*) ;;
  # Make it absolute WITHOUT resolving symlinks (-s): the final component
  # may be a venv or shim symlink (e.g. .venv/bin/python -> /usr/bin/python)
  # and resolving it would lose the venv context (pyvenv.cfg lookup) and run
  # the bare system interpreter instead. Verified 2026-11-29: plain realpath
  # broke `make check` with ModuleNotFoundError: aiofiles.
  *) CMD_ABS="$(realpath -s -m "$PWD/$CMD_ABS" 2>/dev/null)" || CMD_ABS="$PWD/$1" ;;
esac
shift
set -- "$CMD_ABS" "$@"

# Unit name: keep it a valid unit name even with an odd --name.
# shellcheck disable=SC2001
SAFE_NAME="$(printf '%s' "$NAME" | sed 's/[^A-Za-z0-9:_.-]/_/g')"
[ -n "$SAFE_NAME" ] || SAFE_NAME="run"
UNIT="frood-suite-${SAFE_NAME}-$$"

# MemoryHigh = 5/6 of MemoryMax, in bytes. Unparseable sizes still pass
# MemoryMax through and simply skip the High throttle.
HIGH_ARGS=()
if [[ "$MEMMAX" =~ ^([0-9]+)([KkMmGgTt])?$ ]]; then
  N="${BASH_REMATCH[1]}"
  case "${BASH_REMATCH[2]}" in
    K|k) MULT=1024 ;;
    M|m) MULT=1048576 ;;
    G|g) MULT=1073741824 ;;
    T|t) MULT=1099511627776 ;;
    *) MULT=1 ;;
  esac
  BYTES=$(( N * MULT ))
  HIGH_ARGS=(-p "MemoryHigh=$(( BYTES * 5 / 6 ))")
fi

# Explicit environment allowlist: systemd-run does not pass the caller's
# environment through, so forward exactly these when set. Never the whole env.
# Passed as --setenv=NAME (no value on argv: systemd-run takes the value from
# its own environment, which the export below guarantees), so secrets never
# sit on the command line or in the unit's properties — verified on
# systemd 262, 2026-11-29.
ENV_ARGS=()
for _v in PATH HOME TMPDIR LANG LC_ALL VIRTUAL_ENV PYTHONPATH; do
  if [ -n "${!_v+x}" ]; then
    export "$_v" 2>/dev/null || true
    ENV_ARGS+=(--setenv="$_v")
  fi
done
for _v in $(compgen -e); do
  case "$_v" in
    FROOD_*|SUITE_LOCK*) ENV_ARGS+=(--setenv="$_v") ;;
  esac
done

# Capture a copy of systemd-run's stderr (its own "Running as unit:" /
# "Finished with result:" lines plus the command's stderr, which still streams
# live to our stderr via tee) so the unit result can be read afterwards. With
# --collect the unit is gone by the time systemd-run exits, and a post-hoc
# `show -p Result` just returns defaults — verified 2026-11-29.
CAP="$(mktemp "${TMPDIR:-/tmp}/frood-suite-run-XXXXXX.log" 2>/dev/null)" || \
  warn_and_direct "cannot create temp file" "${ORIG_ARGS[@]}"
exec {CAPFD}> >(tee "$CAP" >&2) || warn_and_direct "cannot capture output" "${ORIG_ARGS[@]}"

cleanup_cap() {
  exec {CAPFD}>&- 2>/dev/null || true
  rm -f "$CAP"
}

# Unload the transient unit. Failed units are not always garbage-collected
# promptly (CollectMode=inactive only sweeps them on a later manager event,
# verified 2026-11-29: exit-3 units lingered for an hour while identical
# success units vanished at once), so reset-failed explicitly — on a dead
# unit it clears the failed state and the unit is unloaded. Best-effort and
# bounded: never fail the run over cleanup.
unload_unit() {
  timeout 5 systemctl --user reset-failed "$UNIT" >/dev/null 2>&1
}

STOPPING=0
LAUNCHING=0  # set to 1 immediately before the systemd-run fork below, so a
             # trap can tell "signalled before launch" (exit at once) from
             # "signalled after fork" (the unit may still register)

# Bounded stop-until-exited: retry `stop` every 0.5 s up to ~10 s until the
# systemd-run child has exited and the unit reports gone. A signal landing
# after the fork but before the unit is registered (or before RUNPID is set)
# makes a single `stop` fail on a not-yet-loaded unit; without the retry the
# caller would exit while the suite goes on to run. An unset RUNPID counts as
# not-exited (keep stopping — any unit registering inside the window is
# caught by a later iteration); LAUNCHING=0 means the fork never happened.
stop_unit_sync() {
  local end=$((SECONDS + 10)) state
  while :; do
    timeout 5 systemctl --user stop "$UNIT" >/dev/null 2>&1
    if [ -n "$RUNPID" ] && ! kill -0 "$RUNPID" 2>/dev/null; then
      state=$(timeout 5 systemctl --user show -p ActiveState --value "$UNIT" 2>/dev/null)
      case "$state" in ""|inactive|failed) return 0 ;; esac
    elif [ "$LAUNCHING" = "0" ]; then
      return 0
    fi
    [ $SECONDS -ge $end ] && return 1
    sleep 0.5
  done
}

on_term() {  # TERM/HUP -> stop the unit, reap the child, exit 143
  [ "$STOPPING" = "1" ] && return
  STOPPING=1
  trap '' TERM INT HUP
  stop_unit_sync
  wait "$RUNPID" 2>/dev/null
  unload_unit
  cleanup_cap
  exit 143
}
on_int() {  # INT -> same, exit 130
  [ "$STOPPING" = "1" ] && return
  STOPPING=1
  trap '' TERM INT HUP
  stop_unit_sync
  wait "$RUNPID" 2>/dev/null
  unload_unit
  cleanup_cap
  exit 130
}
trap on_term TERM HUP
trap on_int INT

LAUNCHING=1
systemd-run --user --unit="$UNIT" --wait --pipe \
  --nice=10 \
  "${HIGH_ARGS[@]}" \
  -p "MemoryMax=$MEMMAX" \
  -p RuntimeMaxSec=7200 \
  -p TimeoutStopSec=10 \
  --working-directory="$PWD" \
  "${ENV_ARGS[@]}" \
  "$@" 2>&$CAPFD &
RUNPID=$!
exec {CAPFD}>&-  # our copy closed; tee sees EOF when systemd-run exits
wait "$RUNPID"
RC=$?
trap - TERM INT HUP

# The capture holds systemd-run's stderr. Poll briefly for the result line —
# systemd-run printed it before exiting; only the tee lag can delay it.
for ((i = 0; i < 50; i++)); do
  grep -q "Finished with result:" "$CAP" 2>/dev/null && break
  sleep 0.1
done

if ! grep -q "^Running as unit:" "$CAP" 2>/dev/null; then
  # The unit never started (bad property, bad directory, ...): systemd is
  # unusable for this run, so run directly rather than fail opaquely.
  echo "WARN: suite-run: unit failed to start, running directly" >&2
  cleanup_cap
  exec "${ORIG_ARGS[@]}"
fi

# No result line captured (systemd-run died, or the bus dropped the reply):
# the unit may still be running with nobody watching it, so stop it before
# exiting rather than leaving an orphan behind. Ignored errors: best-effort.
if ! grep -q "Finished with result:" "$CAP" 2>/dev/null; then
  timeout 15 systemctl --user stop "$UNIT" >/dev/null 2>&1
fi

RESULT="$(grep -E "^[[:space:]]*Finished with result:" "$CAP" 2>/dev/null | tail -1 | awk '{print $NF}')"
unload_unit
if [ "$RC" -ne 0 ] && [ "$RESULT" = "oom-kill" ]; then
  echo "ERROR: suite unit hit MemoryMax=$MEMMAX" >&2
  cleanup_cap
  exit 137
fi
cleanup_cap
exit "$RC"
