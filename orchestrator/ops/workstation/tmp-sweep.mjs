#!/usr/bin/env node
// Frood /tmp sweep backstop (Linux; hourly via frood-tmp-sweep.timer).
//
// 2026-11-28: /tmp (tmpfs, 1,048,576 inodes) ran out of inodes; every session
// on the box failed with ENOSPC. 83,049 stale test temp dirs (1,932
// tmpXXXXXXXX, 1,791 orch-ho-*, 1,213 orch-ocw-*, ~300 orch-scratch-<pid>-<ms>
// and ~90 more prefix families). tmp-leak-runs gave `npm test` and every
// pytest session a private TMPDIR removed at exit, but a bare
// `node --test <file>` outside the train (the train's per-file node step got
// its own private root; targeted worker runs did not) and worktrees on
// pre-b1bb3217 branches still write to the real /tmp. This hourly sweep
// deletes their leftovers. Its top-level pass selects entries that are
// (1) not in DENY, (2) named in PATTERNS, (3) not held open or as cwd by a
// live same-uid process, (4) an own-uid directory or regular file (never a
// symlink, socket, fifo or device), and (5) untouched — entry and everything
// down to depth 2 untouched — for longer than the max age.
//
// A separate pass inside own-uid pytest-of-* directories removes only
// inactive pytest-N directories older than 24 h, excluding pytest-current's
// target. The top-level pass skips dotfiles and desktop/runtime
// dirs (DENY covers .X11-unix, systemd-private-, tmux-, ssh-, pulse-, snap.,
// pytest-of-, tsx-, vscode-, sddm-, org.chromium, claude-*); names outside
// PATTERNS; files held by a live process; anything younger than the max age.
// workstation-tmp-sweep.test.mjs checks new test prefixes against PATTERNS.
//
//   node tmp-sweep.mjs [--dry-run] [--root <dir>] [--max-age-h <n>] [--proc <dir>]
//   defaults: root /tmp, max age 6 h. --proc overrides /proc (tests only).
// Off-switch: <stateDir>/tmp-sweep.off exists -> log `paused (tmp-sweep.off)`
// and exit 0, touching nothing. Log: <stateDir>/tmp-sweep.log, one JSON line
// per run (rotated at 1 MiB to .1), also printed to stdout for the journal.
//
// Node stdlib only, ESM, no deps.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Checked FIRST: a matching name is never selected, whatever PATTERNS says.
export const DENY = [
  /^claude-/,
  /^\./,
  /^systemd-private-/,
  /^tmux-/,
  /^ssh-/,
  /^pulse-/,
  /^snap\./,
  /^pytest-of-/,
  /^tsx-/,
  /^vscode-/,
  /^sddm-/,
  /^org\.chromium/,
];

export const PATTERNS = [
  // List the exact prefixes. A six-letter word like "backup" can look like a random suffix.
  /^(aff|pace|pacegate|pacegate-ro|pacegate-rotate|stt|stg|train-batch)-[A-Za-z0-9]{6}$/,
  /^tb-(count|home|lock|origin|reports|stub)-[A-Za-z0-9]{6}$/,
  /^ahp-(cfg|cfg-redact|cfg2|file|orch|real|reg|reg-redact|sym|test|ticket|wt)-[A-Za-z0-9]{6}$/,
  /^kaggle-(args|args2|base|chain|probe|probe-kq|rh|rh-up)-[A-Za-z0-9]{6}$/,
  /^kq-serve-(down|empty)-[A-Za-z0-9]{6}$/,
  /^(ccquiet|ccspool|ccusage-reminder|codex-evidence|codex-reports|codex-slots|codex-test|ctx-size|gpr-home|gpt|peer-id|proc-start|tmp-sweep-test)-[A-Za-z0-9]{6}$/,
  // Python tempfile.mkdtemp default: "tmp" + 8 chars.
  /^tmp[a-z0-9_]{8}$/,
  // Run roots (run-tmp preload, pytest conftest, train.sh children).
  /^(orch-test-run|frood-pytest|frood-train)-[A-Za-z0-9_]{6,8}$/,
  // Orchestrator scratch dirs (pid + epoch-ms suffix).
  /^orch-scratch-[0-9]+-[0-9]+$/,
  // mkdtemp families: the trailing 6-char mkdtemp suffix is required, so
  // names like orch-test-run-keepme-x or tck-diag never match.
  /^(orch|ws|gou|tck|mg|wv|desk|mcpreg|egress|secscan|svc|oc|redact|run-tmp-test|ccp|ccl|ccu|ccb|cclf|ccadv|ccc|fu|pmw|learn-cc-test|flushkick|golden-cap|not-a-wt|test-proc)(-[A-Za-z0-9]+)*-[A-Za-z0-9]{6}$/,
];

