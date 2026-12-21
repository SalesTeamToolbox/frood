import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { check, ledgerTick, ccUsageTick } from "../bin/desk-check.mjs";
import { appendAck, appendEvent, orchRoot } from "../bin/handoff.mjs";
import { processStart } from "../bin/proc-tree.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin", "desk-check.mjs");
const CLEAN = [];
// Captured at module load: the one directory a test must never resolve a lock path into.
const REAL_HOME = os.homedir();
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
});
// Shared hermetic guard: snapshot the real home's escalations.jsonl rows that could only come
// from a test leak (rows naming a /tmp path, or whose stream has no stream file under the real
// home) before this file's tests, and assert they are byte-identical after. Live-desk rows for
// real streams are excluded so the guard does not flake on concurrent live-daemon activity.
const realEscFile = path.join(os.homedir(), ".config", "orchestrator", "desk-daemon", "escalations.jsonl");
let realEscBefore = null;
function realEscTmpRows() {
  return (fs.existsSync(realEscFile) ? fs.readFileSync(realEscFile, "utf8") : "")
    .split("\n")
    .filter(Boolean)
    .filter((l) => {
      try {
        const e = JSON.parse(l);
        const s = String(e.reason ?? "") + String(e.key ?? "");
        if (s.includes(os.tmpdir())) return true;
        const stream = String(e.stream ?? "");
        if (stream && !fs.existsSync(path.join(os.homedir(), ".config", "orchestrator", "streams", `${stream}.json`))) return true;
      } catch {}
      return false;
    });
}
before(() => { realEscBefore = realEscTmpRows(); });
after(() => {
  assert.deepEqual(realEscTmpRows(), realEscBefore, "real-home escalations.jsonl gained tmp-named or streamless rows — an ORCH_HOME leak");
});

// desk-check now takes a throttled Go usage snapshot each tick; a spawned CLI must never
// read the real opencode db or the real Go key: OPENCODE_DB points at a missing temp path
// and OPENCODE_GO_KEY is dropped from the copied env.
function cliEnv(h, extra = {}) {
  const e = { ...process.env, ORCH_HOME: h, ORCH_NO_NOTIFY: "1", OPENCODE_DB: path.join(h, "no-such-opencode.db"), ...extra };
  delete e.OPENCODE_GO_KEY;
  return e;
}
function home() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "orch-check-"));
  CLEAN.push(h);
  return h;
}
const sdir = (h) => path.join(h, ".config", "orchestrator", "streams");
function mkStream(h, name = "m6a") {
  fs.mkdirSync(sdir(h), { recursive: true });
  fs.writeFileSync(
    path.join(sdir(h), `${name}.json`),
    JSON.stringify({ name, repo: "", plan: "", status: "active", next: "n", done: "", waiting: "", written_at: new Date().toISOString(), written_by: "", consumed_at: null, done_at: null }),
  );
}
// desk-check imports the Claude statusline sidecar each tick; never let a test read the real one.
process.env.CC_SIDECAR = path.join(os.tmpdir(), "no-such-cc-sidecar.json");
// desk-check scans the Claude transcript ledger each tick; never let a test read the real transcripts.
process.env.ORCH_CC_PROJECTS = path.join(os.tmpdir(), "no-such-cc-projects");
function inHome(h, fn) {
  const saved = process.env.ORCH_HOME;
  process.env.ORCH_HOME = h;
  if (path.resolve(orchRoot()) === path.resolve(REAL_HOME)) {
    if (saved === undefined) delete process.env.ORCH_HOME;
    else process.env.ORCH_HOME = saved;
    throw new Error("orchRoot resolved to the real home — refusing");
  }
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.ORCH_HOME;
    else process.env.ORCH_HOME = saved;
  }
}
const lockDirOf = (h) => path.join(h, ".config", "orchestrator", "desk-watch.lock");
const done = (run) => ({ key: `run:${run}:done`, kind: "run-done", run, out: `/x/${run}.md`, agent: "worker", exit: 0, outcome: "done", at: new Date().toISOString() });

test("check: empty board is code 0", () => {
  const h = home();
  assert.deepEqual(inHome(h, () => check()), { code: 0 });
});

