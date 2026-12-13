import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { probeKaggle, clearKaggleCache, kaggleBase, kaggleModelId, isKaggleModel, isKaggleAgent, slotConfigOverride } from "../bin/kaggle-probe.mjs";
import { args, gateFree } from "../bin/oc-worker.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin", "oc-worker.mjs");
const FAKE = path.join(HERE, "fixtures", "fake-opencode.mjs");

const serve = (handler) => new Promise((res) => {
  const srv = http.createServer(handler);
  srv.listen(0, "127.0.0.1", () => res({ srv, url: `http://127.0.0.1:${srv.address().port}` }));
});
const closedPort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const withUrl = async (url, fn) => {
  const saved = process.env.ORCH_KAGGLE_URL;
  process.env.ORCH_KAGGLE_URL = url;
  clearKaggleCache();
  try { return await fn(); } finally { if (saved === undefined) delete process.env.ORCH_KAGGLE_URL; else process.env.ORCH_KAGGLE_URL = saved; clearKaggleCache(); }
};

test("probe: /health 200 is up", async () => {
  const { srv, url } = await serve((q, r) => { r.statusCode = q.url === "/health" ? 200 : 404; r.end("{}"); });
  try { const r = await withUrl(url, () => probeKaggle({ timeoutMs: 1000 })); assert.equal(r.up, true); } finally { srv.close(); }
});

test("probe: a refused connection is down at once", async () => {
  const port = await closedPort();
  const r = await withUrl(`http://127.0.0.1:${port}`, () => probeKaggle({ timeoutMs: 1000 }));
  assert.equal(r.up, false);
  assert.ok(r.ms < 1000, `took ${r.ms} ms`);
});

test("probe: a hanging box is down after the timeout, never longer", async () => {
  const { srv, url } = await serve(() => {}); // never answers
  try {
    const r = await withUrl(url, () => probeKaggle({ timeoutMs: 300 }));
    assert.equal(r.up, false);
    assert.match(r.why, /no answer in 300 ms/);
    assert.ok(r.ms < 1500, `took ${r.ms} ms`);
  } finally { srv.closeAllConnections?.(); srv.close(); }
});

test("probe: a non-2xx /health falls back to /v1/models with the bearer key", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kaggle-probe-"));
  fs.mkdirSync(path.join(home, ".config", "kaggle-qwen"), { recursive: true });
  fs.writeFileSync(path.join(home, ".config", "kaggle-qwen", "api_key"), "sekret\n");
  const seen = [];
  const { srv, url } = await serve((q, r) => { seen.push([q.url, q.headers.authorization]); r.statusCode = q.url === "/v1/models" && q.headers.authorization === "Bearer sekret" ? 200 : 401; r.end("{}"); });
  const saved = process.env.ORCH_HOME;
  process.env.ORCH_HOME = home;
  try {
    const r = await withUrl(url, () => probeKaggle({ timeoutMs: 1000 }));
    assert.equal(r.up, true, JSON.stringify(seen));
    assert.deepEqual(seen.map((s) => s[0]), ["/health", "/v1/models"]);
  } finally { if (saved === undefined) delete process.env.ORCH_HOME; else process.env.ORCH_HOME = saved; srv.close(); fs.rmSync(home, { recursive: true, force: true }); }
});

test("probe: 5xx on both is down; the answer is cached for the process", async () => {
  let hits = 0;
  const { srv, url } = await serve((q, r) => { hits++; r.statusCode = 503; r.end(); });
  try {
    const a = await withUrl(url, async () => { const x = await probeKaggle({ timeoutMs: 1000 }); const n = hits; await probeKaggle({ timeoutMs: 1000 }); assert.equal(hits, n, "second call served from cache"); return x; });
    assert.equal(a.up, false);
    assert.match(a.why, /HTTP 503/);
  } finally { srv.close(); }
});

