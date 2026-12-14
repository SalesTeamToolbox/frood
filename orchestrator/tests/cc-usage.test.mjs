// cc-usage: normalizers, store (newest at wins, 8-week prune) and CLI exit codes. Hermetic via ORCH_HOME.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { appSpoolPath, importAppSnapshot, normalizeApp, appStatusProblem } from "../bin/cc-usage.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin", "cc-usage.mjs");
const FX = (n) => path.join(HERE, "fixtures", "cc-usage", n);

function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccu-"));
  const dir = path.join(home, ".config", "orchestrator");
  const run = (args, input) =>
    spawnSync(process.execPath, [BIN, ...args], { env: { ...process.env, ORCH_HOME: home }, input, encoding: "utf8", timeout: 20000 });
  return { home, dir, run };
}

test("app fixture normalizes to the record", () => {
  const s = sandbox();
  const r = s.run(["snapshot", "--from-app", "-"], fs.readFileSync(FX("app.json"), "utf8"));
  assert.equal(r.status, 0, r.stderr);
  const rec = JSON.parse(fs.readFileSync(path.join(s.dir, "cc-usage.json"), "utf8"));
  assert.equal(rec.source, "app");
  assert.deepEqual(rec.five_hour, { pct: 40, resets_at: "2026-01-07T05:00:00.000Z" });
  assert.deepEqual(rec.weekly, { pct: 42, resets_at: "2026-01-08T12:00:00.000Z" });
  assert.deepEqual(rec.fable, { pct: 13, resets_at: "2026-01-08T12:00:00.000Z" });
  assert.match(s.run(["latest", "--json"]).stdout, /"weekly"/);
});

test("statusline fixture normalizes; missing fable and window -> null", () => {
  const s = sandbox();
  const r = s.run(["snapshot", "--from-statusline", FX("statusline.json")]);
  assert.equal(r.status, 0, r.stderr);
  const rec = JSON.parse(fs.readFileSync(path.join(s.dir, "cc-usage.json"), "utf8"));
  assert.equal(rec.source, "statusline");
  assert.equal(rec.at, new Date(1767765600000).toISOString());
  assert.equal(rec.weekly.pct, 30);
  assert.equal(rec.weekly.resets_at, new Date(1768300000 * 1000).toISOString());
  assert.equal(rec.five_hour.pct, 12.5);
  assert.equal(rec.fable, null);
});

test("app with only a weekly window: five_hour and fable null", () => {
  const s = sandbox();
  const r = s.run(["snapshot", "--from-app", "-"], JSON.stringify([{ label: "Weekly · all models", percentUsed: 5, resetsAt: "2026-01-08T12:00:00Z" }]));
  assert.equal(r.status, 0, r.stderr);
  const rec = JSON.parse(fs.readFileSync(path.join(s.dir, "cc-usage.json"), "utf8"));
  assert.equal(rec.five_hour, null);
  assert.equal(rec.fable, null);
  // cc-pacing M6 (plan gap 5): an absent value prints `n/a` with no `%`
  const line = s.run(["latest"]).stdout.trim();
  assert.match(line, / 5h n\/a weekly 5% /);
  assert.match(line, / fable n\/a$/);
  assert.doesNotMatch(line, /n\/a%/);
});

test("latest keeps the % on present 5h and fable values", () => {
  const s = sandbox();
  assert.equal(s.run(["snapshot", "--from-app", "-"], fs.readFileSync(FX("app.json"), "utf8")).status, 0);
  const line = s.run(["latest"]).stdout.trim();
  assert.match(line, / 5h 40% weekly 42% /);
  assert.match(line, / fable 13%$/);
});

test("non-JSON or no weekly window exits 2 and leaves files untouched", () => {
  const s = sandbox();
  assert.equal(s.run(["snapshot", "--from-app", "-"], "not json").status, 2);
  assert.equal(s.run(["snapshot", "--from-app", "-"], JSON.stringify([{ label: "5-hour limit", percentUsed: 1, resetsAt: "2026-01-07T05:00:00Z" }])).status, 2);
  assert.equal(s.run(["snapshot", "--from-statusline", path.join(s.home, "missing.json")]).status, 2);
  assert.equal(fs.existsSync(path.join(s.dir, "cc-usage.json")), false);
  assert.equal(fs.existsSync(path.join(s.dir, "cc-usage.jsonl")), false);
});

test("newer at wins across sources; an older snapshot does not replace latest", () => {
  const s = sandbox();
  // A statusline sidecar saved an hour ago; the app snapshot is stamped "now", so it wins.
  const side = JSON.parse(fs.readFileSync(FX("statusline.json"), "utf8"));
  side.saved_at = Date.now() - 3600e3;
  const sidePath = path.join(s.home, "side.json");
  fs.writeFileSync(sidePath, JSON.stringify(side));
  s.run(["snapshot", "--from-statusline", sidePath]);
  s.run(["snapshot", "--from-app", "-"], fs.readFileSync(FX("app.json"), "utf8"));
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.dir, "cc-usage.json"), "utf8")).source, "app");
  const r = s.run(["snapshot", "--from-statusline", sidePath]);
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), "older");
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.dir, "cc-usage.json"), "utf8")).source, "app");
  const lines = fs.readFileSync(path.join(s.dir, "cc-usage.jsonl"), "utf8").trim().split("\n");
  assert.equal(lines.length, 2);
});

