// bin/learn/cc.mjs unit tests — synthetic fixtures in tmp dirs only
// (no real transcript, home path, name or id; this repo is public).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  claudeProjectsDir,
  readClaudeCodeJSONL,
  readClaudeCodeSubagents,
  desktopSessionsDir,
  desktopMetaString,
  resolveDesktopSessionId,
  resolveDesktopSessionTitle,
  findClaudeCodeNestedSession,
  findClaudeCodeTranscript,
  events,
  CHILD_ROLES,
} from "./cc.mjs";
import { isoToMs } from "./util.mjs";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function makeTmpHome() {
  return mkdtempSync(path.join(tmpdir(), "learn-cc-test-"));
}

function writeJsonl(dir, name, lines) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, lines.join("\n") + "\n", "utf8");
  return p;
}

function withEnv(key, value, fn) {
  const prev = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
}

// ---------------------------------------------------------------------------
// isoToMs (moved from bin/frood-learn.mjs:1591)
// ---------------------------------------------------------------------------

test("isoToMs converts ISO strings and returns null for bad input", () => {
  const ms = Date.UTC(2026, 0, 1, 0, 0, 0);
  assert.equal(isoToMs("2026-01-01T00:00:00.000Z"), ms);
  assert.equal(isoToMs("2026-01-01T00:00:00Z"), ms);
  assert.equal(isoToMs(""), null);
  assert.equal(isoToMs(null), null);
  assert.equal(isoToMs("not-a-date"), null);
});

// ---------------------------------------------------------------------------
// readClaudeCodeJSONL
// ---------------------------------------------------------------------------

test("readClaudeCodeJSONL parses assistant/user/custom-title lines", () => {
  const dir = makeTmpHome();
  const file = writeJsonl(dir, "sess_abc.jsonl", [
    JSON.stringify({ type: "custom-title", customTitle: "My Session", sessionId: "sess_abc" }),
    JSON.stringify({
      type: "assistant",
      message: { model: "claude-sonnet", content: [{ type: "text", text: "hello" }] },
      timestamp: "2026-01-01T00:01:00Z",
      sessionId: "sess_abc",
    }),
    JSON.stringify({
      type: "user",
      message: { content: [{ type: "text", text: "owner prompt" }] },
      timestamp: "2026-01-01T00:02:00Z",
      sessionId: "sess_abc",
    }),
    "{bad json",
    JSON.stringify({ type: "attachment", timestamp: "2026-01-01T00:03:00Z" }),
  ]);
  const parsed = readClaudeCodeJSONL(file);
  assert.ok(parsed);
  assert.equal(parsed.id, "sess_abc");
  assert.equal(parsed.title, "My Session");
  assert.equal(parsed.agentTurns, 1);
  assert.equal(parsed.messages.length, 2);
  assert.equal(parsed.messages[0].type, "assistant");
  assert.equal(parsed.messages[1].type, "user");
  assert.equal(parsed.messages[1].data.text, "owner prompt");
  assert.equal(parsed.denials.length, 0);
  rmSync(dir, { recursive: true, force: true });
});

test("readClaudeCodeJSONL detects denials and uses agentId with preferAgentId", () => {
  const dir = makeTmpHome();
  const file = writeJsonl(dir, "agent-xyz.jsonl", [
    JSON.stringify({
      type: "assistant",
      message: { model: "m", content: [{ type: "tool_use", name: "Bash", input: { command: "rm -rf /" }, id: "tu_1" }] },
      timestamp: "2026-01-01T00:01:00Z",
      sessionId: "parent-sess",
      agentId: "agent-xyz",
    }),
    JSON.stringify({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "tu_1", is_error: true, content: "Permission for this action was denied\nReason: [too dangerous]" }] },
      timestamp: "2026-01-01T00:02:00Z",
      sessionId: "parent-sess",
      agentId: "agent-xyz",
    }),
  ]);
  const parsed = readClaudeCodeJSONL(file, { preferAgentId: true });
  assert.equal(parsed.id, "agent-xyz");
  assert.equal(parsed.agentId, "agent-xyz");
  assert.equal(parsed.denials.length, 1);
  assert.equal(parsed.denials[0].tool, "Bash");
  assert.equal(parsed.denials[0].reason, "too dangerous");
  rmSync(dir, { recursive: true, force: true });
});

