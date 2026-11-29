// bin/learn/desk.mjs unit tests — synthetic fixture desk-daemon dir only
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { readDeskDaemonLogs, readStreamEscalations, events } from "./desk.mjs";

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
    const p = writeDesk(home, "escalations.jsonl", [
      "{bad",
      JSON.stringify({ at: "2026-01-01T00:01:00Z", stream: "fx", key: "k1", reason: "ESCALATE worker-timeout /x/a.md" }),
      JSON.stringify({ at: "2026-01-01T00:02:00Z", stream: "fx", key: "k2", reason: "RESOLVED k1 fixed it" }),
      JSON.stringify({ at: "2026-01-01T00:03:00Z", stream: "fx", key: "k3", reason: "verdict-failed /x/b.md" }),
      JSON.stringify({ at: "not-a-date", stream: "fx", key: "k4", reason: "ESCALATE z" }),
    ].join("\n") + "\n");
    const before = fs.statSync(p).mtimeMs;
    const rows = withEnv("HOME", home, () => Array.from(events()));
    assert.deepEqual(rows.map((r) => [r.kind, r.ref.line]), [["escalation", 2], ["resolve", 3], ["escalation", 4]]);
    assert.equal(rows[0].source, "desk");
    assert.equal(rows[0].harness, "desk");
    assert.equal(rows[0].stream, "fx");
    assert.deepEqual(rows[0].data, { key: "k1" });
    assert.equal(rows[0].session, null);
    assert.equal(rows[0].repo, null);
    assert.equal(rows[1].at, "2026-01-01T00:02:00.000Z");
    // read-only: fixture mtime untouched
    assert.equal(fs.statSync(p).mtimeMs, before);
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