test("history is pruned past 8 weeks", async () => {
  const s = sandbox();
  fs.mkdirSync(s.dir, { recursive: true });
  const old = { at: new Date(Date.now() - 9 * 7 * 86400e3).toISOString(), source: "app", five_hour: null, weekly: { pct: 1, resets_at: null }, fable: null };
  fs.writeFileSync(path.join(s.dir, "cc-usage.jsonl"), JSON.stringify(old) + "\n");
  const r = s.run(["snapshot", "--from-app", "-"], fs.readFileSync(FX("app.json"), "utf8"));
  assert.equal(r.status, 0, r.stderr);
  const lines = fs.readFileSync(path.join(s.dir, "cc-usage.jsonl"), "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).weekly.pct, 42);
});

test("plan.status other than ok exits 2 with a distinct message, files untouched", () => {
  for (const st of ["not_applicable", "unavailable"]) {
    const s = sandbox();
    const r = s.run(["snapshot", "--from-app", "-"], JSON.stringify({ plan: { status: st, windows: [] } }));
    assert.equal(r.status, 2);
    assert.match(r.stderr, new RegExp(`usage unavailable \\(plan\\.status=${st}\\)`));
    assert.equal(fs.existsSync(path.join(s.dir, "cc-usage.json")), false);
    assert.equal(fs.existsSync(path.join(s.dir, "cc-usage.jsonl")), false);
  }
});

test("non-object JSON exits 2 without crashing, files untouched", () => {
  for (const input of ["null", "42", '"x"']) {
    const s = sandbox();
    const r = s.run(["snapshot", "--from-app", "-"], input);
    assert.equal(r.status, 2, input);
    assert.doesNotMatch(r.stderr, /TypeError|at .*\.mjs:\d/);
    assert.equal(fs.existsSync(path.join(s.dir, "cc-usage.json")), false);
  }
});

test("a bare-array app payload still normalizes", () => {
  const s = sandbox();
  const r = s.run(["snapshot", "--from-app", "-"], JSON.stringify([{ label: "Weekly · all models", percentUsed: 5, resetsAt: "2026-01-08T12:00:00Z" }]));
  assert.equal(r.status, 0, r.stderr);
});

test("a duplicate snapshot does not rewrite the files; CC_SIDECAR overrides the sidecar path", () => {
  const s = sandbox();
  const side = path.join(s.home, "side.json");
  fs.writeFileSync(side, JSON.stringify({ saved_at: Date.now() - 1000, rate_limits: { seven_day: { used_percentage: 7, resets_at: 1893456000 } } }));
  const env = { ...process.env, ORCH_HOME: s.home, CC_SIDECAR: side };
  const run = () => spawnSync(process.execPath, [BIN, "snapshot", "--from-statusline"], { env, encoding: "utf8", timeout: 20000 });
  assert.equal(run().stdout.trim(), "stored");
  const before = fs.statSync(path.join(s.dir, "cc-usage.jsonl")).ino;
  assert.equal(run().stdout.trim(), "older");
  assert.equal(fs.statSync(path.join(s.dir, "cc-usage.jsonl")).ino, before);
});

// ---- app spool ----
const appPayload = {
  plan: { status: "ok", plan: "Max" },
  windows: [
    { label: "5-hour limit", percentUsed: 40, resetsAt: "2026-01-07T05:00:00.000Z" },
    { label: "Weekly · all models", percentUsed: 42, resetsAt: "2026-01-08T12:00:00.000Z" },
  ],
};

function spoolSandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccspool-"));
  const dir = path.join(home, ".config", "orchestrator");
  fs.mkdirSync(dir, { recursive: true });
  const prevHome = process.env.ORCH_HOME;
  const prevSpool = process.env.CC_APP_SPOOL;
  process.env.ORCH_HOME = home;
  delete process.env.CC_APP_SPOOL;
  return { home, dir, prevHome, prevSpool, cleanup: () => {
    fs.rmSync(home, { recursive: true, force: true });
    if (prevHome === undefined) delete process.env.ORCH_HOME; else process.env.ORCH_HOME = prevHome;
    if (prevSpool === undefined) delete process.env.CC_APP_SPOOL; else process.env.CC_APP_SPOOL = prevSpool;
  }};
}

test("appSpoolPath: default under ORCH_HOME, CC_APP_SPOOL overrides", () => {
  const s = spoolSandbox();
  try {
    assert.equal(appSpoolPath(), path.join(s.dir, "cc-app-usage.json"));
    process.env.CC_APP_SPOOL = path.join(s.home, "custom", "cc-app-usage.json");
    assert.equal(appSpoolPath(), path.join(s.home, "custom", "cc-app-usage.json"));
  } finally { s.cleanup(); }
});