test("check: pending events with no watcher pages (code 1)", () => {
  const h = home();
  mkStream(h);
  inHome(h, () => appendEvent("m6a", done("worker-r1")));
  const r = inHome(h, () => check());
  assert.equal(r.code, 1);
  assert.match(r.text, /1 unhandled event\(s\) on m6a\(1\); no watcher — open a \/frood-desk/);
});

test("check: an unresolved ESCALATE alone does not page (the daemon mails the holder)", () => {
  const h = home();
  mkStream(h);
  inHome(h, () => appendAck("m6a", "run:t1/worker-r1:done", "ESCALATE worker-blocked /x/out.md", { ticket: "t1" }));
  assert.deepEqual(inHome(h, () => check()), { code: 0 });
});

test("check: pending events with a live watcher is code 0", () => {
  const h = home();
  mkStream(h);
  inHome(h, () => appendEvent("m6a", done("worker-r1")));
  fs.mkdirSync(lockDirOf(h), { recursive: true });
  fs.writeFileSync(
    path.join(lockDirOf(h), "owner"),
    JSON.stringify({ pid: process.pid, pid_start: processStart(process.pid), at: new Date().toISOString(), token: "self", by: "oc" }),
  );
  assert.deepEqual(inHome(h, () => check()), { code: 0 });
});

test("check: pending events with a stale watcher pages and names it", () => {
  const h = home();
  mkStream(h);
  inHome(h, () => appendEvent("m6a", done("worker-r1")));
  fs.mkdirSync(lockDirOf(h), { recursive: true });
  fs.writeFileSync(
    path.join(lockDirOf(h), "owner"),
    JSON.stringify({ pid: process.pid, pid_start: "2020-01-01T00:00:00.000Z", at: new Date(Date.now() - 3600000).toISOString(), token: "recycled" }),
  );
  const r = inHome(h, () => check());
  assert.equal(r.code, 1);
  assert.match(r.text, new RegExp(`stale watcher \\(pid ${process.pid}, pid recycled \\(start mismatch\\)\\)`));
});

test("check CLI: exits 0/1/2 with ORCH_NO_NOTIFY=1", () => {
  const h = home();
  const env = cliEnv(h);
  const cli = (args) => spawnSync(process.execPath, [BIN, ...args], { env, encoding: "utf8", timeout: 60_000 });
  assert.equal(cli([]).status, 0);
  mkStream(h);
  fs.appendFileSync(path.join(sdir(h), "m6a.events.jsonl"), JSON.stringify(done("worker-r1")) + "\n");
  const paged = cli([]);
  assert.equal(paged.status, 1, paged.stderr);
  assert.match(paged.stdout, /open a \/frood-desk/);
  assert.equal(cli(["--nope"]).status, 2);
});