test("kaggleBase / ids / slot override", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kaggle-base-"));
  fs.mkdirSync(path.join(home, ".config", "opencode"), { recursive: true });
  fs.writeFileSync(path.join(home, ".config", "opencode", "opencode.json"), JSON.stringify({ provider: { kaggle: { options: { baseURL: "http://kaggle-qwen:9090/v1" } } } }));
  const saved = { h: process.env.ORCH_HOME, u: process.env.ORCH_KAGGLE_URL };
  process.env.ORCH_HOME = home; delete process.env.ORCH_KAGGLE_URL;
  try {
    assert.equal(kaggleBase(), "http://kaggle-qwen:9090");
    assert.equal(kaggleBase("two"), "http://kaggle-two:9090");
    assert.equal(slotConfigOverride("qwen"), null);
    assert.equal(slotConfigOverride("two").provider.kaggle.options.baseURL, "http://kaggle-two:9090/v1");
  } finally { if (saved.h === undefined) delete process.env.ORCH_HOME; else process.env.ORCH_HOME = saved.h; if (saved.u !== undefined) process.env.ORCH_KAGGLE_URL = saved.u; fs.rmSync(home, { recursive: true, force: true }); }
  assert.equal(kaggleModelId("qwen3.8-27b"), "kaggle/qwen3.8-27b");
  assert.equal(kaggleModelId("kaggle/x"), "kaggle/x");
  assert.ok(isKaggleModel("kaggle/qwen4-35b-a3b") && !isKaggleModel("nvidia/kaggle/x"));
  assert.ok(isKaggleAgent("worker-kaggle") && isKaggleAgent("critic-kaggle") && !isKaggleAgent("worker"));
});