const LOG_MAX = 1024 * 1024;

function stateDir() {
  return process.env.FROOD_WS_STATE || path.join(os.homedir(), ".local", "state", "frood-workstation");
}

function logFile() {
  return path.join(stateDir(), "tmp-sweep.log");
}

function offFile() {
  return path.join(stateDir(), "tmp-sweep.off");
}

function defaultProcRoot() {
  return process.env.ORCH_PROC_ROOT || "/proc";
}

function olderThan(mtimeMs, nowMs, maxAgeMs) {
  return nowMs - mtimeMs > maxAgeMs;
}

// One pass over procRoot: every cwd plus every fd target of each numeric
// entry owned by uid. Errors ignored; bounded (no recursion).
function heldPaths(procRoot, uid) {
  const held = new Set();
  let entries;
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return held;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const dir = path.join(procRoot, name);
    try {
      if (fs.statSync(dir).uid !== uid) continue;
    } catch {
      continue;
    }
    try {
      held.add(fs.readlinkSync(path.join(dir, "cwd")));
    } catch {
      // vanished or unreadable — ignore
    }
    let fds;
    try {
      fds = fs.readdirSync(path.join(dir, "fd"));
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        held.add(fs.readlinkSync(path.join(dir, "fd", fd)));
      } catch {
        // vanished or unreadable — ignore
      }
    }
  }
  return held;
}

// "old" (entry and everything to depth 2 older than the max age), "young"
// (something fresh — keep, no error), or "error" (unreadable — keep, count).
// lstat only, never following links; never descends past grandchildren.
function ageVerdict(entryPath, isDir, nowMs, maxAgeMs) {
  let st;
  try {
    st = fs.lstatSync(entryPath);
  } catch {
    return "error";
  }
  if (!olderThan(st.mtimeMs, nowMs, maxAgeMs)) return "young";
  if (!isDir) return "old";
  let kids;
  try {
    kids = fs.readdirSync(entryPath);
  } catch {
    return "error";
  }
  for (const kid of kids) {
    const kidPath = path.join(entryPath, kid);
    let kst;
    try {
      kst = fs.lstatSync(kidPath);
    } catch {
      return "error";
    }
    if (!olderThan(kst.mtimeMs, nowMs, maxAgeMs)) return "young";
    if (!kst.isDirectory()) continue;
    let gkids;
    try {
      gkids = fs.readdirSync(kidPath);
    } catch {
      return "error";
    }
    for (const gk of gkids) {
      let gst;
      try {
        gst = fs.lstatSync(path.join(kidPath, gk));
      } catch {
        return "error";
      }
      if (!olderThan(gst.mtimeMs, nowMs, maxAgeMs)) return "young";
    }
  }
  return "old";
}

function inUse(entryPath, held) {
  for (const h of held) {
    if (h === entryPath || h.startsWith(entryPath + path.sep)) return true;
  }
  return false;
}

// A missing link is normal. Fail closed on a broken or unreadable link.
function pytestCurrent(parent) {
  const link = path.join(parent, "pytest-current");
  if (!fs.lstatSync(link, { throwIfNoEntry: false })) return null;
  return fs.realpathSync(link);
}

function ownedDir(dir) {
  const st = fs.lstatSync(dir);
  return st.isDirectory() && st.uid === process.getuid();
}

