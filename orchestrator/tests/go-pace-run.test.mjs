// go-pacing G4b: go-pace-run.mjs — goPaceNow, the go-pace-state.json file, and the status/backtest CLI.
// Hermetic: temp ORCH_HOME and OPENCODE_DB, temp state file; no paid run, no network.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { goPaceNow, GO_PACE_STATE_FILE, writeGoPace, readGoPaceFile, backtest } from "../bin/go-pace-run.mjs";
import { goPaceState, goConfig, statusLine } from "../bin/go-pace.mjs";
import { readGoPace, goPaceRecord } from "../bin/pace-read.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin");
const GO_PACE_RUN = path.join(BIN, "go-pace-run.mjs");

const HOUR = 3600 * 1000;
const iso = (t) => new Date(t).toISOString();

const CLEAN = [];
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
});
const home = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "gpr-home-"));
  CLEAN.push(d);
  fs.mkdirSync(path.join(d, ".config", "orchestrator"), { recursive: true });
  return d;
};
// Run fn with ORCH_HOME = h and OPENCODE_GO_KEY removed, restoring env afterwards.
function inHome(h, fn) {
  const prevHome = process.env.ORCH_HOME;
  const prevKey = process.env.OPENCODE_GO_KEY;
  process.env.ORCH_HOME = h;
  delete process.env.OPENCODE_GO_KEY;
  try {
    return fn();
  } finally {
    if (prevHome === undefined) delete process.env.ORCH_HOME;
    else process.env.ORCH_HOME = prevHome;
    if (prevKey === undefined) delete process.env.OPENCODE_GO_KEY;
    else process.env.OPENCODE_GO_KEY = prevKey;
  }
}
function env(h, extra = {}) {
  const e = { ...process.env, ORCH_HOME: h, ORCH_NO_NOTIFY: "1", ...extra };
  delete e.OPENCODE_GO_KEY;
  if (!("ORCH_NO_GO_PACE" in extra)) delete e.ORCH_NO_GO_PACE;
  return e;
}

// ---- bar 1: goPaceNow matches goPaceState directly (cfg monthly_usd 100); $1 row = 1% Go / 0.5% go-plus ----
test("goPaceNow matches goPaceState directly with monthly_usd 100; $1 deepseek-v4.1-flash = 1% Go / 0.5% go-plus", () => {
  const h = home();
  const now = Date.parse("2026-12-03T12:00:00.000Z");
  const snapshots = [{ at: new Date(now - 1000).toISOString(), weekly: { pct: 10, resets_at: new Date(now + 100000).toISOString() } }];
  const health = {};
  const ledgerPct = { rows: [{ t: now - HOUR, usd: 5 }], unrated: 0 };
  const base = { now, snapshots, health, prev: null };
  for (const plan of ["go", "go-plus"]) {
    const limits = { go: { plan } };
    const s1 = goPaceNow({ ...base, limits, ledger: ledgerPct });
    const cfg = { ...goConfig(limits), monthly_usd: 100 };
    const s2 = goPaceState({ cfg, ledger: ledgerPct, snapshots, health, now, prev: null, noPace: false });
    const { line, ...r1 } = s1;
    assert.deepEqual(r1, s2, plan);
    assert.equal(s1.line, statusLine(s2), `${plan} line`);
  }
  // dollar mapping: $1 deepseek-v4.1-flash = 100*1/100 = 1% (Go) => p_wk 2; = 100*1/200 = 0.5% (go-plus) => p_wk 1
  const dollarLedger = { rows: [{ t: now - HOUR, usd: 1, model: "deepseek-v4.1-flash" }], unrated: 0 };
  const base2 = { now, snapshots: [], health, prev: null };
  const sGo = goPaceNow({ ...base2, limits: { go: { plan: "go" } }, ledger: dollarLedger });
  const sPlus = goPaceNow({ ...base2, limits: { go: { plan: "go-plus" } }, ledger: dollarLedger });
  assert.equal(sGo.p_wk, 2, "go: $1 row = 1% => p_wk 2");
  assert.equal(sPlus.p_wk, 1, "go-plus: $1 row = 0.5% => p_wk 1");
});

