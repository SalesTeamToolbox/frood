import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertCodexOwner, codexEvidence } from "../bin/codex-evidence.mjs";

// Emulate a long-lived server. The client must initialize first and must not
// close stdin before getting the thread. No network or real Codex state.
const server = `#!/usr/bin/env node
const readline = require("node:readline");
const fs = require("node:fs");
const fixture = JSON.parse(fs.readFileSync(__dirname + "/fixture.json"));
const methods = ["initialize", "initialized", "thread/read"];
if (process.argv.slice(2).join() !== "app-server") process.exit(1);
forEachRequest();
async function forEachRequest() {
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (methods.shift() !== method) process.exit(1);
    if (method === "initialized") continue;
    if (method === "initialize") {
      console.log(JSON.stringify({ id, result: { userAgent: "test" } }));
      continue;
    }
    if (params.threadId !== fixture.session || params.includeTurns !== fixture.includeTurns) process.exit(1);
    console.log(JSON.stringify({ method: "notice", params: {} }));
    if (fixture.mode === "malformed") console.log("private thread content");
    if (fixture.mode === "large") process.stdout.write("x".repeat(17 * 1024 * 1024));
    if (fixture.mode === "rpc") console.log(JSON.stringify({ id, error: { message: "private thread content" } }));
    console.log(JSON.stringify({ id, result: { thread: fixture.thread } }));
  }
}
`;

function fixture(t, role = "worker") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-evidence-")));
  const previous = { PATH: process.env.PATH, CODEX_THREAD_ID: process.env.CODEX_THREAD_ID };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(dir, "codex"), server, { mode: 0o755 });
  process.env.PATH = dir + path.delimiter + previous.PATH;
  const repo = path.join(dir, "main");
  const worktree = path.join(dir, "job");
  const other = path.join(dir, "other");
  const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "ignore", timeout: 5000 });
  git("init", "-q", repo);
  git("init", "-q", other);
  git("-C", repo, "worktree", "add", "--orphan", "-b", "job", worktree);
  const session = randomUUID();
  const owner = randomUUID();
  const binding = { ticket: "job", role, repo, worktree, sha: "a".repeat(40) };
  const job = { ...binding, session, owner, since: "2026-01-01T00:00:00.001Z" };
  const footer = "FROOD-CODEX " + JSON.stringify(binding) + "\n";
  const body = role === "worker" ? "RESULT: DONE\nRésumé  \n" :
    "VERDICT: APPROVED\nBLAST RADIUS:\n- unchanged — callers\nTOKEN SURFACE:\n- ok — no token surface\n";
  const final = { type: "agentMessage", phase: "final_answer", text: body + footer };
  const startedAt = Math.ceil(Date.parse(job.since) / 1000);
  const turn = {
    id: randomUUID(), status: "completed", error: null, itemsView: "full", startedAt, completedAt: startedAt,
    items: [{ type: "agentMessage", phase: "commentary", text: "private thread content" }, final],
  };
  const thread = {
    id: session, modelProvider: "observed", model: "example", cwd: worktree,
    agentRole: role, parentThreadId: owner, turns: [turn],
  };
  function save(overrides = {}) {
    fs.writeFileSync(path.join(dir, "fixture.json"), JSON.stringify({ thread, session, includeTurns: true, ...overrides }));
  }
  save();
  return { job, binding, footer, body, thread, turn, final, save, other };
}

test("Codex owner requires the active thread and the same Git common directory", t => {
  const { job, thread, save, other } = fixture(t);
  process.env.CODEX_THREAD_ID = job.session;
  save({ includeTurns: false });
  assertCodexOwner(job.session, job.repo);
  assert.throws(() => assertCodexOwner(job.owner, job.repo), /CODEX_THREAD_ID/);
  assert.throws(() => assertCodexOwner(job.session, other), /repository mismatch/);
  thread.id = job.owner;
  save({ includeTurns: false });
  assert.throws(() => assertCodexOwner(job.session, job.repo), /identity mismatch/);
});

for (const role of ["worker", "critic"]) {
  test(`Codex ${role} preserves exact UTF-8 bytes and appends only a missing LF`, t => {
    const { job, binding, body, thread, turn, final, save } = fixture(t, role);
    const expected = {
      body, receipt: {
        source: "codex", session: job.session, owner: job.owner, turn: turn.id,
        provider: thread.modelProvider, model: thread.model, ...binding,
        sha256: createHash("sha256").update(body).digest("hex"),
      },
    };
    assert.deepEqual(codexEvidence(job), expected);
    thread.cwd = job.repo;
    final.text = final.text.slice(0, -1);
    save();
    assert.deepEqual(codexEvidence(job), expected);
  });
}

test("Codex rejects stale, ambiguous, incomplete or misattributed history", t => {
  const { job, thread, turn, final, save, other } = fixture(t);
  for (const change of [
    { startedAt: turn.startedAt - 1 }, { startedAt: null }, { completedAt: turn.startedAt - 1 },
    { completedAt: Date.now() }, { itemsView: "summary" }, { status: "interrupted" },
    { error: {} }, { items: [] }, { items: [final, final] },
  ]) {
    save({ thread: { ...thread, turns: [{ ...turn, ...change }] } });
    assert.throws(() => codexEvidence(job), /Codex evidence refused/);
  }
  for (const change of [
    { turns: [turn, turn] }, { model: null }, { modelProvider: "" }, { cwd: other },
    { agentRole: "critic" }, { parentThreadId: randomUUID() }, { id: randomUUID() },
  ]) {
    save({ thread: { ...thread, ...change } });
    assert.throws(() => codexEvidence(job), /Codex evidence refused/);
  }
});

test("Codex requires exact job binding, distinct owner and a valid report", t => {
  const { job, footer, final, save } = fixture(t);
  for (const change of [
    { owner: job.session }, { ticket: "other" }, { role: "critic" }, { role: "senior" },
    { sha: "b".repeat(40) }, { worktree: job.repo }, { repo: job.worktree },
  ]) assert.throws(() => codexEvidence({ ...job, ...change }), /Codex evidence refused/);
  for (const text of ["RESULT: BLOCKED\n" + footer, "RESULT: DONE\n" + footer,
    "RESULT: DONE\r\nreport\n" + footer, " " + final.text, final.text + footer, final.text + "\n"]) {
    final.text = text;
    save();
    assert.throws(() => codexEvidence(job), /Codex evidence refused/);
  }
});

test("Codex critic findings must pass the verdict gate", t => {
  const { job, footer, final, save } = fixture(t, "critic");
  final.text = "VERDICT: APPROVED\n" + footer;
  save();
  assert.throws(() => codexEvidence(job), /invalid findings/);
});

test("Codex invalid and oversized responses fail without exposing server output", t => {
  const { job, save } = fixture(t);
  for (const mode of ["malformed", "large", "rpc"]) {
    save({ mode });
    assert.throws(() => codexEvidence(job), error =>
      /Codex/.test(error.message) && !error.message.includes("private thread content"));
  }
});
