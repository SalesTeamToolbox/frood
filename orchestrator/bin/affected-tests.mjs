#!/usr/bin/env node
// affected-tests.mjs — run only the orchestrator node tests a diff affects.
//
//   node affected-tests.mjs [--base <ref>] [--head <ref>] [--dir <repo>] [--run] [--timeout <s>] [--json]
//
// Selection: changed files (committed diff vs merge-base(base, head), plus the
// working tree when --head is omitted) are mapped to orchestrator/tests test
// files: a changed bin module selects tests naming it (transitively through
// bin modules that import it), a changed test selects itself, other paths
// select tests naming the path. Falls back to the full suite for
// package.json / package-lock.json / no-window.mjs, unmapped helpers or ops
// files, >= 60% of test files, or a missing base ref.
//
// With --head the test file list is taken from `git ls-tree -r --name-only
// <head> orchestrator/tests` (the head tree) rather than the on-disk walk;
// test *text* is still read from the worktree, so --head assumes a checked-out
// commit whose tests exist on disk. Without --head the on-disk walk is unchanged.
//
// Plain output: files to run, one per line, relative to orchestrator/,
// sorted (`tests/**/*.test.mjs` for full, nothing for none). Reasons go to
// stderr, one per line, prefixed `affected-tests: `. --json prints exactly
// one object to stdout (to stderr under --run, so stdout carries only the
// run's own output). --run executes the selection under the box-wide suite
// lock (unless FROOD_SUITE_LOCK_HELD=1) and exits with its code.
//
// Exit codes: 0 ok (and the test result's status under --run), 2 usage
// error, 3 git failure. Pure node, no dependencies.
import "./no-window.mjs"; // hide console windows of every child process (Windows)
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 64 << 20;
const FULL_THRESHOLD = 0.6;

// Token boundaries: `name` matches when the char before it is not in
// [A-Za-z0-9_.-] and the char after it is not in [A-Za-z0-9_-], so
// `usage.mjs` does not match `cc-usage.mjs` and `desk.mjs?tag=x` matches
// `desk.mjs`. Comments count (over-selecting is safe).
const BEFORE_RE = /[A-Za-z0-9_.-]/;
const AFTER_RE = /[A-Za-z0-9_-]/;
// The last path segment immediately before the token: `fixtures/x/board.mjs`
// ends in `x/`, `../bin/desk.mjs` ends in `bin/`.
const DIRSEG_RE = /([A-Za-z0-9_.\-~]+)\/$/;

// Does `name` occur in `text` with token boundaries? With binDirAware, an
// occurrence immediately preceded by `<dir>/` with dir other than `bin` is
// skipped (so `fixtures/workers-view/board.mjs` does not match `board.mjs`,
// while `bin/board.mjs`, `../bin/board.mjs` and bare `board.mjs` do).
export function tokenMatches(text, name, { binDirAware = false } = {}) {
  const src = String(text);
  let idx = src.indexOf(name);
  while (idx >= 0) {
    const before = idx === 0 ? "" : src[idx - 1];
    const after = idx + name.length >= src.length ? "" : src[idx + name.length];
    if (!BEFORE_RE.test(before) && !AFTER_RE.test(after)) {
      if (!binDirAware) return true;
      const m = src.slice(0, idx).match(DIRSEG_RE);
      if (!m || m[1] === "bin") return true;
    }
    idx = src.indexOf(name, idx + 1);
  }
  return false;
}

function usageError(msg) {
  console.error(`affected-tests: ${msg}`);
  console.error(
    "usage: affected-tests.mjs [--base <ref>] [--head <ref>] [--dir <repo>] [--run] [--timeout <s>] [--json]",
  );
  process.exit(2);
}

function gitFailure(detail) {
  console.error(`affected-tests: git failure: ${detail}`);
  process.exit(3);
}

// One git call: spawnSync with a 30 s timeout, cwd --dir. Transport and
// timeout failures exit 3 here; a non-zero status is returned for the caller.
function git(dir, args) {
  let r;
  try {
    r = spawnSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
    });
  } catch (e) {
    gitFailure(e && e.message ? e.message : String(e));
  }
  if (r.error) gitFailure(r.error.message || r.error.code || `git ${args.join(" ")} failed`);
  return r;
}