// ---- bar 2: off / off / throwing dep => unknown, no throw ----
test("goPaceNow: ORCH_NO_GO_PACE=1 and go.pace.enabled=false => off; throwing dep => unknown with reason, no throw", () => {
  const h = home();
  const now = Date.parse("2026-12-03T12:00:00.000Z");
  const base = { now, limits: { go: { plan: "go" } }, ledger: { rows: [] }, snapshots: [], health: {}, prev: null };
  assert.equal(goPaceNow({ ...base, noPace: true }).state, "off", "noPace dep => off");
  inHome(h, () => {
    const saved = process.env.ORCH_NO_GO_PACE;
    process.env.ORCH_NO_GO_PACE = "1";
    try {
      assert.equal(goPaceNow({ ...base }).state, "off", "ORCH_NO_GO_PACE=1 => off");
    } finally {
      if (saved === undefined) delete process.env.ORCH_NO_GO_PACE;
      else process.env.ORCH_NO_GO_PACE = saved;
    }
  });
  assert.equal(
    goPaceNow({ ...base, limits: { go: { plan: "go", pace: { enabled: false } } } }).state,
    "off",
    "go.pace.enabled=false => off",
  );
  const badLimits = new Proxy({}, { get: () => { throw new Error("bad limits"); } });
  const boom = goPaceNow({ ...base, limits: badLimits });
  assert.equal(boom.state, "unknown", "throwing dep => unknown");
  assert.match(boom.reason, /go pace failed: bad limits/);
  assert.ok(boom.line.startsWith("go pace: UNKNOWN (go pace failed:"));
  assert.ok(boom.line.length <= 100, `line too long: ${boom.line.length}`);
  assert.equal(typeof boom.at, "string");
});