test("readClaudeCodeJSONL returns null for a missing file", () => {
  assert.equal(readClaudeCodeJSONL("/no/such/file.jsonl"), null);
});

// ---------------------------------------------------------------------------
// readClaudeCodeSubagents (lazy HOME via claudeProjectsDir)
// ---------------------------------------------------------------------------

test("readClaudeCodeSubagents collects agent-*.jsonl in sorted order", () => {
  const home = makeTmpHome();
  const projectsDir = path.join(home, ".claude", "projects");
  const subDir = path.join(projectsDir, "proj-slug", "sess-1", "subagents");
  fs.mkdirSync(subDir, { recursive: true });
  writeJsonl(subDir, "agent-b.jsonl", [
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "b" }] }, timestamp: "2026-01-01T00:01:00Z", sessionId: "sess-1", agentId: "agent-b" }),
  ]);
  writeJsonl(subDir, "agent-a.jsonl", [
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "a" }] }, timestamp: "2026-01-01T00:01:00Z", sessionId: "sess-1", agentId: "agent-a" }),
  ]);
  const out = withEnv("HOME", home, () => readClaudeCodeSubagents("sess-1"));
  assert.equal(out.length, 2);
  assert.equal(out[0].session, "agent-a");
  assert.equal(out[1].session, "agent-b");
  assert.equal(out[0].role, "subagent");
  rmSync(home, { recursive: true, force: true });
});

test("readClaudeCodeSubagents maps role from agent-<id>.meta.json", () => {
  const home = makeTmpHome();
  const subDir = path.join(home, ".claude", "projects", "p", "sess-1", "subagents");
  fs.mkdirSync(subDir, { recursive: true });
  writeJsonl(subDir, "agent-critic.jsonl", [
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "c" }] }, timestamp: "2026-01-01T00:01:00Z", sessionId: "sess-1", agentId: "agent-critic" }),
  ]);
  fs.writeFileSync(path.join(subDir, "agent-critic.meta.json"), JSON.stringify({ agentType: "Critic", model: "m" }), "utf8");
  const out = withEnv("HOME", home, () => readClaudeCodeSubagents("sess-1"));
  assert.equal(out[0].role, "critic");
  assert.equal(out[0].model, "m");
  rmSync(home, { recursive: true, force: true });
});

