import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { progressLine, maskSecrets } from "../bin/oc-worker.mjs";
import { installFixtureGuard } from "./fixtures/fixture-guard.mjs";

// Every fixture child carries this process's suite marker; the guard reaps strays after the suite.
installFixtureGuard();

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin", "oc-worker.mjs");
const FAKE = path.join(HERE, "fixtures", "fake-opencode.mjs");

const CLEAN = [];
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
});

function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "orch-ocw-progress-"));
  CLEAN.push(d);
  return d;
}

function baseEnv(dir, extraEnv = {}) {
  return {
    ...process.env,
    OPENCODE_BIN: FAKE,
    ORCH_NO_PROCTREE: "1",
    ORCH_NO_INHIBIT: "1",
    ORCH_NO_DASH: "1",
    ORCH_HOME: dir,
    ...extraEnv,
  };
}

// One headless run with the fake backend. Every spawn is bounded; no test leaves a process behind.
function run(extraEnv, ...flags) {
  const dir = tmp();
  const prompt = path.join(dir, "mandate.md");
  fs.writeFileSync(prompt, `Review the diff.\nPROMPTMARKER-${path.basename(dir)}\n`);
  const r = spawnSync(process.execPath, [BIN, "--agent", "critic", "--dir", dir, "--prompt", prompt,
    "--out", path.join(dir, "out", "findings-r1.md"), ...flags], {
    env: baseEnv(dir, extraEnv),
    encoding: "utf8",
    timeout: 30000,
  });
  return { ...r, dir };
}

const PROGRESS_RE = /^\[\d+m\] /m;

// --------------------------------------------------------------------------- progressLine shapes

test("progressLine: opencode tool_use shows the tool and its command input", () => {
  const line = progressLine(
    { type: "tool_use", part: { tool: "bash", state: { input: { command: "npm test" } } } },
    { elapsedMs: 12 * 60000, agentKind: "opencode" },
  );
  assert.equal(line, "[12m] tool bash: npm test");
});

test("progressLine: opencode text collapses whitespace", () => {
  const line = progressLine(
    { type: "text", part: { text: "lock held,\n  queued" } },
    { elapsedMs: 13 * 60000, agentKind: "opencode" },
  );
  assert.equal(line, "[13m] text: lock held, queued");
});

test("progressLine: opencode error is short", () => {
  const line = progressLine(
    { type: "error", error: { message: "boom: provider error" } },
    { elapsedMs: 60000, agentKind: "opencode" },
  );
  assert.equal(line, "[1m] error: boom: provider error");
});

test("progressLine: step events print nothing", () => {
  assert.equal(progressLine({ type: "step_start", part: {} }, { elapsedMs: 0 }), null);
  assert.equal(progressLine({ type: "step_finish", part: {} }, { elapsedMs: 0 }), null);
});

test("progressLine: claude assistant tool_use and text shapes", () => {
  const tool = progressLine(
    { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "ls" } }] } },
    { elapsedMs: 0, agentKind: "claude" },
  );
  assert.equal(tool, "[0m] tool Bash: ls");
  const text = progressLine(
    { type: "assistant", message: { content: [{ type: "text", text: "checking" }] } },
    { elapsedMs: 0, agentKind: "claude" },
  );
  assert.equal(text, "[0m] text: checking");
  assert.equal(progressLine({ type: "result", result: "RESULT: DONE" }, { elapsedMs: 0, agentKind: "claude" }), null);
});