function mustGit(dir, args) {
  const r = git(dir, args);
  if (r.status !== 0) gitFailure((r.stderr || "").trim() || `git ${args.join(" ")} exited ${r.status}`);
  return String(r.stdout || "");
}

// Every orchestrator/tests/**/*.test.mjs, repo-relative, sorted.
// When `head` is a commit (the `--head` mode) the list comes from that tree
// (`git ls-tree -r --name-only <head> orchestrator/tests`) so a test file that
// exists on disk but not in the head tree is never counted; without --head the
// on-disk walk is unchanged.
function listTestFiles(repoDir, head) {
  if (head) {
    const out = mustGit(repoDir, ["ls-tree", "-r", "--name-only", head, "--", "orchestrator/tests"]);
    return out.split("\n").map((p) => p.trim()).filter(Boolean).filter((p) => p.endsWith(".test.mjs")).sort();
  }
  const out = [];
  const walk = (d) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith(".test.mjs")) out.push(p);
    }
  };
  walk(path.join(repoDir, "orchestrator", "tests"));
  return out.map((p) => path.relative(repoDir, p).replace(/\\/g, "/")).sort();
}

const BIN_PREFIX = "orchestrator/bin/";
const TESTS_PREFIX = "orchestrator/tests/";
const ORCH_PREFIX = "orchestrator/";

function staticImportPatterns(s) {
  return [`from "./${s}"`, `from './${s}'`, `import("./${s}")`, `import('./${s}')`];
}

function quotedDirForms(parent) {
  return [`"${parent}"`, `'${parent}'`, `"${parent}/`, `'${parent}/`, `\`${parent}\``, `\`${parent}/`];
}