function sweepPytest(parent, now, held, dryRun, out) {
  if (!ownedDir(parent)) return;
  const current = pytestCurrent(parent);
  for (const name of fs.readdirSync(parent)) {
    if (!/^pytest-\d+$/.test(name)) continue;
    const dir = path.join(parent, name);
    try {
      if (dir === current || !ownedDir(dir) || inUse(dir, held)) continue;
      const age = ageVerdict(dir, true, now, 24 * 3600_000);
      if (age === "error") out.errors++;
      if (age !== "old") continue;
      if (dryRun) {
        out.wouldRemove.push(path.join(path.basename(parent), name));
      } else {
        // A pytest session may have updated the link during the age scan.
        if (!ownedDir(parent) || !ownedDir(dir) || dir === pytestCurrent(parent)) continue;
        fs.rmSync(dir, { recursive: true });
        out.pytest_removed++;
      }
    } catch {
      out.errors++;
    }
  }
}

// Select the top-level entries of root that ALL the removal rules hold for.
// Returns { selected, scanned, matched, kept_young, kept_in_use, errors }.
// Never throws for a readable root; never descends to decide.
export function selectEntries(root, nowMs, maxAgeMs, procRoot = defaultProcRoot()) {
  const out = { selected: [], scanned: 0, matched: 0, kept_young: 0, kept_in_use: 0, errors: 0 };
  let entries;
  try {
    entries = fs.readdirSync(root);
  } catch {
    out.errors += 1;
    return out;
  }
  const uid = process.getuid();
  const held = heldPaths(procRoot, uid);
  for (const name of entries) {
    out.scanned += 1;
    if (DENY.some((re) => re.test(name))) continue;
    if (!PATTERNS.some((re) => re.test(name))) continue;
    const entryPath = path.join(root, name);
    if (inUse(entryPath, held)) {
      out.kept_in_use += 1;
      continue;
    }
    let st;
    try {
      st = fs.lstatSync(entryPath);
    } catch {
      out.errors += 1;
      continue;
    }
    if (st.uid !== uid) continue;
    const isDir = st.isDirectory();
    if (!isDir && !st.isFile()) continue; // never a symlink, socket, fifo or device
    const verdict = ageVerdict(entryPath, isDir, nowMs, maxAgeMs);
    if (verdict === "error") {
      out.errors += 1;
      continue;
    }
    if (verdict === "young") {
      out.kept_young += 1;
      continue;
    }
    out.selected.push(name);
  }
  out.matched = out.selected.length;
  return out;
}

// Select then (unless dryRun) remove. Never throws; errors are counted.
// wouldRemove names the entries a dry run would delete.
export function sweep({ root, dryRun = false, maxAgeH = 6, now = Date.now(), procRoot } = {}) {
  const maxAgeMs = maxAgeH * 3600_000;
  const sel = selectEntries(root, now, maxAgeMs, procRoot ?? defaultProcRoot());
  let removed = 0;
  let errors = sel.errors;
  if (!dryRun) {
    for (const name of sel.selected) {
      try {
        // rmSync never follows a symlink inside; the entry itself was
        // lstat-checked as a dir or regular file above.
        fs.rmSync(path.join(root, name), { recursive: true, force: true });
        removed += 1;
      } catch {
        errors += 1;
      }
    }
  }
  const out = {
    scanned: sel.scanned,
    matched: sel.matched,
    removed,
    pytest_removed: 0,
    kept_young: sel.kept_young,
    kept_in_use: sel.kept_in_use,
    errors,
    wouldRemove: dryRun ? [...sel.selected] : [],
  };
  try {
    const real = fs.realpathSync(root);
    const parents = fs.readdirSync(real).filter((name) => /^pytest-of-.+/.test(name));
    // The first pass can take a while when thousands of entries are stale.
    if (!parents.length) return out;
    const held = heldPaths(procRoot ?? defaultProcRoot(), process.getuid());
    for (const name of parents) {
      try {
        sweepPytest(path.join(real, name), now, held, dryRun, out);
      } catch {
        out.errors++;
      }
    }
  } catch {
    out.errors++;
  }
  return out;
}

