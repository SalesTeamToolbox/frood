import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { defaultTitle } from "../bin/oc-worker.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin", "oc-worker.mjs");
const FAKE = path.join(HERE, "fixtures", "fake-opencode.mjs");

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "orch-title-"));
}

function withTicket(dir, ticketId) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "ticket.json"), JSON.stringify({ ticket: ticketId }));
}

// ------------------------------------------------------------------ defaultTitle unit tests

test("defaultTitle: --stream + worker-r3 → stream/ticket/worker-r3 (agent)", () => {
  const dir = tmp();
  withTicket(dir, "t1");
  const out = path.join(dir, "worker-r3.md");
  const t = defaultTitle({ stream: "single-orchestrator", out, agent: "worker-nvidia", dir });
  assert.equal(t, "single-orchestrator/t1/worker-r3 (worker-nvidia)");
});

test("defaultTitle: --stream + findings-r2.md → critic-r2", () => {
  const dir = tmp();
  withTicket(dir, "t1");
  const out = path.join(dir, "findings-r2.md");
  const t = defaultTitle({ stream: "single-orchestrator", out, agent: "critic", dir });
  assert.equal(t, "single-orchestrator/t1/critic-r2 (critic)");
});

test("defaultTitle: --stream + findings-r2-alt.md → critic-r2", () => {
  const dir = tmp();
  withTicket(dir, "t1");
  const out = path.join(dir, "findings-r2-alt.md");
  const t = defaultTitle({ stream: "single-orchestrator", out, agent: "critic-nvidia", dir });
  assert.equal(t, "single-orchestrator/t1/critic-r2 (critic-nvidia)");
});

test("defaultTitle: --stream + --role senior findings-r3.md → senior-r3", () => {
  const dir = tmp();
  withTicket(dir, "t1");
  const out = path.join(dir, "findings-r3.md");
  const t = defaultTitle({ stream: "single-orchestrator", out, agent: "senior-nvidia", role: "senior", dir });
  assert.equal(t, "single-orchestrator/t1/senior-r3 (senior-nvidia)");
});

test("defaultTitle: --stream + --role senior without number → senior", () => {
  const dir = tmp();
  withTicket(dir, "t1");
  const out = path.join(dir, "findings.md");
  const t = defaultTitle({ stream: "single-orchestrator", out, agent: "senior", role: "senior", dir });
  assert.equal(t, "single-orchestrator/t1/senior (senior)");
});

test("defaultTitle: --stream without ticket.json → dir basename as ticket part", () => {
  const dir = tmp();
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, "worker-r1.md");
  const t = defaultTitle({ stream: "s", out, agent: "worker-nvidia", dir });
  assert.equal(t, `s/${path.basename(dir)}/worker-r1 (worker-nvidia)`);
});

test("defaultTitle: without --stream → orch <agent> <dir basename>", () => {
  const dir = tmp();
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, "worker-r1.md");
  const t = defaultTitle({ stream: null, out, agent: "worker-nvidia", dir });
  assert.equal(t, `orch worker-nvidia ${path.basename(dir)}`);
});

test("defaultTitle: without --stream is byte-identical to today's format", () => {
  const dir = tmp();
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, "some-name.md");
  const t = defaultTitle({ stream: null, out, agent: "critic", dir });
  assert.equal(t, `orch critic ${path.basename(dir)}`);
});

test("defaultTitle: explicit --title always wins", () => {
  // defaultTitle itself ignores --title (runWorker checks a.title first), so passing a.title
  // is not part of defaultTitle's contract; this test documents that defaultTitle is only the
  // default. The caller's a.title short-circuit is verified by the --title integration test.
  const dir = tmp();
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, "worker-r1.md");
  const t = defaultTitle({ stream: "s", out, agent: "worker", dir });
  assert.notEqual(t, "x");
});

test("defaultTitle: 200-char ticket id truncated to ≤120, ends with label and agent", () => {
  const dir = tmp();
  const ticket = "t".repeat(200);
  withTicket(dir, ticket);
  const out = path.join(dir, "worker-r3.md");
  const t = defaultTitle({ stream: "stream-name", out, agent: "worker-nvidia", dir });
  assert.ok(t.length <= 120, `title length ${t.length} exceeds 120`);
  assert.ok(t.endsWith("/worker-r3 (worker-nvidia)"), `title does not end with suffix: ${t}`);
  assert.ok(t.includes("…"), `title should contain the truncation ellipsis: ${t}`);
});

