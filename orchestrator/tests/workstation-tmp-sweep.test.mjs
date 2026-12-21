import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { DENY, PATTERNS, sweep } from "../ops/workstation/tmp-sweep.mjs";

function* tempPrefixes(source) {
  // Match named imports and aliases such as osp.tmpdir().
  const direct = /\bmkdtemp(?:Sync)?\s*\(\s*(?:path\.)?join\s*\(\s*(?:\w+\.)?tmpdir\s*\(\s*\)\s*,\s*/g;
  const calls = [...source.matchAll(direct)];
  // Some tests forward a parameter through a local helper (e.g. pacegate).
  if (calls.some(m => /^(?:prefix|p)\b/.test(source.slice(m.index + m[0].length)))) {
    calls.push(...source.matchAll(/\b(?:tmpDir|tmp|mkdtemp)\s*\(\s*|\b(?:prefix|p)\s*=\s*/g));
  }
  for (const call of calls) {
    const arg = source.slice(call.index + call[0].length);
    const literal = arg.match(/^(?:"([^"]+)"|'([^']+)'|`([^`$]+)(?:`|\$\{))/);
    if (literal) yield literal[1] ?? literal[2] ?? literal[3];
  }
}

function uncoveredPrefixes(orch) {
  const missing = new Set();
  for (const sub of ["bin", "tests"]) {
    const dir = path.join(orch, sub);
    for (const file of fs.readdirSync(dir, { recursive: sub === "tests" })) {
      if (!file.endsWith(".mjs")) continue;
      const source = fs.readFileSync(path.join(dir, file), "utf8");
      for (const prefix of tempPrefixes(source)) {
        const name = prefix + "XXXXXX";
        if (DENY.some((re) => re.test(name)) || !PATTERNS.some((re) => re.test(name))) {
          missing.add(sub + "/" + file + ": " + name);
        }
      }
    }
  }
  return [...missing];
}

test("all orchestrator mkdtemp prefixes are sweepable", () => {
  assert.deepEqual(uncoveredPrefixes(fileURLToPath(new URL("../", import.meta.url))), []);
});

test("prefix guard catches new literal and template prefixes in scratch sources", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tmp-sweep-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "bin"));
  fs.mkdirSync(path.join(dir, "tests", "nested"), { recursive: true });
  const call = "(path.join(os.tmpdir(), ";
  fs.writeFileSync(path.join(dir, "bin", "a.mjs"), "fs.mkdtempSync" + call + "'unknown-'));");
  fs.writeFileSync(path.join(dir, "tests", "nested", "b.mjs"),
    "await mkdtemp" + call + "`new-family-${label}-`));");
  assert.deepEqual(uncoveredPrefixes(dir), [
    "bin/a.mjs: unknown-XXXXXX", "tests/nested/b.mjs: new-family-XXXXXX",
  ]);
});

const SWEEP = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "ops",
  "workstation",
  "tmp-sweep.mjs",
);

const OLD_MS = 7 * 3600_000; // 7 h ago: older than the 6 h default max age

const REMOVED_DIRS = [
  "tb-origin-AbC123",
  "orch-ho-abc123",
  "tmpab12cd34",
  "orch-scratch-123-1795712345678",
  "frood-train-Ab12Cd",
  "wv-git-ZxkENX-q1w2e3",
];
const REMOVED_COUNT = REMOVED_DIRS.length + 1; // also the stale regular file
const NON_MATCHING = [
  "stt-project-backup",
  "tb-manual-export",
  "kaggle-dataset-backup",
  "aff-personal-photos",
  "aff-12345",
  "pacegate-rotate-1234567",
  "tb-origin-keep",
  "train-batch-",
  "claude-1000",
  "systemd-private-abc-x",
  ".X11-unix",
  "tck-diag",
  "orch-test-run-keepme-x",
  "notes.txt",
];

function touchOld(p, link = false) {
  const t = new Date(Date.now() - OLD_MS);
  if (link) fs.lutimesSync(p, t, t);
  else fs.utimesSync(p, t, t);
}