function rotateLog(lf) {
  try {
    if (fs.existsSync(lf) && fs.statSync(lf).size > LOG_MAX) fs.renameSync(lf, lf + ".1");
  } catch {
    // rotation is best-effort
  }
}

function appendLog(line) {
  try {
    fs.mkdirSync(stateDir(), { recursive: true });
    rotateLog(logFile());
    fs.appendFileSync(logFile(), line + "\n");
  } catch {
    // logging must never break a sweep
  }
}

function readInodes(root) {
  try {
    const s = fs.statfsSync(root);
    return s.files - s.ffree;
  } catch {
    return undefined;
  }
}

function usage() {
  console.error("usage: tmp-sweep.mjs [--dry-run] [--root <dir>] [--max-age-h <n>] [--proc <dir>]");
  process.exit(2);
}

function main(argv) {
  const opts = { dryRun: false, root: "/tmp", maxAgeH: 6, proc: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--root") opts.root = argv[++i] ?? "";
    else if (a === "--max-age-h") opts.maxAgeH = Number(argv[++i]);
    else if (a === "--proc") opts.proc = argv[++i] ?? "";
    else usage();
  }
  if (!opts.root || !Number.isFinite(opts.maxAgeH) || opts.maxAgeH < 0) usage();

  if (fs.existsSync(offFile())) {
    console.log("paused (tmp-sweep.off)");
    appendLog("paused (tmp-sweep.off)");
    process.exit(0);
  }

  // Refuse to run when the realpath of the root is / or is not a directory —
  // compare the realpath, not the argument, and never touch anything outside it.
  let real;
  try {
    real = fs.realpathSync(opts.root);
  } catch (err) {
    const line = JSON.stringify({ ts: new Date().toISOString(), root: opts.root, error: `cannot resolve root: ${err.message}` });
    console.log(line);
    appendLog(line);
    process.exit(2);
  }
  let isDir = false;
  try {
    isDir = fs.statSync(real).isDirectory();
  } catch {
    isDir = false;
  }
  if (real === "/" || !isDir) {
    const line = JSON.stringify({ ts: new Date().toISOString(), root: opts.root, error: `refusing to sweep non-directory root (realpath ${real})` });
    console.log(line);
    appendLog(line);
    process.exit(2);
  }

  const inodesBefore = readInodes(opts.root);
  const r = sweep({ root: opts.root, dryRun: opts.dryRun, maxAgeH: opts.maxAgeH, procRoot: opts.proc ?? undefined });
  const summary = {
    ts: new Date().toISOString(),
    root: opts.root,
    dryRun: opts.dryRun,
    maxAgeH: opts.maxAgeH,
    scanned: r.scanned,
    matched: r.matched,
    removed: r.removed,
    pytest_removed: r.pytest_removed,
    kept_young: r.kept_young,
    kept_in_use: r.kept_in_use,
    errors: r.errors,
    inodes_before: inodesBefore,
    inodes_after: readInodes(opts.root),
  };
  const line = JSON.stringify(summary);
  console.log(
    `tmp-sweep: root=${opts.root} dryRun=${opts.dryRun} scanned=${r.scanned} matched=${r.matched} removed=${r.removed} kept_young=${r.kept_young} kept_in_use=${r.kept_in_use} errors=${r.errors}`,
  );
  appendLog(line);
  if (opts.dryRun && r.wouldRemove.length) {
    // One JSON line per 200 names, then "+N more".
    const CAP_LINES = 10;
    for (let i = 0; i < r.wouldRemove.length && i < CAP_LINES * 200; i += 200) {
      appendLog(JSON.stringify({ ts: summary.ts, dryRun: true, wouldRemove: r.wouldRemove.slice(i, i + 200) }));
    }
    if (r.wouldRemove.length > CAP_LINES * 200) {
      appendLog(JSON.stringify({ ts: summary.ts, dryRun: true, wouldRemoveMore: `+${r.wouldRemove.length - CAP_LINES * 200} more` }));
    }
  }
  process.exit(0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
