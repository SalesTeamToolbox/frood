// bin/learn/receipts.mjs unit tests — synthetic fixture streams + receipts only
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { readWorkerReceipts, events } from "./receipts.mjs";

function makeTmpHome() {
  return mkdtempSync(path.join(tmpdir(), "learn-receipts-test-"));
}

function withEnv(key, value, fn) {
  const prev = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try { return fn(); } finally {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
}

function writeEvents(home, name, lines) {
  const dir = path.join(home, ".config", "orchestrator", "streams");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.events.jsonl`), lines.join("\n") + "\n", "utf8");
  return path.join(dir, `${name}.events.jsonl`);
}

test("readWorkerReceipts (moved body)", () => {
  const home = makeTmpHome();
  try {
    const out = path.join(home, "runs", "fx", "r1.md");
    const got = withEnv("HOME", home, () => {
      const dir = path.join(home, ".config", "orchestrator", "streams");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "fx.events.jsonl"), JSON.stringify({ key: "run:fx/r1:done", kind: "run-done", out }) + "\n", "utf8");
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(path.join(path.dirname(out), "worker-r1.md.receipt.json"), JSON.stringify({ tokens: { input: 100, output: 50 }, seconds: 42 }), "utf8");
      fs.writeFileSync(path.join(path.dirname(out), "other.txt"), "ignore", "utf8");
      return { got: readWorkerReceipts("fx"), nope: readWorkerReceipts("nope") };
    });
    assert.deepEqual(got.got, [{ tokens: { input: 100, output: 50 }, seconds: 42 }]);
    assert.deepEqual(got.nope, []);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("receipts events() yields run_done rows from receipts", () => {
  const home = makeTmpHome();
  try {
    const out1 = path.join(home, "runs", "fx", "r1.md");
    const out2 = path.join(home, "runs", "fx", "r2.md");
    const out3 = path.join(home, "runs", "fx", "r3.md");
    fs.mkdirSync(path.dirname(out1), { recursive: true });
    // stream is the events-file stem ("fx"), even when the key prefix ("gw-t4") differs.
    const p = writeEvents(home, "fx", [
      JSON.stringify({ key: "run:fx/r1:done", kind: "run-done", at: "2026-01-01T00:01:00Z", session: "ses_1", outcome: "done", exit: 0, agent: "worker", model: "m", run: "fx/r1", out: out1 }),
      JSON.stringify({ key: "run:gw-t4/r1:done", kind: "run-done", at: "2026-01-01T00:02:00Z", session: "ses_2", outcome: "timeout", exit: 1, agent: "critic", model: "m2", run: "gw-t4/r1", out: out2 }),
      JSON.stringify({ key: "run:fx/r3:done", kind: "run-done", at: "2026-01-01T00:03:00Z", session: "ses_3", outcome: "done", exit: 0, agent: "worker", run: "fx/r3", out: out3 }), // no receipt -> skipped
      JSON.stringify({ key: "run:fx/r4:done", kind: "run-done", at: "2026-01-01T00:04:00Z", session: "ses_4", outcome: "done", exit: 0, agent: "worker", model: "m", run: "fx/r4", out: path.join(home, "runs", "fx", "r4.md") }),
      "{bad json",
    ]);
    // r1: no harness anywhere -> harness null, ticket from key prefix "fx".
    fs.writeFileSync(`${out1}.receipt.json`, JSON.stringify({ agent: "worker", model: "m", exit: 0, verdict: "APPROVED", seconds: 42 }), "utf8");
    // r2: receipt carries harness "claude" -> remapped to "claude-code"; ticket "gw-t4" but stream stays "fx".
    fs.writeFileSync(`${out2}.receipt.json`, JSON.stringify({ agent: "critic", model: "m2", exit: 1, verdict: "CHANGES_REQUESTED", seconds: 9, harness: "claude" }), "utf8");
    // r4: receipt carries harness "cc-worker" -> also remapped to "claude-code".
    const out4 = path.join(home, "runs", "fx", "r4.md");
    fs.mkdirSync(path.dirname(out4), { recursive: true });
    fs.writeFileSync(`${out4}.receipt.json`, JSON.stringify({ agent: "worker", model: "m", exit: 0, verdict: "APPROVED", seconds: 5, harness: "cc-worker" }), "utf8");
    const rows = withEnv("HOME", home, () => Array.from(events()));
    assert.equal(rows.length, 3);
    assert.equal(rows[0].kind, "run_done");
    assert.equal(rows[0].source, "receipt");
    assert.equal(rows[0].harness, null); // no receipt.harness, no event.harness
    assert.equal(rows[0].stream, "fx"); // file stem, not key prefix
    assert.equal(rows[0].session, "ses_1");
    assert.deepEqual(rows[0].data, { agent: "worker", model: "m", exit: 0, verdict: "APPROVED", seconds: 42, ticket: "fx" });
    assert.equal(rows[0].ref.file, `${out1}.receipt.json`);
    assert.equal(rows[1].harness, "claude-code"); // receipt.harness wins ("claude" remapped to "claude-code")
    assert.equal(rows[1].stream, "fx"); // file stem, key prefix "gw-t4" only goes to data.ticket
    assert.equal(rows[1].session, "ses_2");
    assert.deepEqual(rows[1].data, { agent: "critic", model: "m2", exit: 1, verdict: "CHANGES_REQUESTED", seconds: 9, ticket: "gw-t4" });
    assert.equal(rows[1].ref.file, `${out2}.receipt.json`);
    assert.equal(rows[2].harness, "claude-code"); // "cc-worker" also remapped to "claude-code"
    assert.equal(rows[2].session, "ses_4");
    assert.equal(rows[2].data.ticket, "fx");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("receipts events() window filter and missing source", () => {
  const home = makeTmpHome();
  try {
    writeEvents(home, "fx", [
      JSON.stringify({ key: "run:fx/r1:done", kind: "run-done", at: "2026-01-01T00:01:00Z", out: "/runs/fx/r1" }),
      JSON.stringify({ key: "run:fx/r2:done", kind: "run-done", at: "2026-01-01T00:05:00Z", out: "/runs/fx/r2" }),
    ]);
    const run1 = path.join(home, "runs", "fx", "r1");
    fs.mkdirSync(run1, { recursive: true });
    fs.writeFileSync(`${run1}/worker-r1.md.receipt.json`, JSON.stringify({ seconds: 1 }), "utf8");
    const mid = withEnv("HOME", home, () => Array.from(events({ since: new Date("2026-01-01T00:02:00Z").getTime() })));
    assert.equal(mid.length, 0); // r2 has no receipt
    // missing streams dir -> nothing, no throw
    const gone = makeTmpHome();
    try { assert.deepEqual(withEnv("HOME", gone, () => Array.from(events())), []); }
    finally { rmSync(gone, { recursive: true, force: true }); }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("receipts events() skips an events file before opening it (skip predicate)", () => {
  const home = makeTmpHome();
  try {
    const out1 = path.join(home, "runs", "fx", "r1.md");
    fs.mkdirSync(path.dirname(out1), { recursive: true });
    const p = writeEvents(home, "fx", [
      JSON.stringify({ key: "run:fx/r1:done", kind: "run-done", at: "2026-01-01T00:01:00Z", session: "ses_1", out: out1 }),
    ]);
    fs.writeFileSync(`${out1}.receipt.json`, JSON.stringify({ seconds: 1 }), "utf8");
    const opened = [];
    const realReadFileSync = fs.readFileSync;
    fs.readFileSync = function (file) {
      opened.push(String(file));
      return realReadFileSync.apply(this, arguments);
    };
    try {
      const rows = withEnv("HOME", home, () => Array.from(events({ skip: (fp) => fp === p })));
      assert.deepEqual(rows, []);
      assert.ok(!opened.includes(p), `skipped events file was opened: ${opened.join(",")}`);
    } finally { fs.readFileSync = realReadFileSync; }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("receipts events() binds orchRoot at call time, not at first next()", () => {
  const a = makeTmpHome();
  const b = makeTmpHome();
  try {
    const outA = path.join(a, "runs", "fx", "r1.md");
    fs.mkdirSync(path.dirname(outA), { recursive: true });
    writeEvents(a, "fx", [
      JSON.stringify({ key: "run:fx/r1:done", kind: "run-done", at: "2026-01-01T00:01:00Z", session: "ses_a", out: outA }),
    ]);
    fs.writeFileSync(`${outA}.receipt.json`, JSON.stringify({ seconds: 1 }), "utf8");
    const outB = path.join(b, "runs", "fx", "r2.md");
    fs.mkdirSync(path.dirname(outB), { recursive: true });
    writeEvents(b, "fx", [
      JSON.stringify({ key: "run:fx/r2:done", kind: "run-done", at: "2026-01-01T00:02:00Z", session: "ses_b", out: outB }),
    ]);
    fs.writeFileSync(`${outB}.receipt.json`, JSON.stringify({ seconds: 2 }), "utf8");
    let iter;
    withEnv("HOME", a, () => { iter = events(); });
    const rows = withEnv("HOME", b, () => Array.from(iter));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].session, "ses_a");
    assert.equal(rows[0].data.seconds, 1);
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});