// Build a scratch root with the full fixture mix. Nothing under the real
// /tmp is ever created or deleted: root, state and fake proc all live under
// one scratch dir, removed in the test's finally.
function makeRoot() {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "tmp-sweep-test-"));
  const root = path.join(scratch, "root");
  const state = path.join(scratch, "state");
  fs.mkdirSync(root);
  fs.mkdirSync(state);
  for (const d of REMOVED_DIRS) fs.mkdirSync(path.join(root, d));
  fs.writeFileSync(path.join(root, "tmpzz99yy88"), "stale");
  // matching young dir: stays fresh
  fs.mkdirSync(path.join(root, "orch-ho-young1"));
  // matching old dir with one fresh child
  const freshChild = path.join(root, "orch-ho-fresh1");
  fs.mkdirSync(freshChild);
  fs.writeFileSync(path.join(freshChild, "child.txt"), "fresh");
  // matching old dir with a fresh grandchild
  const gTop = path.join(root, "orch-ho-grand1");
  const gKid = path.join(gTop, "kid");
  fs.mkdirSync(gKid, { recursive: true });
  fs.writeFileSync(path.join(gKid, "grand.txt"), "fresh");
  // non-matching old entries (dirs + one file)
  for (const n of NON_MATCHING) {
    const p = path.join(root, n);
    if (n.endsWith(".txt")) fs.writeFileSync(p, "keep");
    else fs.mkdirSync(p);
  }
  // old matching-name symlink at an outside dir: the link is kept and the
  // outside dir and its content survive
  const outside = path.join(scratch, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "keep.txt"), "keep");
  const link = path.join(root, "orch-ho-link01");
  fs.symlinkSync(outside, link);
  // old matching dir held in use by a fake proc dir
  const held = path.join(root, "orch-ho-held01");
  fs.mkdirSync(held);
  const proc = path.join(scratch, "proc");
  const pidDir = path.join(proc, "424242");
  fs.mkdirSync(pidDir, { recursive: true });
  fs.symlinkSync(held, path.join(pidDir, "cwd"));
  // age everything old except the young dir and the fresh child/grandchild
  for (const d of REMOVED_DIRS) touchOld(path.join(root, d));
  touchOld(path.join(root, "tmpzz99yy88"));
  for (const n of NON_MATCHING) touchOld(path.join(root, n));
  touchOld(link, true);
  touchOld(held);
  touchOld(freshChild);
  touchOld(gTop);
  touchOld(gKid);
  return { scratch, root, state, proc, outside, link, held };
}

function runSweep(root, state, extraArgs = []) {
  return spawnSync(process.execPath, [SWEEP, "--root", root, ...extraArgs], {
    env: { ...process.env, FROOD_WS_STATE: state },
    encoding: "utf8",
    timeout: 30000,
  });
}

function readLogLines(state) {
  return fs.readFileSync(path.join(state, "tmp-sweep.log"), "utf8").trim().split("\n");
}

test("pytest sweep protects current, recent, held and unrelated entries", async (t) => {
  const { scratch, root, state, outside } = makeRoot();
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const parent = path.join(root, "pytest-of-user");
  fs.mkdirSync(parent);
  const run = n => path.join(parent, "pytest-" + n);
  const old = new Date(Date.now() - 25 * 3600_000);
  for (const n of [1, 2, 3, 4, 5, "misc"]) fs.mkdirSync(run(n));
  fs.symlinkSync("pytest-2", run("current"));
  fs.symlinkSync(outside, run(6));
  fs.writeFileSync(run(7), "");
  const nested = path.join(run(5), "worker");
  fs.mkdirSync(nested);
  fs.writeFileSync(path.join(nested, "active"), "");
  const file = path.join(run(4), "held");
  fs.writeFileSync(file, "");
  for (const p of [file, nested, run(1), run(2), run(4), run(5), run(7), run("misc")]) {
    fs.utimesSync(p, old, old);
  }
  touchOld(run(3)); // older than the normal sweep threshold, younger than 24 h
  const fd = fs.openSync(file, "r");
  let child;
  try {
    child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], {
      stdio: ["ignore", "ignore", "ignore", fd], timeout: 25000,
    });
  } finally {
    fs.closeSync(fd);
  }
  const exited = once(child, "close");
  t.after(async () => {
    child.kill();
    await exited;
  });
  await once(child, "spawn");
  const before = fs.readdirSync(parent);
  const dry = runSweep(root, state, ["--dry-run", "--proc", "/proc"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(fs.readdirSync(parent), before);
  const [summary, names] = readLogLines(state).map(line => JSON.parse(line));
  assert.equal(summary.pytest_removed, 0);
  assert.deepEqual(names.wouldRemove.filter(n => n.startsWith("pytest-of-")), ["pytest-of-user/pytest-1"]);
  const result = runSweep(root, state, ["--proc", "/proc"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(readLogLines(state).at(-1)).pytest_removed, 1);
  assert.deepEqual(fs.readdirSync(parent), before.filter(n => n !== "pytest-1"));
});

test("pytest sweep rejects other owners and symlink parents", (t) => {
  const { scratch, root, proc, outside } = makeRoot();
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const foreign = path.join(root, "pytest-of-other");
  const own = path.join(root, "pytest-of-user");
  const foreignRun = path.join(own, "pytest-1");
  fs.symlinkSync(outside, path.join(root, "pytest-of-link"));
  for (const dir of [foreign, own, outside]) {
    fs.mkdirSync(path.join(dir, "pytest-1"), { recursive: true });
  }
  const lstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (p, ...args) => {
    const st = lstat(p, ...args);
    if (p === foreign || p === foreignRun) st.uid++;
    return st;
  });
  const result = sweep({ root, procRoot: proc, now: Date.now() + 26 * 3600_000 });
  assert.equal(result.pytest_removed, 0);
  assert.equal(result.errors, 0);
  for (const dir of [foreign, own, outside]) assert.ok(fs.existsSync(path.join(dir, "pytest-1")));
});