// Map changed repo-relative paths to test files. Reads the worktree on disk.
// `head`, when given (the `--head` mode), is a commit whose tree supplies the
// test-file list via listTestFiles.
export function computeSelection(repoDir, changed, head) {
  const testFiles = listTestFiles(repoDir, head);
  const cache = new Map();
  const read = (rel) => {
    if (!cache.has(rel)) {
      try {
        cache.set(rel, fs.readFileSync(path.join(repoDir, rel), "utf8"));
      } catch {
        cache.set(rel, null);
      }
    }
    return cache.get(rel);
  };
  const testTexts = new Map();
  for (const t of testFiles) {
    const txt = read(t);
    if (txt !== null) testTexts.set(t, txt);
  }
  let binNames = [];
  try {
    binNames = fs.readdirSync(path.join(repoDir, BIN_PREFIX)).filter((f) => f.endsWith(".mjs")).sort();
  } catch {
    binNames = [];
  }
  const binTexts = new Map(binNames.map((n) => [n, read(`${BIN_PREFIX}${n}`) ?? ""]));

  const selected = new Set();
  const reasons = [];
  let full = false;
  const markFull = (r) => {
    full = true;
    reasons.push(r);
  };

  for (const p of changed) {
    if (
      p === "orchestrator/package.json" ||
      p === "orchestrator/package-lock.json" ||
      p === "orchestrator/bin/no-window.mjs"
    ) {
      markFull(`${p} affects every test`);
    } else if (
      p.startsWith(BIN_PREFIX) &&
      p.endsWith(".mjs") &&
      !p.slice(BIN_PREFIX.length).includes("/")
    ) {
      const x = p.slice(BIN_PREFIX.length);
      // Closure S: x plus, to a fixpoint, every bin module importing a member of S.
      const S = new Set([x]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const [b, btext] of binTexts) {
          if (S.has(b)) continue;
          for (const s of S) {
            if (staticImportPatterns(s).some((pat) => btext.includes(pat))) {
              S.add(b);
              grew = true;
              break;
            }
          }
        }
      }
      let n = 0;
      for (const [t, txt] of testTexts) {
        for (const s of S) {
          if (tokenMatches(txt, s, { binDirAware: true })) {
            selected.add(t);
            n++;
            break;
          }
        }
      }
      if (n === 0) reasons.push(`no test references bin/${x}`);
    } else if (p.startsWith(TESTS_PREFIX) && p.endsWith(".test.mjs")) {
      if (testTexts.has(p)) selected.add(p);
      // Deleted (not on disk): nothing.
    } else if (p.startsWith(TESTS_PREFIX)) {
      const rel = p.slice(TESTS_PREFIX.length);
      const slash = rel.lastIndexOf("/");
      const top = slash >= 0 ? rel.slice(0, slash) : null;
      const isMjs = p.endsWith(".mjs");
      let n = 0;
      for (const [t, txt] of testTexts) {
        if (
          txt.includes(rel) ||
          (isMjs && txt.includes(`./${rel}`)) ||
          (top !== null && top !== "" && txt.includes(top))
        ) {
          selected.add(t);
          n++;
        }
      }
      if (n === 0) markFull(`unmapped test helper ${p}`);
    } else if (p.startsWith("orchestrator/ops/")) {
      const rel = p.slice(ORCH_PREFIX.length);
      const base = p.slice(p.lastIndexOf("/") + 1);
      let n = 0;
      for (const [t, txt] of testTexts) {
        if (txt.includes(rel) || tokenMatches(txt, base)) {
          selected.add(t);
          n++;
        }
      }
      if (n === 0) markFull(`unmapped ops file ${p}`);
    } else if (p.startsWith(ORCH_PREFIX)) {
      const rel = p.slice(ORCH_PREFIX.length);
      const slash = rel.lastIndexOf("/");
      const parent = slash >= 0 ? rel.slice(0, slash) : null;
      const forms = parent !== null && parent !== "" ? quotedDirForms(parent) : [];
      let n = 0;
      for (const [t, txt] of testTexts) {
        if (txt.includes(rel) || forms.some((f) => txt.includes(f))) {
          selected.add(t);
          n++;
        }
      }
      if (n === 0) reasons.push(`no test references ${p}`);
    } else {
      // Outside orchestrator/.
      const rootLevel = !p.includes("/");
      let n = 0;
      for (const [t, txt] of testTexts) {
        if (txt.includes(p) || (rootLevel && tokenMatches(txt, p))) {
          selected.add(t);
          n++;
        }
      }
      // Zero: nothing, no reason line.
    }
  }

  const total = testFiles.length;
  let mode;
  if (full) {
    mode = "full";
  } else if (selected.size === 0) {
    mode = "none";
  } else if (total > 0 && selected.size / total >= FULL_THRESHOLD) {
    mode = "full";
    reasons.push(`${selected.size} of ${total} test files (>= 60%)`);
  } else {
    mode = "selected";
  }
  const files =
    mode === "full"
      ? ["tests/**/*.test.mjs"]
      : mode === "none"
        ? []
        : [...selected].map((t) => t.slice(ORCH_PREFIX.length)).sort();
  return { mode, reasons, files, total };
}

// Unquote one `git status --porcelain` path (quoted when unusual bytes appear).
function unquoteStatusPath(s) {
  const t = s.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    try {
      return JSON.parse(t);
    } catch {
      return t.slice(1, -1);
    }
  }
  return t;
}

// Resolve base/head and list changed repo-relative paths (sorted, deduped).
// Returns { base, head, changed } or { fallback, base, head, changed: [] }
// when the base ref does not exist.
function computeChanged(repoDir, baseOpt, headOpt) {
  const baseGiven = baseOpt || "origin/main";
  const baseCheck = git(repoDir, ["rev-parse", "--verify", `${baseGiven}^{commit}`]);
  let headSha = null;
  if (headOpt) {
    headSha = mustGit(repoDir, ["rev-parse", "--verify", `${headOpt}^{commit}`]).trim();
  } else {
    headSha = mustGit(repoDir, ["rev-parse", "--verify", "HEAD^{commit}"]).trim();
  }
  const head = headOpt ? headSha : "WORKTREE";
  if (baseCheck.status !== 0) {
    return { fallback: true, reason: `base ref ${baseGiven} not found`, base: baseGiven, head, changed: [] };
  }
  const baseSha = String(baseCheck.stdout).trim();
  const mb = mustGit(repoDir, ["merge-base", baseSha, headSha]).trim();
  const diff = mustGit(repoDir, [
    "-c",
    "core.quotepath=off",
    "diff",
    "--name-only",
    "--no-renames",
    mb,
    headSha,
    "--",
  ]);
  const paths = diff.split("\n").map((l) => l.trim()).filter(Boolean);
  if (!headOpt) {
    const st = mustGit(repoDir, ["-c", "core.quotepath=off", "status", "--porcelain=v1", "-uall", "--"]);
    for (const line of st.split("\n")) {
      if (!line.trim()) continue;
      const rest = line.slice(3);
      if (rest.includes(" -> ")) {
        for (const part of rest.split(" -> ")) {
          const u = unquoteStatusPath(part);
          if (u) paths.push(u);
        }
      } else {
        const u = unquoteStatusPath(rest);
        if (u) paths.push(u);
      }
    }
  }
  return { base: baseSha, head, changed: [...new Set(paths)].sort() };
}