test("importAppSnapshot: normalizes app JSON, uses file mtime as `at`, store newest-wins", () => {
  const s = spoolSandbox();
  try {
    const spool = path.join(s.dir, "cc-app-usage.json");
    const mtimeMs = 1767765600000; // 2026-01-07T06:00:00Z
    fs.writeFileSync(spool, JSON.stringify(appPayload));
    fs.utimesSync(spool, mtimeMs / 1000, mtimeMs / 1000);
    const res = importAppSnapshot();
    assert.equal(res, "stored");
    const rec = JSON.parse(fs.readFileSync(path.join(s.dir, "cc-usage.json"), "utf8"));
    assert.equal(rec.source, "app");
    assert.equal(rec.at, new Date(mtimeMs).toISOString(), "at is the file mtime, not now");
    assert.deepEqual(rec.weekly, { pct: 42, resets_at: "2026-01-08T12:00:00.000Z" });
    // Same file/mtime => older/no duplicate (ino unchanged).
    const before = fs.statSync(path.join(s.dir, "cc-usage.jsonl")).ino;
    assert.equal(importAppSnapshot(), "older");
    assert.equal(fs.statSync(path.join(s.dir, "cc-usage.jsonl")).ino, before);
  } finally { s.cleanup(); }
});

test("importAppSnapshot: plan.status other than ok => null, files untouched", () => {
  const s = spoolSandbox();
  try {
    const spool = path.join(s.dir, "cc-app-usage.json");
    fs.writeFileSync(spool, JSON.stringify({ plan: { status: "not_applicable" }, windows: [] }));
    assert.equal(importAppSnapshot(spool), null);
    assert.equal(fs.existsSync(path.join(s.dir, "cc-usage.json")), false);
    assert.equal(fs.existsSync(path.join(s.dir, "cc-usage.jsonl")), false);
  } finally { s.cleanup(); }
});

test("importAppSnapshot: missing/bad JSON and no-weekly payload => null, no crash", () => {
  const s = spoolSandbox();
  try {
    const missing = path.join(s.dir, "missing.json");
    assert.equal(importAppSnapshot(missing), null);
    const bad = path.join(s.dir, "bad.json");
    fs.writeFileSync(bad, "not json");
    assert.equal(importAppSnapshot(bad), null);
    const noWeekly = path.join(s.dir, "no-weekly.json");
    fs.writeFileSync(noWeekly, JSON.stringify({ plan: { status: "ok" }, windows: [{ label: "5-hour limit", percentUsed: 1, resetsAt: "2026-01-07T05:00:00Z" }] }));
    assert.equal(importAppSnapshot(noWeekly), null);
    assert.equal(fs.existsSync(path.join(s.dir, "cc-usage.json")), false);
  } finally { s.cleanup(); }
});

test("importAppSnapshot: stale spool is not refreshed by wall clock; newer mtime wins", () => {
  const s = spoolSandbox();
  try {
    const spool = path.join(s.dir, "cc-app-usage.json");
    const oldMtime = 1767765600000; // 2026-01-07T06:00:00Z
    fs.writeFileSync(spool, JSON.stringify(appPayload));
    fs.utimesSync(spool, oldMtime / 1000, oldMtime / 1000);
    assert.equal(importAppSnapshot(), "stored");
    const first = JSON.parse(fs.readFileSync(path.join(s.dir, "cc-usage.json"), "utf8"));
    assert.equal(first.at, new Date(oldMtime).toISOString());
    // Re-importing the same file (same mtime) later is a no-op even though wall clock advanced.
    const before = fs.statSync(path.join(s.dir, "cc-usage.jsonl")).ino;
    assert.equal(importAppSnapshot(), "older");
    assert.equal(fs.statSync(path.join(s.dir, "cc-usage.jsonl")).ino, before);
    // A newer mtime on the same path wins.
    const newMtime = oldMtime + 2 * 60 * 60 * 1000; // +2 h
    fs.writeFileSync(spool, JSON.stringify({ ...appPayload, windows: [{ label: "Weekly · all models", percentUsed: 99, resetsAt: "2026-01-08T12:00:00.000Z" }] }));
    fs.utimesSync(spool, newMtime / 1000, newMtime / 1000);
    assert.equal(importAppSnapshot(), "stored");
    const second = JSON.parse(fs.readFileSync(path.join(s.dir, "cc-usage.json"), "utf8"));
    assert.equal(second.at, new Date(newMtime).toISOString());
    assert.equal(second.weekly.pct, 99);
  } finally { s.cleanup(); }
});

test("normalizeApp / appStatusProblem direct: unsupported status and missing weekly", () => {
  assert.equal(appStatusProblem({ plan: { status: "unavailable" } }), "unavailable");
  assert.equal(appStatusProblem({ plan: { status: "ok" } }), null);
  assert.equal(appStatusProblem({}), null);
  assert.equal(appStatusProblem(null), null);
  assert.equal(normalizeApp({ plan: { status: "ok" }, windows: [] }), null);
  assert.equal(normalizeApp("not an object"), null);
  const rec = normalizeApp(appPayload, 1767765600000);
  assert.equal(rec.at, new Date(1767765600000).toISOString());
  assert.equal(rec.source, "app");
  assert.deepEqual(rec.weekly, { pct: 42, resets_at: "2026-01-08T12:00:00.000Z" });
});
