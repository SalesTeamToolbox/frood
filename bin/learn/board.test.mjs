// bin/learn/board.mjs unit tests — synthetic fixture repos only
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { streamBoardIntegrityFindings, events } from "./board.mjs";

function makeTmpHome() {
  return mkdtempSync(path.join(tmpdir(), "learn-board-test-"));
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

function writeTicket(repo, ticketId, history) {
  const dir = path.join(repo, ".opencode", "board", "tickets");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${ticketId}.json`), JSON.stringify({ schema: 1, id: ticketId, stage: "done", history }), "utf8");
}

test("board events() emits board_step rows per repo", () => {
  const home = makeTmpHome();
  try {
    const repoA = path.join(home, "repo-a");
    const repoB = path.join(home, "repo-b");
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    writeTicket(repoA, "t1", [
      { id: "h1", at: "2026-01-01T00:01:00Z", cmd: "claim", from: "queued", to: "working", by: "by_a" },
      { id: "h2", at: "2026-01-01T00:02:00Z", cmd: "round", from: "working", to: "review", by: "by_b" },
    ]);
    writeTicket(repoB, "t2", [
      { id: "h3", at: "2026-01-01T00:03:00Z", cmd: "claim", from: "queued", to: "working", by: "by_c" },
    ]);
    // bad history entry skipped
    fs.writeFileSync(path.join(repoB, ".opencode", "board", "tickets", "bad.json"), JSON.stringify({ history: ["not an object"] }), "utf8");
    const rows = withEnv("HOME", home, () => Array.from(events({ repos: [repoA, repoB] })));
    assert.equal(rows.length, 3);
    assert.deepEqual(rows[0], {
      at: "2026-01-01T00:01:00.000Z",
      source: "board",
      session: "by_a",
      harness: "train",
      repo: repoA,
      stream: null,
      kind: "board_step",
      data: { id: "h1", cmd: "claim", from: "queued", to: "working" },
      ref: { file: path.join(repoA, ".opencode", "board", "tickets", "t1.json"), path: "history[0]" },
    });
    assert.equal(rows[1].data.id, "h2");
    assert.equal(rows[2].ref.path, "history[0]");
    assert.equal(rows[2].repo, repoB);
    // default repos -> nothing
    assert.deepEqual(Array.from(withEnv("HOME", home, () => events())), []);
    // missing repo dir -> nothing, no throw
    assert.deepEqual(Array.from(withEnv("HOME", home, () => events({ repos: [path.join(home, "nope")] }))), []);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("board events() window filter", () => {
  const home = makeTmpHome();
  try {
    const repo = path.join(home, "repo");
    fs.mkdirSync(repo, { recursive: true });
    writeTicket(repo, "t1", [
      { at: "2026-01-01T00:01:00Z", cmd: "claim", from: "q", to: "w", by: "b1" },
      { at: "2026-01-01T00:05:00Z", cmd: "round", from: "w", to: "r", by: "b2" },
    ]);
    const mid = Array.from(withEnv("HOME", home, () => events({ repos: [repo], since: new Date("2026-01-01T00:02:00Z").getTime(), until: new Date("2026-01-01T00:06:00Z").getTime() })));
    assert.deepEqual(mid.map((r) => r.data.cmd), ["round"]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("board events() skips a ticket file before opening it (skip predicate)", () => {
  const home = makeTmpHome();
  try {
    const repo = path.join(home, "repo");
    fs.mkdirSync(repo, { recursive: true });
    writeTicket(repo, "t1", [{ id: "h1", at: "2026-01-01T00:01:00Z", cmd: "claim", from: "q", to: "w", by: "b1" }]);
    const p = path.join(repo, ".opencode", "board", "tickets", "t1.json");
    const opened = [];
    const realReadFileSync = fs.readFileSync;
    fs.readFileSync = function (file) {
      opened.push(String(file));
      return realReadFileSync.apply(this, arguments);
    };
    try {
      const rows = withEnv("HOME", home, () => Array.from(events({ repos: [repo], skip: (path) => path === p })));
      assert.deepEqual(rows, []);
      assert.ok(!opened.includes(p), `skipped ticket was opened: ${opened.join(",")}`);
    } finally { fs.readFileSync = realReadFileSync; }
  } finally { rmSync(home, { recursive: true, force: true }); }
});