// Execute the selection. Mode none prints a line and exits 0 without the
// lock; otherwise run `timeout <s> node --import ./bin/no-window.mjs --test
// --test-isolation=none <files>` from orchestrator/, through the box-wide
// suite lock unless FROOD_SUITE_LOCK_HELD=1. Exits with the test run's code.
function runSelection({ repoDir, mode, files, timeoutS, verbose }) {
  const orchDir = path.join(repoDir, "orchestrator");
  if (mode === "none") {
    console.log("affected-tests: nothing to run");
    process.exit(0);
  }
  function finish(code) {
    if (verbose && code === 124) {
      console.error(`affected-tests: exit 124 (possible timeout after ${timeoutS}s or child exit 124)`);
    }
    process.exit(typeof code === "number" ? code : 1);
  }

  const nodeArgs = ["--import", "./bin/no-window.mjs", "--import", "./tests/support/run-tmp.mjs", "--import", "./tests/support/real-home-guard.mjs", "--test", "--test-isolation=none", ...files];
  if (process.env.FROOD_SUITE_LOCK_HELD === "1") {
    const r = spawnSync("timeout", [String(timeoutS), "node", ...nodeArgs], {
      cwd: orchDir,
      stdio: "inherit",
      timeout: (timeoutS + 30) * 1000,
    });
    finish(r.status);
  }
  const lockSh = path.join(orchDir, "ops", "workstation", "suite-lock.sh");
  if (!fs.existsSync(lockSh)) {
    console.error(`affected-tests: cannot run under the lock: missing ${lockSh}`);
    process.exit(3);
  }
  const filesQ = files.map((f) => `'${f.replace(/'/g, `'\\''`)}'`).join(" ");
  // Same lock + trap shape as the Makefile test recipe: acquire, run the
  // argv in the background under FROOD_SUITE_LOCK_HELD=1, wait, release.
  const script = [
    `source "${lockSh}"`,
    `suite_lock_acquire "affected-tests (${repoDir})" || exit 1`,
    "pid=",
    "cleanup_term() { if [ -n \"$pid\" ]; then kill -TERM $pid 2>/dev/null;",
    "  i=0; while kill -0 $pid 2>/dev/null && [ $i -lt 20 ]; do sleep 0.1; i=$((i+1)); done;",
    "  kill -KILL $pid 2>/dev/null; wait $pid 2>/dev/null; fi;",
    "  suite_lock_release; exit 143; };",
    "cleanup_int() { if [ -n \"$pid\" ]; then kill -TERM $pid 2>/dev/null;",
    "  i=0; while kill -0 $pid 2>/dev/null && [ $i -lt 20 ]; do sleep 0.1; i=$((i+1)); done;",
    "  kill -KILL $pid 2>/dev/null; wait $pid 2>/dev/null; fi;",
    "  suite_lock_release; exit 130; };",
    "trap cleanup_term TERM; trap cleanup_int INT;",
    `FROOD_SUITE_LOCK_HELD=1 timeout ${timeoutS} node --import ./bin/no-window.mjs --import ./tests/support/run-tmp.mjs --import ./tests/support/real-home-guard.mjs --test --test-isolation=none ${filesQ} & pid=$!;`,
    "wait $pid; rc=$?;",
    "trap - TERM INT;",
    "suite_lock_release; exit $rc",
  ].join("\n");
  const child = spawn("bash", ["-c", `cd "${orchDir}" || exit 1\n${script}`], { stdio: "inherit" });
  // Forward signals to that one bash pid (never by name).
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      try {
        child.kill(sig);
      } catch {
        // Already gone; its own exit path reports the code.
      }
    });
  }
  child.on("close", finish);
}

function parseArgs(argv) {
  const o = { base: null, head: null, dir: null, run: false, timeout: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--base") {
      if (i + 1 >= argv.length) usageError("--base requires a value");
      o.base = argv[++i];
    } else if (a === "--head") {
      if (i + 1 >= argv.length) usageError("--head requires a value");
      o.head = argv[++i];
    } else if (a === "--dir") {
      if (i + 1 >= argv.length) usageError("--dir requires a value");
      o.dir = argv[++i];
    } else if (a === "--run") {
      o.run = true;
    } else if (a === "--timeout") {
      if (i + 1 >= argv.length) usageError("--timeout requires a value");
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n <= 0) usageError("--timeout must be a positive integer of seconds");
      o.timeout = n;
    } else if (a === "--json") {
      o.json = true;
    } else if (a === "--help" || a === "-h") {
      console.log(
        "usage: affected-tests.mjs [--base <ref>] [--head <ref>] [--dir <repo>] [--run] [--timeout <s>] [--json]",
      );
      process.exit(0);
    } else {
      usageError(`unknown flag: ${a}`);
    }
  }
  return o;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  let repoDir = opts.dir;
  if (!repoDir) {
    // Default: the git toplevel of the cwd.
    const r = git(process.cwd(), ["rev-parse", "--show-toplevel"]);
    if (r.status !== 0) gitFailure((r.stderr || "").trim() || "cannot resolve the git toplevel of the cwd");
    repoDir = String(r.stdout).trim();
  } else if (!path.isAbsolute(repoDir)) {
    repoDir = path.resolve(repoDir);
  }

  const cc = computeChanged(repoDir, opts.base, opts.head);
  let mode;
  let reasons;
  let files;
  let total;
  let base;
  let head;
  let changed;
  if (cc.fallback) {
    base = cc.base;
    head = cc.head;
    changed = [];
    mode = "full";
    reasons = [cc.reason];
    total = listTestFiles(repoDir, opts.head ? head : undefined).length;
    files = ["tests/**/*.test.mjs"];
  } else {
    base = cc.base;
    head = cc.head;
    changed = cc.changed;
    const sel = computeSelection(repoDir, changed, opts.head ? head : undefined);
    mode = sel.mode;
    reasons = sel.reasons;
    files = sel.files;
    total = sel.total;
  }

  if (opts.run) {
    // Large serial selections can exhaust 600s before reaching the 60% full-suite threshold.
    const large = mode === "selected" && files.length * 2 >= total;
    const timeoutS = opts.timeout ?? (mode === "full" || large ? 1200 : 600);
    if (opts.json) {
      // Under --run stdout must carry only the test run's own output, so the
      // JSON goes to stderr; --json without --run still prints it to stdout.
      console.error(JSON.stringify({ base, head, changed, mode, reasons, files, total }));
    } else {
      for (const r of reasons) console.error(`affected-tests: ${r}`);
      if (mode !== "none") {
        console.error(`affected-tests: timeout ${timeoutS}s (${mode} mode)`);
        for (const f of files) console.error(`affected-tests: run ${f}`);
      }
    }
    // runSelection exits the process itself: directly for mode none and
    // FROOD_SUITE_LOCK_HELD=1, via the bash child's close handler otherwise.
    runSelection({ repoDir, mode, files, timeoutS, verbose: !opts.json });
  } else {
    if (opts.json) {
      console.log(JSON.stringify({ base, head, changed, mode, reasons, files, total }));
    } else {
      for (const f of files) console.log(f);
      for (const r of reasons) console.error(`affected-tests: ${r}`);
    }
    process.exit(0);
  }
}