function spawnStub(t) {
  // The stub runs in its own process: spawnSync blocks this loop, so an
  // in-process stub server could never accept the CLI's connection (deadlock).
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-dc-stub-"));
  CLEAN.push(stubDir);
  const stubFile = path.join(stubDir, "stub-server.mjs");
  fs.writeFileSync(stubFile, `
    import http from "node:http";
    process.on("disconnect", () => process.exit(0));
    setTimeout(() => process.exit(0), 120_000);
    let title = "Next m6a";
    const seen = [];
    const srv = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        if (req.method === "GET") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: { id: "ses_holder", title } }));
        } else {
          try { title = JSON.parse(body).title; seen.push(title); } catch {}
          res.writeHead(204);
          res.end();
        }
      });
    });
    process.on("message", (m) => {
      if (m === "listen") srv.listen(0, "127.0.0.1", () => process.send(srv.address().port));
      if (m === "dump") process.send(seen);
    });
  `);
  const stubCheck = spawnSync(process.execPath, ["--check", stubFile], { encoding: "utf8", timeout: 10_000 });
  assert.equal(stubCheck.status, 0, stubCheck.stderr);
  const child = spawn(process.execPath, [stubFile], {
    cwd: stubDir, signal: AbortSignal.timeout(125_000), stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  t.after(() => child.kill());
  return child;
}

test("desk-check stub exits when its IPC parent disconnects", async (t) => {
  const child = spawnStub(t);
  // Wait for the stub to handle IPC before simulating parent loss.
  child.send("dump");
  await once(child, "message", { signal: AbortSignal.timeout(5_000) });
  const exited = once(child, "exit", { signal: AbortSignal.timeout(5_000) });
  child.disconnect();
  assert.deepEqual(await exited, [0, null]);
});

test("desk-check syncs a holder tab to its stream's work (best effort, exit code unchanged)", async (t) => {
  const child = spawnStub(t);
  child.send("listen");
  const [port] = await once(child, "message", { signal: AbortSignal.timeout(10_000) });
  const h = home();
  mkStream(h);
  const svc = path.join(h, "service.json");
  fs.writeFileSync(svc, JSON.stringify({ url: `http://127.0.0.1:${port}`, password: "pw" }));
  fs.writeFileSync(
    path.join(sdir(h), "m6a.json"),
    JSON.stringify({ name: "m6a", repo: "sales-team-toolbox", plan: "", status: "active", held_by: "oc", held_session: "ses_holder", next: "/frood-gauntlet plan-a.md m3 -- pipeline", done: "", waiting: "", written_at: new Date().toISOString(), written_by: "", consumed_at: new Date().toISOString(), done_at: null }),
  );
  const env = cliEnv(h, { SERVICE_JSON: svc });
  const r = spawnSync(process.execPath, [BIN], { env, encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr); // no unhandled events: code 0, sync best-effort
  const titles = await new Promise((resolve) => {
    const to = setTimeout(() => resolve(null), 5_000);
    child.once("message", (m) => { clearTimeout(to); resolve(m); });
    child.send("dump");
  });
  assert.deepEqual(titles, ["[m6a] sales-team-toolbox: m3 — pipeline"], JSON.stringify(titles));
});

test("ledgerTick: calls the cc-ledger scan once with budgetMs 5000; a throwing scan is swallowed", () => {
  const calls = [];
  const res = { counted: 3 };
  assert.equal(ledgerTick({ scan: (o) => (calls.push(o), res) }), res);
  assert.deepEqual(calls, [{ budgetMs: 5000 }]);
  assert.equal(ledgerTick({ scan: () => { throw new Error("boom"); } }), null);
});

test("ledgerTick (real scan, hermetic): writes the ledger under ORCH_HOME and never throws", () => {
  const h = home();
  const r = inHome(h, () => ledgerTick());
  assert.ok(r && typeof r === "object" && r.partial === false, JSON.stringify(r));
  assert.ok(fs.existsSync(path.join(h, ".config", "orchestrator", "cc-ledger.json")));
});

// ---- ccUsageTick (cc-pacing-v2 B2) ----
test("ccUsageTick: imports statusline and app independently; one failure does not block the other", () => {
  const calls = [];
  const r = ccUsageTick({
    importStatusline: () => (calls.push("statusline"), "stored"),
    importAppSnapshot: () => { calls.push("app"); throw new Error("boom"); },
  });
  assert.deepEqual(calls, ["statusline", "app"], "both imports attempted independently");
  assert.deepEqual(r, { statusline: "stored", app: null }, "app failure swallowed, statusline result kept");
});

test("ccUsageTick: both imports failing yields nulls and never throws", () => {
  const r = ccUsageTick({
    importStatusline: () => { throw new Error("a"); },
    importAppSnapshot: () => { throw new Error("b"); },
  });
  assert.deepEqual(r, { statusline: null, app: null });
});

test("ccUsageTick: default imports are silent with no spool/sidecar (no network, no process call)", () => {
  const prevHome = process.env.ORCH_HOME;
  const prevSidecar = process.env.CC_SIDECAR;
  const prevSpool = process.env.CC_APP_SPOOL;
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "ccquiet-"));
  try {
    process.env.ORCH_HOME = h;
    process.env.CC_SIDECAR = path.join(h, "no-sidecar.json");
    process.env.CC_APP_SPOOL = path.join(h, "no-spool.json");
    const r = ccUsageTick();
    assert.deepEqual(r, { statusline: null, app: null });
  } finally {
    if (prevHome === undefined) delete process.env.ORCH_HOME; else process.env.ORCH_HOME = prevHome;
    if (prevSidecar === undefined) delete process.env.CC_SIDECAR; else process.env.CC_SIDECAR = prevSidecar;
    if (prevSpool === undefined) delete process.env.CC_APP_SPOOL; else process.env.CC_APP_SPOOL = prevSpool;
    fs.rmSync(h, { recursive: true, force: true });
  }
});