// bar 5-add: an explicit ledger: null stays null and never reads the DB
test("goPaceNow: ledger: null stays null and does not read the opencode DB", () => {
  const h = home();
  const now = Date.parse("2026-12-03T12:00:00.000Z");
  // a real db that HAS a Go row - if ledger: null were ignored and the DB read, p_wk would be > 0.
  const db = path.join(h, "opencode.db");
  const conn = new DatabaseSync(db);
  conn.exec("CREATE TABLE session_message (type TEXT, data TEXT, time_created INTEGER)");
  conn.prepare(
    "INSERT INTO session_message VALUES ('assistant', ?, ?)",
  ).run(
    JSON.stringify({ model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" }, time: { completed: now }, tokens: { input: 10000000 } }),
    now,
  );
  conn.close();
  fs.writeFileSync(
    path.join(h, ".config", "orchestrator", "usage-limits.json"),
    JSON.stringify({ go: { period_anchor: "2026-11-01T00:00:00.000Z" } }),
  );
  inHome(h, () => {
    const saved = process.env.OPENCODE_DB;
    process.env.OPENCODE_DB = db;
    try {
      const r = goPaceNow({
        now,
        limits: { go: { plan: "go" } },
        ledger: null, // explicit null must stay null: do not read the DB above
        snapshots: [],
        health: {},
        prev: null,
      });
      assert.equal(r.state, "unknown", "no ledger => unknown");
      assert.match(r.reason, /no ledger/);
      assert.equal(r.p_wk, 0, "p_wk 0: the DB row was not consulted (no spend counted)");
    } finally {
      if (saved === undefined) delete process.env.OPENCODE_DB;
      else process.env.OPENCODE_DB = saved;
    }
  });
  // prev: null must NOT read go-pace-state.json — runs inside inHome with a crafted prev file
  // near a hysteresis boundary so it fails if prev were read: limits carry a period anchor and a
  // ledger row on the boundary; the crafted file says over. proj ~91.7 sits in (90, 95): prev: null
  // => on (no hysteresis memory, proj < 95); reading the file => over (last state over, proj > 90
  // exit hysteresis). The two must disagree, proving prev is read when absent and not when null.
  const prevFile = path.join(h, ".config", "orchestrator", "go-pace-state.json");
  const prevRec = { state: "over", reason: "proj 96", line: "go pace (shadow): OVER mo 96%", at: iso(now), mode: "shadow" };
  fs.writeFileSync(prevFile, JSON.stringify(prevRec) + "\n");
  const rNull = goPaceNow({
    path: prevFile,
    now,
    limits: { go: { plan: "go", period_anchor: "2026-12-01T00:00:00.000Z" } },
    ledger: { rows: [{ t: now - HOUR, usd: 2.6 }] },
    snapshots: [],
    health: {},
    prev: null,
    noPace: false,
  });
  assert.equal(rNull.state, "on", "prev: null => on (prev not read, no hysteresis memory)");
  const rFile = inHome(h, () => goPaceNow({
    path: prevFile,
    now,
    limits: { go: { plan: "go", period_anchor: "2026-12-01T00:00:00.000Z" } },
    ledger: { rows: [{ t: now - HOUR, usd: 2.6 }] },
    snapshots: [],
    health: {},
    noPace: false,
  }));
  assert.equal(rFile.state, "over", "reading prev file => over (last state over, hysteresis)");
  assert.notEqual(rNull.state, rFile.state, "prev:null and prev-from-file must disagree, proving prev is read when absent");
});

// ---- bar 3: CLI status ----
test("CLI status: one line <= 100 chars, exit 0, for no db, a temp db with Go rows, and ORCH_NO_GO_PACE=1; --json parses and has line", () => {
  // no db: OPENCODE_DB -> missing temp path
  const h1 = home();
  const missingDb = path.join(h1, "no-such.db");
  const r1 = spawnSync(process.execPath, [GO_PACE_RUN, "status"], { env: env(h1, { OPENCODE_DB: missingDb }), encoding: "utf8", timeout: 20000 });
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(r1.stdout.split("\n").filter(Boolean).length, 1, "exactly one line");
  assert.ok(r1.stdout.trim().length <= 100, `line too long: ${r1.stdout.trim().length}`);
  const r1j = spawnSync(process.execPath, [GO_PACE_RUN, "status", "--json"], { env: env(h1, { OPENCODE_DB: missingDb }), encoding: "utf8", timeout: 20000 });
  assert.equal(r1j.status, 0, r1j.stderr);
  const j1 = JSON.parse(r1j.stdout);
  assert.ok(typeof j1.line === "string" && j1.line.length <= 100, "--json has line");
  assert.ok(typeof j1.state === "string" && typeof j1.at === "string");

  // a temp db with Go rows: numeric time.completed so goLedger keeps the row, plus a period anchor so
  // the pace resolves past "no period"; --json must show the row's pct (not the no-ledger path).
  const h2 = home();
  const db = path.join(h2, "opencode.db");
  fs.writeFileSync(
    path.join(h2, ".config", "orchestrator", "usage-limits.json"),
    JSON.stringify({ go: { period_anchor: "2026-11-01T00:00:00.000Z" } }),
  );
  const conn = new DatabaseSync(db);
  conn.exec("CREATE TABLE session_message (type TEXT, data TEXT, time_created INTEGER)");
  conn.prepare(
    "INSERT INTO session_message VALUES ('assistant', ?, ?)",
  ).run(
    JSON.stringify({ model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" }, time: { completed: Date.now() }, tokens: { input: 10000000 } }),
    Date.now(),
  );
  conn.close();
  const r2 = spawnSync(process.execPath, [GO_PACE_RUN, "status", "--json"], { env: env(h2, { OPENCODE_DB: db }), encoding: "utf8", timeout: 20000 });
  assert.equal(r2.status, 0, r2.stderr);
  const j2 = JSON.parse(r2.stdout);
  assert.ok(typeof j2.line === "string" && j2.line.length <= 100);
  assert.ok(typeof j2.state === "string" && typeof j2.at === "string");
  assert.notEqual(j2.state, "unknown", "the Go row must reach the ledger, not the no-ledger path");
  assert.ok(Number.isFinite(j2.p_wk) && j2.p_wk > 0, `deepseek-v4.1-flash row must count pct, got p_wk ${j2.p_wk}`);

  // ORCH_NO_GO_PACE=1 => off
  const r3 = spawnSync(process.execPath, [GO_PACE_RUN, "status"], { env: env(h1, { OPENCODE_DB: missingDb, ORCH_NO_GO_PACE: "1" }), encoding: "utf8", timeout: 20000 });
  assert.equal(r3.status, 0, r3.stderr);
  assert.equal(r3.stdout.trim(), "go pace: OFF (disabled)");
});

// ---- bar 4: backtest ----
test("backtest: n: 0 without snapshots; expected MAE with two synthetic snapshots", () => {
  const h = home();
  const now = Date.parse("2026-12-03T12:00:00.000Z");
  const r0 = inHome(h, () => backtest({ now, limits: { go: { plan: "go" } }, ledger: { rows: [] } }));
  assert.equal(r0.n, 0);
  assert.equal(r0.weekly.mae, 0);
  assert.equal(r0.rolling.mae, 0);

  // two snapshots at `now`, ledger row pct 20 one hour before now
  const jsonl = path.join(h, ".config", "orchestrator", "go-usage.jsonl");
  const snap1 = { at: iso(now), weekly: { pct: 40, resets_at: iso(now + 7 * 24 * HOUR) }, rolling: { pct: 100, resets_at: iso(now + 5 * HOUR) } };
  const snap2 = { at: iso(now), weekly: { pct: 30, resets_at: iso(now + 7 * 24 * HOUR) }, rolling: { pct: 80, resets_at: iso(now + 5 * HOUR) } };
  fs.writeFileSync(jsonl, JSON.stringify(snap1) + "\n" + JSON.stringify(snap2) + "\n");
  const ledger = { rows: [{ t: now - HOUR, usd: 20 }], unrated: 0 }; // pct row, already converted
  const res = inHome(h, () => backtest({ now, limits: { go: { plan: "go" } }, ledger }));
  assert.equal(res.n, 2);
  // weekly: |20 - 40*0.5|=0, |20 - 30*0.5|=5 => MAE 2.5
  assert.equal(res.weekly.mae, 2.5, `weekly MAE ${res.weekly.mae}`);
  // rolling: |20 - 100*0.2|=0, |20 - 80*0.2|=4 => MAE 2
  assert.equal(res.rolling.mae, 2, `rolling MAE ${res.rolling.mae}`);
});

// ---- bar 6: readGoPace ----
test("readGoPace: missing/junk => unknown/no state; 31-min-old => unknown/stale; fresh => record; ORCH_NO_GO_PACE=1 => off without touching the file", () => {
  const h = home();
  const stateFile = path.join(h, ".config", "orchestrator", "go-pace-state.json");
  assert.deepEqual(readGoPace({ path: stateFile }), { state: "unknown", reason: "go pace: no state" }, "missing");
  fs.writeFileSync(stateFile, "{not json");
  assert.deepEqual(readGoPace({ path: stateFile }), { state: "unknown", reason: "go pace: no state" }, "junk");
  const rec = { state: "on", reason: "projected", line: "go pace: ON projected", at: iso(Date.now()), mode: "shadow" };
  writeGoPace(rec, { path: stateFile });
  assert.deepEqual(readGoPace({ path: stateFile }), rec, "fresh");
  const old = { ...rec, at: iso(Date.now() - 31 * 60 * 1000) };
  writeGoPace(old, { path: stateFile });
  assert.deepEqual(readGoPace({ path: stateFile }), { state: "unknown", reason: "go pace: stale" }, "31-min-old");
  // ORCH_NO_GO_PACE=1 => off without reading a path that would throw
  const badPath = path.join(h, "no-such-dir", "deep", "go-pace-state.json");
  inHome(h, () => {
    const saved = process.env.ORCH_NO_GO_PACE;
    process.env.ORCH_NO_GO_PACE = "1";
    try {
      assert.deepEqual(readGoPace({ path: badPath }), { state: "off" });
    } finally {
      if (saved === undefined) delete process.env.ORCH_NO_GO_PACE;
      else process.env.ORCH_NO_GO_PACE = saved;
    }
  });
  assert.equal(fs.existsSync(stateFile), true, "state file still present, untouched by the off read");
});

// ---- carry-over 4(1): a ledger row with model: null is costed through column[r.model] || minLimit ----
test("goPaceNow: a model: null row counts 100/minLimit pct, not the raw usd as pct", () => {
  const h = home();
  const now = Date.parse("2026-12-03T12:00:00.000Z");
  const limits = { go: { plan: "go" } }; // minLimit = 15 (kimi-k3, deepseek-v4-pro, …)
  // Old buggy branch: usd=1 treated as already-pct => p_wk = 2. Fixed: 100*1/15 = 6.67% => p_wk ~13.
  const r = goPaceNow({ now, limits, ledger: { rows: [{ t: now - HOUR, usd: 1, model: null }] }, snapshots: [], health: {}, prev: null, noPace: false });
  assert.ok(r.p_wk > 2, `model: null row must be costed via column limit, got p_wk ${r.p_wk}`);
  assert.ok(Number.isFinite(r.p_wk) && r.p_wk <= 15, `p_wk within cap, got ${r.p_wk}`);
  // A row with model: "deepseek-v4.1-flash" (limit 100) gives pct 1 => p_wk 2
  const r2 = goPaceNow({ now, limits, ledger: { rows: [{ t: now - HOUR, usd: 1, model: "deepseek-v4.1-flash" }] }, snapshots: [], health: {}, prev: null, noPace: false });
  assert.equal(r2.p_wk, 2, "named model row: $1 / $100 = 1% => p_wk 2");
});

// ---- carry-over 4(2): backtest rolling window opens from usd > 0 rows only ----
test("backtest: rolling window ignores a $0 row that precedes the first priced row", () => {
  const h = home();
  const now = Date.parse("2026-12-03T12:00:00.000Z");
  const jsonl = path.join(h, ".config", "orchestrator", "go-usage.jsonl");
  const snap = { at: iso(now), weekly: { pct: 40, resets_at: iso(now + 7 * 24 * HOUR) }, rolling: { pct: 100, resets_at: iso(now + 5 * HOUR) } };
  fs.writeFileSync(jsonl, JSON.stringify(snap) + "\n");
  // $0 row (free model) one hour before, then a $20 row 30 min before now
  const ledger = { rows: [{ t: now - 2 * HOUR, usd: 0 }, { t: now - 0.5 * HOUR, usd: 20 }], unrated: 0 };
  const res = inHome(h, () => backtest({ now, limits: { go: { plan: "go" } }, ledger }));
  assert.equal(res.n, 1);
  // rolling: only the $20 row counts (usd > 0). |20 - 100*0.2| = 0 => MAE 0
  assert.equal(res.rolling.mae, 0, `rolling MAE must be 0 (only $20 row), got ${res.rolling.mae}`);
  // weekly: both rows sum to 20, |20 - 40*0.5| = 0
  assert.equal(res.weekly.mae, 0, `weekly MAE must be 0, got ${res.weekly.mae}`);
});