test("progressLine: unrecognised tool input shows the tool name alone, never a dump", () => {
  const write = progressLine(
    { type: "assistant", message: { content: [{ type: "tool_use", name: "Write", input: { file_path: "/tmp/key.pem", content: "super-secret-file-body-abcdef" } }] } },
    { elapsedMs: 60000, agentKind: "claude" },
  );
  assert.equal(write, "[1m] tool Write: /tmp/key.pem");
  const task = progressLine(
    { type: "assistant", message: { content: [{ type: "tool_use", name: "Task", input: { description: "scan", prompt: "You are a scout. Read /x and report the ticket plan verbatim." } }] } },
    { elapsedMs: 60000, agentKind: "claude" },
  );
  assert.equal(task, "[1m] tool Task");
  const read = progressLine(
    { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/x/a.js" } }] } },
    { elapsedMs: 0, agentKind: "claude" },
  );
  assert.equal(read, "[0m] tool Read: /x/a.js");
  const edit = progressLine(
    { type: "tool_use", part: { tool: "edit", state: { input: { path: "a.js", oldString: "x", newString: "SECRET-BODY" } } } },
    { elapsedMs: 0, agentKind: "opencode" },
  );
  assert.ok(edit.includes("a.js"), edit);
  assert.ok(!edit.includes("SECRET-BODY"), edit);
});

test("progressLine: truncates the whole line to 120 chars with …", () => {
  const line = progressLine(
    { type: "text", part: { text: "x".repeat(500) } },
    { elapsedMs: 0, agentKind: "opencode" },
  );
  assert.ok(line.length <= 120, `length ${line.length}`);
  assert.ok(line.endsWith("…"), line.slice(-10));
});

test("progressLine: masks secrets in a shown command", () => {
  const line = progressLine(
    { type: "tool_use", part: { tool: "bash", state: { input: { command: 'curl -H "Authorization: Bearer abc123" https://x --data OPENAI_API_KEY=sk-xyz' } } } },
    { elapsedMs: 0, agentKind: "opencode" },
  );
  assert.ok(!line.includes("abc123"), line);
  assert.ok(!line.includes("sk-xyz"), line);
  assert.ok(line.includes("***"), line);
  assert.ok(!maskSecrets("OPENAI_API_KEY=sk-xyz").includes("sk-xyz"));
});

// --------------------------------------------------------------------------- live runs

test("progress lines stream on stderr while stdout stays exactly one JSON line; prompt text never leaks", () => {
  const r = run({ FAKE_OC_MODE: "ok", ORCH_PROGRESS_QUIET_MIN: "60" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, PROGRESS_RE);
  const lines = r.stdout.trim().split("\n");
  assert.equal(lines.length, 1, JSON.stringify(r.stdout.slice(0, 300)));
  assert.ok(JSON.parse(lines[0]).agent, "stdout is the receipt JSON line");
  const marker = `PROMPTMARKER-${path.basename(r.dir)}`;
  assert.ok(!r.stderr.includes(marker), "prompt body never appears on stderr");
  assert.ok(!r.stderr.includes("Review the diff."), "prompt body never appears on stderr");
});

test("ORCH_PROGRESS=0 turns all progress lines off", () => {
  const r = run({ FAKE_OC_MODE: "ok", ORCH_PROGRESS: "0" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!PROGRESS_RE.test(r.stderr), r.stderr.slice(0, 500));
  assert.equal(r.stdout.trim().split("\n").length, 1);
});

test("heartbeat prints waiting (no output …) on a quiet run", () => {
  const r = run(
    { FAKE_OC_MODE: "hang-after-text", ORCH_PROGRESS_QUIET_MIN: "0.02" },
    "--idle-min", "0", "--timeout-min", "0.15", "--grace-min", "0",
  );
  assert.equal(JSON.parse(r.stdout.trim()).exit, "timeout");
  assert.match(r.stderr, /waiting \(no output \d+m\)/);
});

test("detached launcher relays a progress line live, before the child exits", async () => {
  const dir = tmp();
  const prompt = path.join(dir, "mandate.md");
  fs.writeFileSync(prompt, "Review the diff.");
  const out = path.join(dir, "out", "findings-r1.md");
  const env = baseEnv(dir, { FAKE_OC_MODE: "progress-slow", FAKE_OC_PROGRESS_MS: "3000", ORCH_DETACHED_POLL_MS: "100" });
  const child = spawn(process.execPath, [BIN, "--agent", "critic", "--dir", dir, "--prompt", prompt, "--out", out, "--detach"], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let err = "";
  let outText = "";
  let exited = false;
  let status = null;
  child.stderr.on("data", (d) => { err += d; });
  child.stdout.on("data", (d) => { outText += d; });
  child.on("exit", (code) => { exited = true; status = code; });
  try {
    // Wait for the first relayed progress line (the child still sleeps: it has not exited).
    const t0 = Date.now();
    let sawLive = false;
    while (Date.now() - t0 < 20000) {
      if (PROGRESS_RE.test(err)) { sawLive = true; break; }
      if (exited) break;
      await new Promise((res) => setTimeout(res, 100));
    }
    assert.ok(sawLive, `no progress line before child exit; stderr so far: ${JSON.stringify(err.slice(0, 300))}`);
    assert.equal(child.exitCode, null, "progress arrived while the launcher was still running");
    // Wait for the run to finish (bounded: kill only the launcher this test started).
    const t1 = Date.now();
    while (!exited && Date.now() - t1 < 25000) await new Promise((res) => setTimeout(res, 100));
    assert.ok(exited, "launcher never exited");
    assert.equal(status, 0, err.slice(0, 500));
    const lines = outText.trim().split("\n");
    assert.equal(lines.length, 1, JSON.stringify(outText.slice(0, 300)));
    assert.ok(JSON.parse(lines[0]).agent, "launcher stdout is the receipt JSON line");
    // Only the unseen remainder is written at exit: each live line appears exactly once.
    const toolLines = err.split("\n").filter((l) => l.includes("tool bash"));
    assert.equal(toolLines.length, 1, JSON.stringify(err.slice(0, 500)));
  } finally {
    if (!exited) { try { child.kill("SIGKILL"); } catch {} }
  }
});

// --------------------------------------------------------------------------- command text

test("launch lines: no pipe after oc-worker.mjs; one launch shape", () => {
  const roots = [path.join(HERE, "..", "commands"), path.join(HERE, "..", "agents")];
  const files = [];
  for (const root of roots) {
    for (const f of fs.readdirSync(root).filter((f) => f.endsWith(".md"))) files.push(path.join(root, f));
  }
  assert.ok(files.length > 0);
  for (const f of files) {
    const text = fs.readFileSync(f, "utf8");
    for (const line of text.split("\n")) {
      if (!line.includes("oc-worker")) continue;
      const rest = line.slice(line.indexOf("oc-worker"));
      // A shell pipe or redirect after the command (`| tail`, `2>&1 |`, `2>&1|tail -5`).
      // No-space `word|word` alternations (`worker|worker-strong`) are the one allowed `|`.
      assert.ok(!/2>&1/.test(rest), `${path.basename(f)}: redirect after oc-worker: ${line.trim().slice(0, 120)}`);
      const stripped = rest.replace(/[A-Za-z0-9_-]+\|[A-Za-z0-9_-]+/g, "");
      assert.ok(!stripped.includes("|"), `${path.basename(f)}: pipe after oc-worker: ${line.trim().slice(0, 120)}`);
    }
  }
  const orch = fs.readFileSync(path.join(HERE, "..", "commands", "frood-orchestrator.md"), "utf8");
  assert.ok(orch.includes("receipt JSON is the last stdout line"), "first launch names the stderr/stdout contract");
});