test("defaultTitle: very long stream also truncated when still over 120", () => {
  const dir = tmp();
  withTicket(dir, "t1");
  const stream = "s".repeat(200);
  const out = path.join(dir, "worker-r1.md");
  const t = defaultTitle({ stream, out, agent: "worker-nvidia", dir });
  assert.ok(t.length <= 120, `title length ${t.length} exceeds 120`);
  assert.ok(t.endsWith("/worker-r1 (worker-nvidia)"), `title does not end with suffix: ${t}`);
  assert.ok(t.includes("…"), `title should contain the truncation ellipsis: ${t}`);
  assert.ok(t.startsWith("s"), `title should start with the stream: ${t}`);
});

test("defaultTitle: non-matching basename → basename as label", () => {
  const dir = tmp();
  withTicket(dir, "t1");
  const out = path.join(dir, "anything-else.md");
  const t = defaultTitle({ stream: "s", out, agent: "worker", dir });
  assert.equal(t, "s/t1/anything-else (worker)");
});

// ------------------------------------------------------------ integration: --title passed to opencode

function streamHome(name = "single-orchestrator") {
  const h = tmp();
  const sd = path.join(h, ".config", "orchestrator", "streams");
  fs.mkdirSync(sd, { recursive: true });
  fs.writeFileSync(path.join(sd, `${name}.json`), JSON.stringify({ name, repo: "", plan: "", status: "active", next: "x", done: "", waiting: "", written_at: new Date().toISOString(), written_by: "", consumed_at: null, done_at: null }));
  return h;
}

test("integration: --title passed verbatim to opencode run", () => {
  const dir = tmp();
  fs.mkdirSync(dir, { recursive: true });
  const prompt = path.join(dir, "mandate.md");
  fs.writeFileSync(prompt, "Review the diff.");
  const argsFile = path.join(dir, "args.json");
  const r = spawnSync(process.execPath, [BIN, "--agent", "critic", "--dir", dir, "--prompt", prompt, "--out", path.join(dir, "out", "findings-r1.md"), "--title", "x"], {
    env: { ...process.env, OPENCODE_BIN: FAKE, ORCH_NO_PROCTREE: "1", ORCH_HOME: dir, FAKE_OC_ARGS_FILE: argsFile },
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(r.status, 0, r.stderr);
  const argv = JSON.parse(fs.readFileSync(argsFile, "utf8")).argv;
  assert.ok(argv.includes("--title"), "args must contain --title: " + argv.join(" "));
  assert.ok(argv.includes("x"), "args must contain the title value: " + argv.join(" "));
});

test("integration: --stream title uses defaultTitle and is passed to opencode", () => {
  const h = streamHome();
  const dir = path.join(h, "run");
  fs.mkdirSync(dir, { recursive: true });
  withTicket(dir, "t1");
  const prompt = path.join(dir, "mandate.md");
  fs.writeFileSync(prompt, "Review the diff.");
  const out = path.join(dir, "worker-r3.md");
  const argsFile = path.join(dir, "args.json");
  const r = spawnSync(process.execPath, [BIN, "--agent", "worker-nvidia", "--stream", "single-orchestrator", "--dir", h, "--prompt", prompt, "--out", out], {
    env: { ...process.env, OPENCODE_BIN: FAKE, ORCH_NO_PROCTREE: "1", ORCH_HOME: h, FAKE_OC_ARGS_FILE: argsFile },
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(r.status, 0, r.stderr);
  const argv = JSON.parse(fs.readFileSync(argsFile, "utf8")).argv;
  const ti = argv.indexOf("--title");
  assert.ok(ti >= 0, "args must contain --title: " + argv.join(" "));
  assert.equal(argv[ti + 1], "single-orchestrator/t1/worker-r3 (worker-nvidia)", "title must be stream/ticket/label (agent): " + argv.join(" "));
});

test("integration: without --stream title is orch <agent> <dir basename>", () => {
  const dir = tmp();
  fs.mkdirSync(dir, { recursive: true });
  const prompt = path.join(dir, "mandate.md");
  fs.writeFileSync(prompt, "Review the diff.");
  const out = path.join(dir, "out", "worker-r1.md");
  const argsFile = path.join(dir, "args.json");
  const r = spawnSync(process.execPath, [BIN, "--agent", "critic", "--dir", dir, "--prompt", prompt, "--out", out], {
    env: { ...process.env, OPENCODE_BIN: FAKE, ORCH_NO_PROCTREE: "1", ORCH_HOME: dir, FAKE_OC_ARGS_FILE: argsFile },
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(r.status, 0, r.stderr);
  const argv = JSON.parse(fs.readFileSync(argsFile, "utf8")).argv;
  const ti = argv.indexOf("--title");
  assert.ok(ti >= 0, "args must contain --title: " + argv.join(" "));
  assert.equal(argv[ti + 1], `orch critic ${path.basename(dir)}`, "title must be orch <agent> <dir basename>: " + argv.join(" "));
});
