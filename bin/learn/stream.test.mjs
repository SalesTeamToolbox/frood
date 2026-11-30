// bin/learn/stream.mjs unit tests — synthetic fixture streams dir only
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { readStreamState, readStreamEvents, readStreamHandoffs, events } from "./stream.mjs";

function makeTmpHome() {
  return mkdtempSync(path.join(tmpdir(), "learn-stream-test-"));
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

test("stream readers (moved bodies)", () => {
  const home = makeTmpHome();
  try {
    const got = withEnv("HOME", home, () => {
      const dir = path.join(home, ".config", "orchestrator", "streams");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "fx.json"), JSON.stringify({ name: "fx", status: "active" }), "utf8");
      writeEvents(home, "fx", [
        JSON.stringify({ key: "run:fx/r1:queued", kind: "queued", at: "2026-01-01T00:01:00Z", session: "ses_1", run: "fx/r1", out: "/o/fx/r1.md" }),
        JSON.stringify({ key: "run:fx/r1:done", kind: "run-done", at: "2026-01-01T00:02:00Z", session: "ses_1", outcome: "done", exit: 0, agent: "worker", run: "fx/r1", out: "/o/fx/r1.md" }),
      ]);
      return {
        state: readStreamState("fx"),
        events: readStreamEvents("fx"),
        handoffs: readStreamHandoffs("fx"),
        missingState: readStreamState("nope"),
        missingEvents: readStreamEvents("nope"),
      };
    });
    assert.equal(got.state.name, "fx");
    assert.equal(got.events.length, 2);
    assert.equal(got.handoffs.status, "active");
    assert.equal(got.missingState, null);
    assert.deepEqual(got.missingEvents, []);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("stream events() maps every kind and skips unmapped", () => {
  const home = makeTmpHome();
  try {
    const p = writeEvents(home, "fx", [
      "{bad json",
      JSON.stringify({ key: "claim:fx:ses_a", event: "claim", session: "ses_a", by: "cc", at: "2026-01-01T00:01:00Z" }),
      JSON.stringify({ key: "release:fx:ses_a", event: "release", session: "ses_a", at: "2026-01-01T00:02:00Z" }),
      JSON.stringify({ key: "child:fx:sess_b", event: "child", session: "sess_b", role: "nested", at: "2026-01-01T00:03:00Z" }),
      JSON.stringify({ key: "run:fx/r1:queued", kind: "queued", at: "2026-01-01T00:04:00Z", session: "ses_1", run: "fx/r1" }),
      JSON.stringify({ key: "run:fx/r1:done", kind: "run-done", at: "2026-01-01T00:05:00Z", session: "ses_1", outcome: "timeout", exit: 1, agent: "worker", run: "fx/r1", out: "/o/fx/r1.md" }),
      JSON.stringify({ key: "run:fx/r1:dead", kind: "run-dead", at: "2026-01-01T00:06:00Z", run: "fx/r1", out: "/o/fx/r1.md" }),
      JSON.stringify({ kind: "weird", at: "2026-01-01T00:07:00Z" }), // unmapped -> skipped
    ]);
    const before = fs.statSync(p).mtimeMs;
    const rows = withEnv("HOME", home, () => Array.from(events()));
    assert.deepEqual(rows.map((r) => r.kind), ["claim", "release", "child", "run_start", "run_done", "run_dead"]);
    assert.equal(rows[0].source, "stream");
    assert.equal(rows[0].harness, "desk");
    assert.equal(rows[0].stream, "fx");
    assert.equal(rows[0].ref.file, p);
    assert.equal(rows[0].ref.line, 2); // line 1 is bad json
    assert.deepEqual(rows[4].data, { outcome: "timeout", exit: 1, agent: "worker", session: "ses_1", run: "fx/r1" });
    assert.equal(rows[5].session, null);
    // read-only: fixture mtime untouched
    assert.equal(fs.statSync(p).mtimeMs, before);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("stream events() window filter and multi-stream", () => {
  const home = makeTmpHome();
  try {
    writeEvents(home, "a", [
      JSON.stringify({ key: "run:a/r1:done", kind: "run-done", at: "2026-01-01T00:01:00Z", outcome: "done", exit: 0, agent: "w" }),
    ]);
    writeEvents(home, "b", [
      JSON.stringify({ key: "run:b/r1:done", kind: "run-done", at: "2026-01-01T00:05:00Z", outcome: "done", exit: 0, agent: "w" }),
    ]);
    const rows = withEnv("HOME", home, () => Array.from(events()));
    assert.deepEqual(rows.map((r) => r.stream), ["a", "b"]);
    const mid = withEnv("HOME", home, () => Array.from(events({ since: new Date("2026-01-01T00:02:00Z").getTime(), until: new Date("2026-01-01T00:06:00Z").getTime() })));
    assert.deepEqual(mid.map((r) => r.stream), ["b"]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("stream events() binds orchRoot at call time, not at first next()", () => {
  const a = makeTmpHome();
  const b = makeTmpHome();
  try {
    writeEvents(a, "fx", [
      JSON.stringify({ key: "run:fx/r1:queued", kind: "queued", at: "2026-01-01T00:01:00Z", session: "ses_1", run: "fx/r1" }),
    ]);
    writeEvents(b, "fx", [
      JSON.stringify({ key: "run:fx/r2:queued", kind: "queued", at: "2026-01-01T00:02:00Z", session: "ses_2", run: "fx/r2" }),
    ]);
    let iter;
    withEnv("HOME", a, () => { iter = events(); });
    const rows = withEnv("HOME", b, () => Array.from(iter));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].session, "ses_1");
    assert.equal(rows[0].stream, "fx");
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});

test("stream events() skips a file before opening it (skip predicate)", () => {
  const home = makeTmpHome();
  try {
    const p = writeEvents(home, "fx", [
      JSON.stringify({ key: "run:fx/r1:queued", kind: "queued", at: "2026-01-01T00:01:00Z", session: "ses_1", run: "fx/r1" }),
    ]);
    const opened = [];
    const realReadFileSync = fs.readFileSync;
    fs.readFileSync = function (file) {
      opened.push(String(file));
      return realReadFileSync.apply(this, arguments);
    };
    try {
      const rows = withEnv("HOME", home, () => Array.from(events({ skip: (path) => path === p })));
      assert.deepEqual(rows, []);
      assert.ok(!opened.includes(p), `skipped file was opened: ${opened.join(",")}`);
    } finally { fs.readFileSync = realReadFileSync; }
  } finally { rmSync(home, { recursive: true, force: true }); }
});
