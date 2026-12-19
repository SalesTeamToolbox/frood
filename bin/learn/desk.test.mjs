// bin/learn/desk.mjs unit tests — synthetic fixture desk-daemon dir only
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { readDeskDaemonLogs, readStreamEscalations, events, readResolvedAckKeys } from "./desk.mjs";

function makeTmpHome() {
  return mkdtempSync(path.join(tmpdir(), "learn-desk-test-"));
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

function writeDesk(home, name, content) {
  const dir = path.join(home, ".config", "orchestrator", "desk-daemon");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), content, "utf8");
  return path.join(dir, name);
}

test("desk readers (moved bodies)", () => {
  const home = makeTmpHome();
  try {
    const log = writeDesk(home, "daemon.log", "t1 verdict-failed ticket-a\nt2 worker-timeout ticket-b\n\n");
    const esc = writeDesk(home, "escalations.jsonl", [
      JSON.stringify({ at: "2026-01-01T00:01:00Z", stream: "fx", key: "k1", reason: "ESCALATE x" }),
      JSON.stringify({ at: "2026-01-01T00:02:00Z", stream: "other", key: "k2", reason: "verdict-failed y" }),
    ].join("\n") + "\n");
    const got = withEnv("HOME", home, () => {
      return { logs: readDeskDaemonLogs(), fx: readStreamEscalations("fx"), nope: readStreamEscalations("nope") };
    });
    assert.deepEqual(got.logs, ["t1 verdict-failed ticket-a", "t2 worker-timeout ticket-b"]);
    assert.equal(got.fx.length, 1);
    assert.equal(got.fx[0].key, "k1");
    assert.deepEqual(got.nope, []);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("desk events() maps escalation/resolve, filters window, skips bad lines", () => {
  const home = makeTmpHome();
  try {
    const esc = writeDesk(home, "escalations.jsonl", [
      "{bad",
      JSON.stringify({ at: "2026-01-01T00:01:00Z", stream: "fx", key: "k1", reason: "ESCALATE worker-timeout /x/a.md" }),
      JSON.stringify({ at: "2026-01-01T00:03:00Z", stream: "fx", key: "k3", reason: "verdict-failed /x/b.md" }),
      JSON.stringify({ at: "not-a-date", stream: "fx", key: "k4", reason: "ESCALATE z" }),
    ].join("\n") + "\n");
    // Resolutions come from streams/<stem>.acks.jsonl lines with resolved: true.
    const streamsDir = path.join(home, ".config", "orchestrator", "streams");
    fs.mkdirSync(streamsDir, { recursive: true });
    const acks = path.join(streamsDir, "fx.acks.jsonl");
    fs.writeFileSync(acks, [
      JSON.stringify({ at: "2026-01-01T00:02:00Z", key: "k2", action: "", resolved: true }),
      "{bad",
    ].join("\n") + "\n");
    const beforeEsc = fs.statSync(esc).mtimeMs;
    const beforeAcks = fs.statSync(acks).mtimeMs;
    const rows = withEnv("HOME", home, () => Array.from(events()));
    // escalations first (file order), then acks files (sorted): k1, k3, then resolve k2.
    assert.deepEqual(rows.map((r) => [r.kind, r.data.key]), [["escalation", "k1"], ["escalation", "k3"], ["resolve", "k2"]]);
    assert.equal(rows[0].source, "desk");
    assert.equal(rows[0].harness, "desk");
    assert.equal(rows[0].stream, "fx");
    assert.deepEqual(rows[0].data, { key: "k1" });
    assert.equal(rows[0].session, null);
    assert.equal(rows[0].repo, null);
    assert.equal(rows[2].kind, "resolve");
    assert.equal(rows[2].stream, "fx");
    assert.equal(rows[2].at, "2026-01-01T00:02:00.000Z");
    // read-only: fixture mtimes untouched
    assert.equal(fs.statSync(esc).mtimeMs, beforeEsc);
    assert.equal(fs.statSync(acks).mtimeMs, beforeAcks);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("desk events() window filter", () => {
  const home = makeTmpHome();
  try {
    writeDesk(home, "escalations.jsonl", [
      JSON.stringify({ at: "2026-01-01T00:01:00Z", stream: "fx", key: "k1", reason: "ESCALATE x" }),
      JSON.stringify({ at: "2026-01-01T00:05:00Z", stream: "fx", key: "k2", reason: "ESCALATE y" }),
    ].join("\n") + "\n");
    const mid = withEnv("HOME", home, () => Array.from(events({ since: new Date("2026-01-01T00:02:00Z").getTime(), until: new Date("2026-01-01T00:06:00Z").getTime() })));
    assert.deepEqual(mid.map((r) => r.data.key), ["k2"]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("desk events() binds orchRoot at call time, not at first next()", () => {
  const a = makeTmpHome();
  const b = makeTmpHome();
  try {
    // Fixture escalation under a's desk-daemon dir only.
    writeDesk(a, "escalations.jsonl", [
      JSON.stringify({ at: "2026-01-01T00:01:00Z", stream: "fx", key: "from-a", reason: "ESCALATE x" }),
    ].join("\n") + "\n");
    writeDesk(b, "escalations.jsonl", [
      JSON.stringify({ at: "2026-01-01T00:02:00Z", stream: "fx", key: "from-b", reason: "ESCALATE y" }),
    ].join("\n") + "\n");
    // Call events() while HOME == a (binds orch to a), then switch HOME to b,
    // then iterate: must still read a's escalation.
    let iter;
    withEnv("HOME", a, () => { iter = events(); });
    const rows = withEnv("HOME", b, () => Array.from(iter));
    assert.deepEqual(rows.map((r) => r.data.key), ["from-a"]);
    assert.equal(rows[0].source, "desk");
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});

test("desk events() skips the escalations file before opening it (skip predicate)", () => {
  const home = makeTmpHome();
  try {
    const esc = writeDesk(home, "escalations.jsonl", [
      JSON.stringify({ at: "2026-01-01T00:01:00Z", stream: "fx", key: "k1", reason: "ESCALATE x" }),
    ].join("\n") + "\n");
    const opened = [];
    const realReadFileSync = fs.readFileSync;
    fs.readFileSync = function (file) {
      opened.push(String(file));
      return realReadFileSync.apply(this, arguments);
    };
    try {
      const rows = withEnv("HOME", home, () => Array.from(events({ skip: (path) => path === esc })));
      assert.deepEqual(rows, []);
      assert.ok(!opened.includes(esc), `skipped escalations was opened: ${opened.join(",")}`);
    } finally { fs.readFileSync = realReadFileSync; }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("desk events() skips only the escalations read: acks still run", () => {
  const home = makeTmpHome();
  try {
    const esc = writeDesk(home, "escalations.jsonl", [
      JSON.stringify({ at: "2026-01-01T00:01:00Z", stream: "fx", key: "k1", reason: "ESCALATE x" }),
    ].join("\n") + "\n");
    // Resolutions come from streams/<stem>.acks.jsonl lines with resolved: true.
    const streamsDir = path.join(home, ".config", "orchestrator", "streams");
    fs.mkdirSync(streamsDir, { recursive: true });
    const acks = path.join(streamsDir, "fx.acks.jsonl");
    fs.writeFileSync(acks, JSON.stringify({ at: "2026-01-01T00:02:00Z", key: "k2", resolved: true }) + "\n", "utf8");
    const opened = [];
    const realReadFileSync = fs.readFileSync;
    fs.readFileSync = function (file) {
      opened.push(String(file));
      return realReadFileSync.apply(this, arguments);
    };
    try {
      const rows = withEnv("HOME", home, () => Array.from(events({ skip: (p) => p === esc })));
      // Escalation suppressed, resolve from acks still yielded.
      assert.deepEqual(rows.map((r) => [r.kind, r.data.key]), [["resolve", "k2"]]);
      assert.equal(rows[0].source, "desk");
      assert.equal(rows[0].stream, "fx");
      assert.ok(!opened.includes(esc), `skipped escalations was opened: ${opened.join(",")}`);
      assert.ok(opened.includes(acks), `acks file was not opened: ${opened.join(",")}`);
    } finally { fs.readFileSync = realReadFileSync; }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("readResolvedAckKeys returns resolved keys only, ignores missing file", () => {
  const home = makeTmpHome();
  try {
    const streamsDir = path.join(home, ".config", "orchestrator", "streams");
    fs.mkdirSync(streamsDir, { recursive: true });
    const acks = path.join(streamsDir, "fx.acks.jsonl");
    fs.writeFileSync(acks, [
      JSON.stringify({ at: "2026-01-01T00:02:00Z", key: "k1", resolved: true }),
      JSON.stringify({ at: "2026-01-01T00:03:00Z", key: "k2", resolved: false }),
      JSON.stringify({ at: "2026-01-01T00:04:00Z", key: "k3", resolved: true }),
      "{bad",
    ].join("\n") + "\n", "utf8");
    const got = withEnv("HOME", home, () => readResolvedAckKeys("fx"));
    assert.deepEqual([...got].sort(), ["k1", "k3"]);
    // missing acks file -> empty set, no throw
    assert.deepEqual(withEnv("HOME", home, () => readResolvedAckKeys("nope")), new Set());
  } finally { rmSync(home, { recursive: true, force: true }); }
});