test("oc-worker flags: --kaggle-model / --kaggle-slot, patient idle default, free gate", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kaggle-args-"));
  const prompt = path.join(dir, "m.md");
  fs.writeFileSync(prompt, "x");
  const a = args(["--agent", "worker-kaggle", "--dir", dir, "--prompt", prompt, "--kaggle-model", "qwen3.8-27b", "--kaggle-slot", "two"]);
  assert.equal(a.model, "kaggle/qwen3.8-27b");
  assert.equal(a.kaggleSlot, "two");
  assert.equal(a.idleMin, 40);
  assert.equal(args(["--agent", "worker", "--dir", dir, "--prompt", prompt]).idleMin, 20, "other agents unchanged");
  assert.equal(gateFree(a), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

function fixtureHome() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "kaggle-chain-"));
  const agents = path.join(h, ".config", "opencode", "agents");
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(path.join(agents, "worker-kaggle.md"), "---\ndescription: x\nmode: subagent\nmodel: kaggle/qwen4-35b-a3b\n---\nbody\n");
  fs.writeFileSync(path.join(agents, "a2.md"), "---\ndescription: x\nmode: subagent\nmodel: p2/m\n---\nbody\n");
  fs.writeFileSync(path.join(h, "mandate.md"), "Say hi.");
  return h;
}
const runWorker = (h, extra, env) => new Promise((resolve) => {
  const child = spawn(process.execPath, [BIN, "--dir", h, "--prompt", path.join(h, "mandate.md"), "--out", path.join(h, "out", "r.md"), ...extra], {
    env: { ...process.env, OPENCODE_BIN: FAKE, ORCH_NO_PROCTREE: "1", ORCH_HOME: h, ...env }, stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "", err = "";
  child.stdout.on("data", (d) => (out += d)); child.stderr.on("data", (d) => (err += d));
  const t = setTimeout(() => child.kill("SIGKILL"), 60000);
  child.on("close", (status) => { clearTimeout(t); resolve({ status, out, err, receipt: out.trim() ? JSON.parse(out.trim()) : null }); });
});

test("oc-worker: box down -> kaggle hop skipped, no attempt counted, fallback runs", async () => {
  const h = fixtureHome();
  const port = await closedPort();
  try {
    const r = await runWorker(h, ["--agent", "worker-kaggle", "--fallback", "a2"], { ORCH_KAGGLE_URL: `http://127.0.0.1:${port}` });
    assert.equal(r.status, 0, r.out + r.err);
    assert.equal(r.receipt.agent, "a2");
    const hop = r.receipt.repooled_from[0];
    assert.equal(hop.skipped, true);
    assert.match(hop.reason, /^unreachable: kaggle box down/);
    const health = path.join(h, ".config", "orchestrator", "pool-health.json");
    if (fs.existsSync(health)) assert.doesNotMatch(fs.readFileSync(health, "utf8"), /kaggle/, "no pool-health mark");
  } finally { fs.rmSync(h, { recursive: true, force: true }); }
});

test("oc-worker: box down and nothing else in the chain ends fast with no-healthy-pool", async () => {
  const h = fixtureHome();
  const port = await closedPort();
  try {
    const t0 = Date.now();
    const r = await runWorker(h, ["--agent", "worker-kaggle"], { ORCH_KAGGLE_URL: `http://127.0.0.1:${port}` });
    assert.equal(r.status, 6, r.out + r.err);
    assert.equal(r.receipt.exit, "no-healthy-pool");
    assert.match(r.receipt.errors[0], /unreachable \(kaggle box down\)/);
    assert.ok(Date.now() - t0 < 20000);
  } finally { fs.rmSync(h, { recursive: true, force: true }); }
});

test("oc-worker: box up -> the kaggle agent runs with the named model", async () => {
  const h = fixtureHome();
  const argsFile = path.join(h, "args.json");
  const { srv, url } = await serve((q, r) => { r.statusCode = 200; r.end("{}"); });
  try {
    const r = await runWorker(h, ["--agent", "worker-kaggle", "--kaggle-model", "qwen3.8-27b"], { ORCH_KAGGLE_URL: url, FAKE_OC_ARGS_FILE: argsFile });
    assert.equal(r.status, 0, r.out + r.err);
    assert.equal(r.receipt.agent, "worker-kaggle");
    const argv = JSON.parse(fs.readFileSync(argsFile, "utf8")).argv;
    assert.equal(argv[argv.indexOf("--model") + 1], "kaggle/qwen3.8-27b");
  } finally { srv.close(); fs.rmSync(h, { recursive: true, force: true }); }
});

test("kaggle agents are in no default chain", async () => {
  const { CHAINS } = await import("../bin/chains.mjs");
  assert.ok(!Object.values(CHAINS).flat().some(isKaggleAgent));
  for (const a of ["worker-kaggle", "critic-kaggle"]) {
    const t = fs.readFileSync(path.join(HERE, "..", "agents", `${a}.md`), "utf8");
    assert.match(t, /^model: kaggle\/qwen4-35b-a3b/m);
  }
});

test("router-health: lists the kaggle box as down (note + json), roles untouched", () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "kaggle-rh-"));
  try {
    const mf = path.join(h, "models.txt");
    fs.writeFileSync(mf, "kaggle/qwen4-35b-a3b\nkaggle/qwen3.8-27b\n");
    const af = path.join(h, "auth.txt");
    fs.writeFileSync(af, "");
    const r = spawnSync(process.execPath, [path.join(HERE, "..", "bin", "router-health.mjs"), "--models-file", mf, "--auth-file", af, "--json"], {
      env: { ...process.env, ORCH_HOME: h, OPENCODE_DB: path.join(h, "oc.db"), ORCH_KAGGLE_URL: "http://127.0.0.1:1", ORCH_KAGGLE_PROBE_MS: "500" }, encoding: "utf8", timeout: 60000,
    });
    const rep = JSON.parse(r.stdout.slice(r.stdout.indexOf("{")));
    assert.equal(rep.kaggle.up, false);
    assert.ok(rep.notes.some((n) => /kaggle box: down/.test(n)));
    assert.ok(!Object.values(rep.roles).some((ro) => ro.chain.some((c) => /kaggle/.test(c.agent))), "kaggle agents are in no role chain");
  } finally { fs.rmSync(h, { recursive: true, force: true }); }
});