test("readClaudeCodeSubagents yields nothing when projects dir is missing", () => {
  const home = makeTmpHome();
  // no .claude/projects at all
  const out = withEnv("HOME", home, () => readClaudeCodeSubagents("sess-1"));
  assert.deepEqual(out, []);
  rmSync(home, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// desktopSessionsDir (lazy; env override proves lazy resolution)
// ---------------------------------------------------------------------------

test("desktopSessionsDir returns CLAUDE_DESKTOP_SESSIONS_DIR when set", () => {
  const dir = makeTmpHome();
  const got = withEnv("CLAUDE_DESKTOP_SESSIONS_DIR", dir, () => desktopSessionsDir());
  assert.equal(got, dir);
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// desktopMetaString / resolveDesktopSessionId / resolveDesktopSessionTitle
// ---------------------------------------------------------------------------

function makeDesktopDir(root, files) {
  // files: [{account, org, localId, json}]
  for (const f of files) {
    const d = path.join(root, f.account, f.org);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, `${f.localId}.json`), JSON.stringify(f.json), "utf8");
  }
}

test("resolveDesktopSessionId skips an invalid cliSessionId in the first org file and returns the valid one from the second", () => {
  const root = makeTmpHome();
  // org "a" has an invalid cliSessionId (too short / bad chars), org "b" has a valid one
  makeDesktopDir(root, [
    { account: "acct", org: "a", localId: "local_xyz", json: { cliSessionId: "!!bad!!", title: "T1" } },
    { account: "acct", org: "b", localId: "local_xyz", json: { cliSessionId: "abc123-def", title: "T2" } },
  ]);
  const id = withEnv("CLAUDE_DESKTOP_SESSIONS_DIR", root, () => resolveDesktopSessionId("local_xyz"));
  assert.equal(id, "abc123-def");
  rmSync(root, { recursive: true, force: true });
});

test("resolveDesktopSessionId returns null when no file validates", () => {
  const root = makeTmpHome();
  makeDesktopDir(root, [
    { account: "acct", org: "a", localId: "local_xyz", json: { cliSessionId: "" } },
  ]);
  const id = withEnv("CLAUDE_DESKTOP_SESSIONS_DIR", root, () => resolveDesktopSessionId("local_xyz"));
  assert.equal(id, null);
  rmSync(root, { recursive: true, force: true });
});

test("resolveDesktopSessionId returns null for a malformed localId", () => {
  assert.equal(resolveDesktopSessionId("not-local"), null);
  assert.equal(resolveDesktopSessionId("local_"), null);
});

test("resolveDesktopSessionTitle returns the title or null", () => {
  const root = makeTmpHome();
  makeDesktopDir(root, [
    { account: "acct", org: "a", localId: "local_xyz", json: { title: "Session Title" } },
  ]);
  const t = withEnv("CLAUDE_DESKTOP_SESSIONS_DIR", root, () => resolveDesktopSessionTitle("local_xyz"));
  assert.equal(t, "Session Title");
  const missing = withEnv("CLAUDE_DESKTOP_SESSIONS_DIR", root, () => resolveDesktopSessionTitle("local_nope"));
  assert.equal(missing, null);
  rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// findClaudeCodeTranscript / findClaudeCodeNestedSession
// ---------------------------------------------------------------------------

test("findClaudeCodeTranscript finds <project>/<id>.jsonl under projects dir", () => {
  const home = makeTmpHome();
  const projectsDir = path.join(home, ".claude", "projects");
  const projDir = path.join(projectsDir, "my-repo");
  fs.mkdirSync(projDir, { recursive: true });
  writeJsonl(projDir, "sess-1.jsonl", [JSON.stringify({ type: "assistant", message: { content: [] }, timestamp: "2026-01-01T00:01:00Z", sessionId: "sess-1" })]);
  const found = withEnv("HOME", home, () => findClaudeCodeTranscript("sess-1"));
  assert.equal(found, path.join(projDir, "sess-1.jsonl"));
  assert.equal(withEnv("HOME", home, () => findClaudeCodeTranscript("nope")), null);
  rmSync(home, { recursive: true, force: true });
});

test("findClaudeCodeNestedSession maps local_ through resolveDesktopSessionId", () => {
  const home = makeTmpHome();
  const root = makeTmpHome();
  const projectsDir = path.join(home, ".claude", "projects");
  const projDir = path.join(projectsDir, "my-repo");
  fs.mkdirSync(projDir, { recursive: true });
  writeJsonl(projDir, "cli-123.jsonl", [JSON.stringify({ type: "assistant", message: { content: [] }, timestamp: "2026-01-01T00:01:00Z", sessionId: "cli-123" })]);
  makeDesktopDir(root, [{ account: "acct", org: "a", localId: "local_99", json: { cliSessionId: "cli-123" } }]);
  const found = withEnv("HOME", home, () =>
    withEnv("CLAUDE_DESKTOP_SESSIONS_DIR", root, () => findClaudeCodeNestedSession("local_99"))
  );
  assert.equal(found, path.join(projDir, "cli-123.jsonl"));
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// events()
// ---------------------------------------------------------------------------

function ccLine(ts, type, sessionId, agentId, cwd, message) {
  return JSON.stringify({ type, timestamp: ts, sessionId, agentId, cwd, message });
}

test("events() emits every kind: prompt, tool_call, peer_*, tool_denied, title", () => {
  const home = makeTmpHome();
  const projectsDir = path.join(home, ".claude", "projects");
  const projDir = path.join(projectsDir, "my-repo");
  fs.mkdirSync(projDir, { recursive: true });
  const file = path.join(projDir, "sess-1.jsonl");
  fs.writeFileSync(
    file,
    [
      JSON.stringify({ type: "custom-title", customTitle: "S", sessionId: "sess-1", cwd: "/repo" }),
      ccLine("2026-01-01T00:01:00Z", "user", "sess-1", null, "/repo", { content: [{ type: "text", text: "do it" }] }),
      ccLine("2026-01-01T00:02:00Z", "assistant", "sess-1", null, "/repo", {
        content: [
          { type: "tool_use", name: "Write", id: "tu_w", input: {} },
          { type: "tool_use", name: "peer_send", id: "tu_p", input: {} },
          { type: "tool_use", name: "peer_inbox", id: "tu_i", input: {} },
          { type: "tool_use", name: "peer_ack", id: "tu_a", input: {} },
          { type: "tool_use", name: "Bash", id: "tu_b", input: {} },
        ],
      }),
      ccLine("2026-01-01T00:03:00Z", "user", "sess-1", null, "/repo", {
        content: [{ type: "tool_result", tool_use_id: "tu_w", is_error: true, content: "Permission for this action was denied" }],
      }),
    ].join("\n") + "\n",
    "utf8",
  );
  const rows = Array.from(withEnv("HOME", home, () => events()));
  const kinds = rows.map((r) => r.kind);
  assert.deepEqual(kinds, ["title", "prompt", "tool_call", "peer_send", "peer_inbox", "peer_ack", "tool_call", "tool_denied"]);
  // ref.line is 1-based
  assert.equal(rows.find((r) => r.kind === "prompt").ref.line, 2);
  assert.equal(rows.find((r) => r.kind === "tool_denied").ref.line, 4);
  // data never carries text/inputs
  assert.deepEqual(rows.find((r) => r.kind === "prompt").data, {});
  const call = rows.find((r) => r.kind === "tool_call" && r.data.name === "Write");
  assert.deepEqual(call.data, { name: "Write", id: "tu_w" });
  assert.equal(call.data.input, undefined);
  const peer = rows.find((r) => r.kind === "peer_send");
  assert.deepEqual(peer.data, { name: "peer_send", id: "tu_p" });
  const denied = rows.find((r) => r.kind === "tool_denied");
  assert.deepEqual(denied.data, { tool_use_id: "tu_w" });
  assert.equal(rows[0].source, "cc");
  assert.equal(rows[0].harness, "claude-code");
  assert.equal(rows[0].stream, null);
  assert.equal(rows[0].session, "sess-1");
  assert.equal(rows[0].repo, "/repo");
  rmSync(home, { recursive: true, force: true });
});

test("events() walks top-level then subagents in sorted path order", () => {
  const home = makeTmpHome();
  const projectsDir = path.join(home, ".claude", "projects");
  const projDir = path.join(projectsDir, "b-repo");
  fs.mkdirSync(projDir, { recursive: true });
  writeJsonl(projDir, "zeta.jsonl", [ccLine("2026-01-01T00:01:00Z", "user", "zeta", null, "/r", { content: [{ type: "text", text: "z" }] })]);
  const subDir = path.join(projDir, "sess-1", "subagents");
  fs.mkdirSync(subDir, { recursive: true });
  writeJsonl(subDir, "agent-mid.jsonl", [ccLine("2026-01-01T00:01:00Z", "user", "sess-1", "agent-mid", "/r", { content: [{ type: "text", text: "m" }] })]);
  writeJsonl(subDir, "agent-top.jsonl", [ccLine("2026-01-01T00:01:00Z", "user", "sess-1", "agent-top", "/r", { content: [{ type: "text", text: "t" }] })]);
  // second project sorts after b-repo? use a-repo to test cross-project sort
  const projDir2 = path.join(projectsDir, "a-repo");
  fs.mkdirSync(projDir2, { recursive: true });
  writeJsonl(projDir2, "alpha.jsonl", [ccLine("2026-01-01T00:01:00Z", "user", "alpha", null, "/r", { content: [{ type: "text", text: "a" }] })]);
  const rows = Array.from(withEnv("HOME", home, () => events()));
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map((r) => r.session), ["alpha", "agent-mid", "agent-top", "zeta"]);
  // subagent session = agentId
  assert.equal(rows[2].session, "agent-top");
  rmSync(home, { recursive: true, force: true });
});

test("events() skips a file whose mtime < since", () => {
  const home = makeTmpHome();
  const projectsDir = path.join(home, ".claude", "projects");
  const projDir = path.join(projectsDir, "repo");
  fs.mkdirSync(projDir, { recursive: true });
  const oldFile = path.join(projDir, "old.jsonl");
  fs.writeFileSync(oldFile, ccLine("2026-01-01T00:01:00Z", "user", "old", null, "/r", { content: [{ type: "text", text: "o" }] }) + "\n", "utf8");
  // set mtime far in the past
  const past = new Date("2020-01-01T00:00:00Z");
  fs.utimesSync(oldFile, past, past);
  const since = new Date("2026-01-01T00:00:00Z").getTime();
  const rows = Array.from(withEnv("HOME", home, () => events({ since })));
  assert.deepEqual(rows, []);
  rmSync(home, { recursive: true, force: true });
});

test("events() drops rows outside [since, until] and skips bad JSON / no-timestamp lines", () => {
  const home = makeTmpHome();
  const projectsDir = path.join(home, ".claude", "projects");
  const projDir = path.join(projectsDir, "repo");
  fs.mkdirSync(projDir, { recursive: true });
  const file = path.join(projDir, "sess-1.jsonl");
  fs.writeFileSync(
    file,
    [
      "{bad json",
      JSON.stringify({ type: "user", timestamp: "nope", sessionId: "sess-1", message: { content: [{ type: "text", text: "x" }] } }),
      ccLine("2026-01-01T00:00:30Z", "user", "sess-1", null, "/r", { content: [{ type: "text", text: "early" }] }),
      ccLine("2026-01-01T00:01:00Z", "user", "sess-1", null, "/r", { content: [{ type: "text", text: "mid" }] }),
      ccLine("2026-01-01T00:01:30Z", "user", "sess-1", null, "/r", { content: [{ type: "text", text: "late" }] }),
    ].join("\n") + "\n",
    "utf8",
  );
  const since = new Date("2026-01-01T00:00:45Z").getTime();
  const until = new Date("2026-01-01T00:01:15Z").getTime();
  const rows = Array.from(withEnv("HOME", home, () => events({ since, until })));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "prompt");
  assert.equal(rows[0].data.text, undefined);
  assert.equal(rows[0].ref.line, 4);
  rmSync(home, { recursive: true, force: true });
});

test("events() missing projectsDir yields nothing and never throws", () => {
  const home = makeTmpHome();
  // no .claude/projects
  const rows = Array.from(withEnv("HOME", home, () => events()));
  assert.deepEqual(rows, []);
  // explicit missing dir
  const rows2 = Array.from(events({ projectsDir: "/no/such/dir" }));
  assert.deepEqual(rows2, []);
  rmSync(home, { recursive: true, force: true });
});

test("events() custom-title resolves at from last-valid-earlier / first-valid-later / mtime", () => {
  const home = makeTmpHome();
  const projectsDir = path.join(home, ".claude", "projects");
  const projDir = path.join(projectsDir, "repo");
  fs.mkdirSync(projDir, { recursive: true });

  // A: valid timestamp earlier, title after it (no timestamp) -> last valid earlier.
  const aFile = path.join(projDir, "a.jsonl");
  fs.writeFileSync(
    aFile,
    [
      ccLine("2026-01-01T00:01:00Z", "user", "sess-a", null, "/r", { content: [{ type: "text", text: "p" }] }),
      JSON.stringify({ type: "custom-title", customTitle: "Title A", sessionId: "sess-a" }),
    ].join("\n") + "\n",
    "utf8",
  );

  // B: title first (no timestamp), valid timestamp later -> first valid later.
  const bFile = path.join(projDir, "b.jsonl");
  fs.writeFileSync(
    bFile,
    [
      JSON.stringify({ type: "custom-title", customTitle: "Title B", sessionId: "sess-b" }),
      ccLine("2026-01-01T00:02:00Z", "user", "sess-b", null, "/r", { content: [{ type: "text", text: "p" }] }),
    ].join("\n") + "\n",
    "utf8",
  );

  // C: no valid timestamp anywhere -> title at is the file mtime.
  const cFile = path.join(projDir, "c.jsonl");
  fs.writeFileSync(cFile, JSON.stringify({ type: "custom-title", customTitle: "Title C", sessionId: "sess-c" }) + "\n", "utf8");
  const mtime = new Date("2026-06-15T12:00:00Z");
  fs.utimesSync(cFile, mtime, mtime);

  const rows = Array.from(withEnv("HOME", home, () => events()));
  const byTitle = {};
  for (const r of rows) if (r.kind === "title") byTitle[r.data.title] = r;
  assert.equal(byTitle["Title A"].at, "2026-01-01T00:01:00.000Z");
  assert.equal(byTitle["Title B"].at, "2026-01-01T00:02:00.000Z");
  assert.equal(byTitle["Title C"].at, mtime.toISOString());
  // ref.line points at the title line (line 2 in each two-line file).
  assert.equal(byTitle["Title A"].ref.line, 2);
  assert.equal(byTitle["Title B"].ref.line, 1);
  rmSync(home, { recursive: true, force: true });
});

test("events() since/until filter applies to a custom-title row's resolved at", () => {
  const home = makeTmpHome();
  const projectsDir = path.join(home, ".claude", "projects");
  const projDir = path.join(projectsDir, "repo");
  fs.mkdirSync(projDir, { recursive: true });
  const file = path.join(projDir, "sess-1.jsonl");
  // Title T0 first (no ts) -> first valid later = 00:01.
  // User at 00:01 -> prompt at 00:01.
  // Title T1 after it (no ts) -> last valid earlier = 00:01.
  // User at 00:03 -> prompt at 00:03.
  fs.writeFileSync(
    file,
    [
      JSON.stringify({ type: "custom-title", customTitle: "T0", sessionId: "sess-1" }),
      ccLine("2026-01-01T00:01:00Z", "user", "sess-1", null, "/r", { content: [{ type: "text", text: "p1" }] }),
      JSON.stringify({ type: "custom-title", customTitle: "T1", sessionId: "sess-1" }),
      ccLine("2026-01-01T00:03:00Z", "user", "sess-1", null, "/r", { content: [{ type: "text", text: "p3" }] }),
    ].join("\n") + "\n",
    "utf8",
  );
  const since = new Date("2026-01-01T00:02:00Z").getTime();
  const onlyLate = Array.from(withEnv("HOME", home, () => events({ since })));
  assert.deepEqual(onlyLate.map((r) => r.kind), ["prompt"]);
  assert.equal(onlyLate[0].ref.line, 4);

  const until = new Date("2026-01-01T00:02:00Z").getTime();
  const onlyEarly = Array.from(withEnv("HOME", home, () => events({ until })));
  assert.deepEqual(onlyEarly.map((r) => r.kind), ["title", "prompt", "title"]);
  assert.equal(onlyEarly[0].data.title, "T0");
  assert.equal(onlyEarly[0].at, "2026-01-01T00:01:00.000Z");
  assert.equal(onlyEarly[1].kind, "prompt");
  assert.equal(onlyEarly[2].data.title, "T1");
  assert.equal(onlyEarly[2].at, "2026-01-01T00:01:00.000Z");
  // mtimes of the fixture source dir are untouched by a read-only sweep.
  const before = fs.statSync(file).mtimeMs;
  Array.from(withEnv("HOME", home, () => events({ since, until })));
  assert.equal(fs.statSync(file).mtimeMs, before);
  rmSync(home, { recursive: true, force: true });
});

test("events() since/until accept ISO string bounds (normalised via msBound)", () => {
  const home = makeTmpHome();
  const projectsDir = path.join(home, ".claude", "projects");
  const projDir = path.join(projectsDir, "repo");
  fs.mkdirSync(projDir, { recursive: true });
  const file = path.join(projDir, "sess-1.jsonl");
  fs.writeFileSync(
    file,
    [
      ccLine("2026-01-01T00:01:00Z", "user", "sess-1", null, "/r", { content: [{ type: "text", text: "early" }] }),
      ccLine("2026-01-01T00:02:00Z", "user", "sess-1", null, "/r", { content: [{ type: "text", text: "mid" }] }),
      ccLine("2026-01-01T00:03:00Z", "user", "sess-1", null, "/r", { content: [{ type: "text", text: "late" }] }),
    ].join("\n") + "\n",
    "utf8",
  );
  // ISO string bounds must filter the same as epoch-ms bounds.
  const isoRows = withEnv("HOME", home, () =>
    Array.from(events({ since: "2026-01-01T00:01:30Z", until: "2026-01-01T00:02:30Z" })),
  );
  assert.deepEqual(isoRows.map((r) => r.kind), ["prompt"]);
  assert.equal(isoRows.length, 1);
  assert.equal(isoRows[0].at, "2026-01-01T00:02:00.000Z");
  const msRows = withEnv("HOME", home, () =>
    Array.from(events({ since: new Date("2026-01-01T00:01:30Z").getTime(), until: new Date("2026-01-01T00:02:30Z").getTime() })),
  );
  assert.deepEqual(msRows.map((r) => r.at), isoRows.map((r) => r.at));
  rmSync(home, { recursive: true, force: true });
});

test("events() prompt from a plain-string user content (mirrors contentItems)", () => {
  const home = makeTmpHome();
  const projectsDir = path.join(home, ".claude", "projects");
  const projDir = path.join(projectsDir, "repo");
  fs.mkdirSync(projDir, { recursive: true });
  const file = path.join(projDir, "sess-1.jsonl");
  fs.writeFileSync(
    file,
    JSON.stringify({
      type: "user",
      timestamp: "2026-01-01T00:01:00Z",
      sessionId: "sess-1",
      cwd: "/r",
      message: { content: "a plain string prompt" },
    }) + "\n",
    "utf8",
  );
  const rows = Array.from(withEnv("HOME", home, () => events()));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "prompt");
  assert.equal(rows[0].session, "sess-1");
  assert.equal(rows[0].ref.line, 1);
  rmSync(home, { recursive: true, force: true });
});

test("desktopMetaString invalid localId returns null", () => {
  assert.equal(desktopMetaString("not-local", "title", () => true), null);
  assert.equal(desktopMetaString("local_", "title", () => true), null);
  assert.equal(desktopMetaString("", "title", () => true), null);
});

test("desktopMetaString walks past the first file that fails accept (title field)", () => {
  const root = makeTmpHome();
  makeDesktopDir(root, [
    { account: "acct", org: "a", localId: "local_xyz", json: { title: "" } },
    { account: "acct", org: "b", localId: "local_xyz", json: { title: "Real Title" } },
  ]);
  const t = withEnv("CLAUDE_DESKTOP_SESSIONS_DIR", root, () =>
    desktopMetaString("local_xyz", "title", (v) => v.trim() !== "")
  );
  assert.equal(t, "Real Title");
  rmSync(root, { recursive: true, force: true });
});

test("events() tool_denied agrees with readClaudeCodeJSONL denials (denial rule kept in step)", () => {
  const home = makeTmpHome();
  const projectsDir = path.join(home, ".claude", "projects");
  const projDir = path.join(projectsDir, "repo");
  fs.mkdirSync(projDir, { recursive: true });
  const file = path.join(projDir, "sess-1.jsonl");
  fs.writeFileSync(
    file,
    [
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "tool_use", name: "Bash", input: { command: "rm -rf /" }, id: "tu_1" }] },
        timestamp: "2026-01-01T00:01:00Z",
        sessionId: "sess-1",
        agentId: "agent-1",
      }),
      JSON.stringify({
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "tu_1", is_error: true, content: "Permission for this action was denied" }] },
        timestamp: "2026-01-01T00:02:00Z",
        sessionId: "sess-1",
        agentId: "agent-1",
      }),
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/x" }, id: "tu_2" }] },
        timestamp: "2026-01-01T00:03:00Z",
        sessionId: "sess-1",
        agentId: "agent-1",
      }),
      JSON.stringify({
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "tu_2", is_error: false, content: "ok" }] },
        timestamp: "2026-01-01T00:04:00Z",
        sessionId: "sess-1",
        agentId: "agent-1",
      }),
    ].join("\n") + "\n",
    "utf8",
  );
  const parsed = readClaudeCodeJSONL(file);
  assert.equal(parsed.denials.length, 1);
  assert.equal(parsed.denials[0].tool, "Bash");
  const rows = Array.from(withEnv("HOME", home, () => events()));
  const denied = rows.filter((r) => r.kind === "tool_denied");
  assert.equal(denied.length, 1);
  assert.equal(denied[0].data.tool_use_id, "tu_1");
  rmSync(home, { recursive: true, force: true });
});

test("events() empty options defaults to lazy claudeProjectsDir()", () => {
  const home = makeTmpHome();
  const projectsDir = path.join(home, ".claude", "projects");
  const projDir = path.join(projectsDir, "repo");
  fs.mkdirSync(projDir, { recursive: true });
  writeJsonl(projDir, "s.jsonl", [ccLine("2026-01-01T00:01:00Z", "user", "s", null, "/r", { content: [{ type: "text", text: "hi" }] })]);
  const rows = Array.from(withEnv("HOME", home, () => events()));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].session, "s");
  rmSync(home, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// CHILD_ROLES is defined in cc.mjs
// ---------------------------------------------------------------------------

test("CHILD_ROLES is exported from cc.mjs", () => {
  assert.ok(Array.isArray(CHILD_ROLES));
  assert.ok(CHILD_ROLES.includes("worker"));
  assert.ok(CHILD_ROLES.includes("critic"));
});