test("sweep removes exactly the stale matching entries", () => {
  const { scratch, root, state, proc, outside, link, held } = makeRoot();
  try {
    const r = runSweep(root, state, ["--proc", proc]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    for (const d of REMOVED_DIRS) assert.ok(!fs.existsSync(path.join(root, d)), `${d} removed`);
    assert.ok(!fs.existsSync(path.join(root, "tmpzz99yy88")), "stale file removed");
    // survivors: young, fresh-child, fresh-grandchild, non-matching, link, held
    for (const n of ["orch-ho-young1", "orch-ho-fresh1", "orch-ho-grand1", ...NON_MATCHING]) {
      assert.ok(fs.existsSync(path.join(root, n)), `${n} survives`);
    }
    assert.ok(fs.lstatSync(link).isSymbolicLink(), "symlink itself is kept");
    assert.ok(fs.existsSync(held), "held dir survives");
    assert.ok(fs.existsSync(path.join(outside, "keep.txt")), "outside content survives");
    const lines = readLogLines(state);
    assert.equal(lines.length, 1, "one JSON line per run: " + JSON.stringify(lines));
    const summary = JSON.parse(lines[0]);
    assert.equal(summary.matched, REMOVED_COUNT, JSON.stringify(summary));
    assert.equal(summary.removed, REMOVED_COUNT, JSON.stringify(summary));
    assert.equal(summary.kept_young, 3, JSON.stringify(summary));
    assert.equal(summary.kept_in_use, 1, JSON.stringify(summary));
    assert.equal(summary.errors, 0, JSON.stringify(summary));
    assert.ok(r.stdout.includes(` removed=${REMOVED_COUNT} `), r.stdout);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
test("--dry-run removes nothing and logs the would-remove names", () => {
  const { scratch, root, state, proc } = makeRoot();
  try {
    const r = runSweep(root, state, ["--dry-run", "--proc", proc]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    for (const d of REMOVED_DIRS) assert.ok(fs.existsSync(path.join(root, d)), `${d} kept`);
    assert.ok(fs.existsSync(path.join(root, "tmpzz99yy88")), "stale file kept");
    const lines = readLogLines(state);
    assert.ok(lines.length >= 2, "summary plus would-remove lines: " + JSON.stringify(lines));
    const summary = JSON.parse(lines[0]);
    assert.equal(summary.dryRun, true);
    assert.equal(summary.matched, REMOVED_COUNT, JSON.stringify(summary));
    assert.equal(summary.removed, 0, JSON.stringify(summary));
    const rest = lines.slice(1).join("\n");
    assert.ok(rest.includes("orch-ho-abc123"), "would-remove names logged: " + rest);
    assert.ok(rest.includes("tmpzz99yy88"), "would-remove file logged: " + rest);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test("tmp-sweep.off pauses the sweep: nothing removed, exit 0", () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "tmp-sweep-test-"));
  try {
    const root = path.join(scratch, "root");
    const state = path.join(scratch, "state");
    fs.mkdirSync(root);
    fs.mkdirSync(state);
    const stale = path.join(root, "orch-ho-abc123");
    fs.mkdirSync(stale);
    touchOld(stale);
    fs.writeFileSync(path.join(state, "tmp-sweep.off"), "");
    const r = runSweep(root, state);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.ok(fs.existsSync(stale), "stale dir kept while paused");
    const log = fs.readFileSync(path.join(state, "tmp-sweep.log"), "utf8");
    assert.ok(log.includes("paused (tmp-sweep.off)"), "paused logged: " + log);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test("--root / is refused with exit 2", () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "tmp-sweep-test-"));
  try {
    const r = runSweep("/", state);
    assert.equal(r.status, 2, r.stderr + r.stdout);
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});
