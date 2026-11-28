import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SWEEP = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "ops",
  "workstation",
  "tmp-sweep.mjs",
);

const OLD_MS = 7 * 3600_000; // 7 h ago: older than the 6 h default max age

const REMOVED_DIRS = [
  "orch-ho-abc123",
  "tmpab12cd34",
  "orch-scratch-123-1795712345678",
  "frood-train-Ab12Cd",
  "wv-git-ZxkENX-q1w2e3",
];
const NON_MATCHING = [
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
    assert.equal(summary.matched, 6, JSON.stringify(summary));
    assert.equal(summary.removed, 6, JSON.stringify(summary));
    assert.equal(summary.kept_young, 3, JSON.stringify(summary));
    assert.equal(summary.kept_in_use, 1, JSON.stringify(summary));
    assert.equal(summary.errors, 0, JSON.stringify(summary));
    assert.match(r.stdout, /removed=6/);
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
    assert.equal(summary.matched, 6, JSON.stringify(summary));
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
