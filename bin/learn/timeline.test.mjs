// bin/learn/timeline.mjs unit tests — synthetic fixtures only
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import path from "node:path";

import {
  normaliseAt,
  buildIdentity,
  desktopAliases,
  isExcluded,
  timeline,
} from "./timeline.mjs";
import { events as ccEvents } from "./cc.mjs";

function makeTmpHome() {
  return mkdtempSync(path.join(tmpdir(), "learn-timeline-test-"));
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

// ---------------------------------------------------------------------------
// normaliseAt
// ---------------------------------------------------------------------------

test("normaliseAt: unix ms number (>= 1e12)", () => {
  assert.equal(normaliseAt(1700000000000), "2023-11-14T22:13:20.000Z");
});

test("normaliseAt: unix s number (< 1e12)", () => {
  assert.equal(normaliseAt(1700000000), "2023-11-14T22:13:20.000Z");
});

test("normaliseAt: numeric string ms (>= 1e12)", () => {
  assert.equal(normaliseAt("1700000000000"), "2023-11-14T22:13:20.000Z");
});

test("normaliseAt: numeric string s (< 1e12)", () => {
  assert.equal(normaliseAt("1700000000"), "2023-11-14T22:13:20.000Z");
});

test("normaliseAt: sqlite time_created integer ms", () => {
  assert.equal(normaliseAt(1735424591000), new Date(1735424591000).toISOString());
});

test("normaliseAt: ISO string with Z", () => {
  assert.equal(normaliseAt("2026-11-27T09:03:11Z"), "2026-11-27T09:03:11.000Z");
});

test("normaliseAt: ISO string with local offset -05:00", () => {
  assert.equal(normaliseAt("2026-11-27T09:03:11-05:00"), "2026-11-27T14:03:11.000Z");
});

test("normaliseAt: ISO string with offset +0530 (no colon)", () => {
  assert.equal(normaliseAt("2026-11-27T09:03:11+0530"), "2026-11-27T03:33:11.000Z");
});

test("normaliseAt rejects offset-less datetime (TZ-dependent)", () => {
  assert.equal(normaliseAt("2026-11-27T09:03:11"), null);
});

test("normaliseAt rejects date-only string", () => {
  assert.equal(normaliseAt("2026-11-27"), null);
});

test("normaliseAt: garbage -> null", () => {
  assert.equal(normaliseAt(null), null);
  assert.equal(normaliseAt(undefined), null);
  assert.equal(normaliseAt("not-a-date"), null);
  assert.equal(normaliseAt(""), null);
  assert.equal(normaliseAt(NaN), null);
  assert.equal(normaliseAt(Infinity), null);
  assert.equal(normaliseAt({}), null);
});

// ---------------------------------------------------------------------------
// buildIdentity
// ---------------------------------------------------------------------------

test("buildIdentity: canonical = id for canonical sources, aliases resolve", () => {
  const iden = buildIdentity({
    peers: [{ session_id: "ses_abc", harness: "claude-code" }],
    desktopMeta: [{ localId: "local_1", cliSessionId: "cli_1", title: "T" }],
    streams: [{ held_session: "ses_def" }],
    boardSteps: [{ by: "ses_ghi" }],
  });
  assert.equal(iden.canonical("ses_abc"), "ses_abc");
  assert.equal(iden.canonical("ses_def"), "ses_def");
  assert.equal(iden.canonical("ses_ghi"), "ses_ghi");
  // desktop alias resolves to cliSessionId
  assert.equal(iden.canonical("local_1"), "cli_1");
});

test("buildIdentity: empty cliSessionId is no alias (alias stays own node, resolved:false)", () => {
  const iden = buildIdentity({
    desktopMeta: [{ localId: "local_2", cliSessionId: "", title: "T" }],
  });
  assert.equal(iden.canonical("local_2"), "local_2");
  const node = iden.nodes.get("local_2");
  assert.ok(node);
  assert.equal(node.resolved, false);
});

test("buildIdentity: null cliSessionId is no alias", () => {
  const iden = buildIdentity({
    desktopMeta: [{ localId: "local_3", cliSessionId: null, title: "T" }],
  });
  assert.equal(iden.canonical("local_3"), "local_3");
  assert.equal(iden.nodes.get("local_3").resolved, false);
});

test("buildIdentity: nodes Map contains canonical and alias nodes", () => {
  const iden = buildIdentity({
    peers: [{ session_id: "ses_abc" }],
    desktopMeta: [{ localId: "local_1", cliSessionId: "cli_1" }],
  });
  assert.ok(iden.nodes.has("ses_abc"));
  assert.ok(iden.nodes.has("local_1"));
  assert.ok(iden.nodes.has("cli_1"));
  assert.equal(iden.nodes.get("ses_abc").resolved, true);
  assert.equal(iden.nodes.get("local_1").resolved, false);
  assert.equal(iden.nodes.get("cli_1").resolved, true);
});

test("buildIdentity: empty inputs -> empty nodes, canonical = identity", () => {
  const iden = buildIdentity({});
  assert.equal(iden.nodes.size, 0);
  assert.equal(iden.canonical("anything"), "anything");
});

// ---------------------------------------------------------------------------
// desktopAliases
// ---------------------------------------------------------------------------

test("desktopAliases: lists local_*.json with cliSessionId and title", () => {
  const home = makeTmpHome();
  try {
    const sessionsDir = path.join(home, "sessions", "acme", "org");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionsDir, "local_uuid-1.json"),
      JSON.stringify({ cliSessionId: "cli_1", title: "Session One" }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(sessionsDir, "local_uuid-2.json"),
      JSON.stringify({ cliSessionId: "cli_2" }),
      "utf8",
    );
    fs.writeFileSync(path.join(sessionsDir, "not-local.json"), "{}", "utf8");
    const got = withEnv("CLAUDE_DESKTOP_SESSIONS_DIR", path.join(home, "sessions"), () =>
      desktopAliases(),
    );
    const byId = Object.fromEntries(got.map((d) => [d.localId, d]));
    assert.ok(byId["local_uuid-1"]);
    assert.equal(byId["local_uuid-1"].cliSessionId, "cli_1");
    assert.equal(byId["local_uuid-1"].title, "Session One");
    assert.equal(byId["local_uuid-2"].cliSessionId, "cli_2");
    assert.equal(byId["local_uuid-2"].title, null);
    assert.equal(got.length, 2);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("desktopAliases: missing sessions dir -> []", () => {
  const home = makeTmpHome();
  try { assert.deepEqual(withEnv("CLAUDE_DESKTOP_SESSIONS_DIR", home, () => desktopAliases()), []); }
  finally { rmSync(home, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// isExcluded
// ---------------------------------------------------------------------------

test("isExcluded: Vault and .vault", () => {
  const home = makeTmpHome();
  try {
    assert.ok(withEnv("HOME", home, () => isExcluded(path.join(home, "Vault", "secret"))));
    assert.ok(withEnv("HOME", home, () => isExcluded(path.join(home, "Vault"))));
    assert.ok(withEnv("HOME", home, () => isExcluded(path.join(home, ".vault", "img"))));
    assert.ok(!withEnv("HOME", home, () => isExcluded("/srv/demo-user/projects/frood")));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("isExcluded: scratch/tmp slugs unless includeScratch", () => {
  assert.ok(isExcluded("/srv/demo-user/.claude/projects/proj-tmp-1/session.jsonl"));
  assert.ok(isExcluded("/srv/demo-user/.claude/projects/proj/scratchpad/session.jsonl"));
  assert.ok(isExcluded("/tmp/something/session.jsonl"));
  assert.ok(!isExcluded("/srv/demo-user/.claude/projects/proj-tmp-1/session.jsonl", { includeScratch: true }));
  assert.ok(!isExcluded("/srv/demo-user/.claude/projects/real/session.jsonl"));
});

test("isExcluded: metaExclusions", () => {
  const home = makeTmpHome();
  try {
    const note = path.join(home, "Vault", "note.md");
    assert.ok(withEnv("HOME", home, () => isExcluded(note, { metaExclusions: [note] })));
    const other = path.join(home, "projects", "x.md");
    assert.ok(withEnv("HOME", home, () => isExcluded(other, { metaExclusions: [other], includeScratch: true })));
    assert.ok(!withEnv("HOME", home, () => isExcluded(other, { metaExclusions: [], includeScratch: true })));
  } finally { rmSync(home, { recursive: true, force: true }); }
  assert.equal(isExcluded(null), false);
  assert.equal(isExcluded(undefined), false);
  // {file} object form
  const th = makeTmpHome();
  try {
    assert.ok(withEnv("HOME", th, () => isExcluded({ file: path.join(th, "Vault", "n.md") })));
    assert.ok(!isExcluded({ file: "/opt/keep/n.md" }));
  } finally { rmSync(th, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// timeline
// ---------------------------------------------------------------------------

test("timeline: keeps all Event fields, normalises at, maps session, data.alias on remap", () => {
  const iden = buildIdentity({
    desktopMeta: [{ localId: "local_1", cliSessionId: "cli_1" }],
  });
  const gen = function* () {
    yield {
      at: "2026-11-27T09:03:11-05:00",
      source: "cc",
      session: "local_1",
      harness: "claude-code",
      repo: "/r",
      stream: null,
      kind: "prompt",
      data: { text: "hi" },
      ref: { file: "/a.jsonl", line: 7 },
    };
    yield {
      at: 1700000000,
      source: "oc",
      session: "ses_9",
      harness: "opencode",
      repo: null,
      stream: null,
      kind: "tool_call",
      data: { name: "bash" },
      ref: { file: "/b.jsonl", line: 3 },
    };
  };
  const rows = timeline({ sources: [gen], identity: iden });
  assert.equal(rows.length, 2);
  // sorted by at: 1700000000 (2023-11-14) first
  assert.equal(rows[0].at, "2023-11-14T22:13:20.000Z");
  assert.equal(rows[0].source, "oc");
  assert.equal(rows[0].session, "ses_9");
  assert.equal(rows[0].kind, "tool_call");
  assert.deepEqual(rows[0].data, { name: "bash" });
  assert.deepEqual(rows[0].ref, { file: "/b.jsonl", line: 3 });
  assert.equal(rows[0].ref.line, 3);

  assert.equal(rows[1].at, "2026-11-27T14:03:11.000Z");
  assert.equal(rows[1].source, "cc");
  // local_1 -> cli_1 via identity, original id recorded in data.alias
  assert.equal(rows[1].session, "cli_1");
  assert.equal(rows[1].data.alias, "local_1");
  assert.equal(rows[1].data.text, "hi");
  assert.deepEqual(rows[1].ref, { file: "/a.jsonl", line: 7 });
});

test("timeline: sort key is (at, source, JSON of ref)", () => {
  const gen = function* () {
    yield { at: "2026-11-27T09:03:11Z", source: "cc", session: "s1", ref: { file: "/b.md", line: 2 } };
    yield { at: "2026-11-27T09:03:11Z", source: "cc", session: "s1", ref: { file: "/a.md", line: 1 } };
    yield { at: "2026-11-27T09:03:11Z", source: "desk", session: "s1", ref: { file: "/a.md", line: 1 } };
  };
  const rows = timeline({ sources: [gen] });
  assert.equal(rows[0].ref.file, "/a.md"); // cc, ref /a.md < /b.md
  assert.equal(rows[1].ref.file, "/b.md");
  assert.equal(rows[2].source, "desk"); // cc < desk at same at
});

test("timeline: REF_SORT_KEY does not surface in row copies (non-enumerable)", () => {
  const gen = function* () {
    yield { at: "2026-11-27T09:03:11Z", source: "cc", session: "s1", ref: { file: "/a.md", line: 1 } };
  };
  const rows = timeline({ sources: [gen] });
  const copy = { ...rows[0] };
  // The precomputed sort key must not be copied by spread (non-enumerable).
  assert.deepEqual(Object.keys(copy).sort(), ["at", "ref", "session", "source"]);
  assert.equal(Object.getOwnPropertySymbols(copy).length, 0, "no symbol key copied");
  // JSON round-trip is unaffected.
  assert.equal(JSON.stringify(copy), JSON.stringify(rows[0]));
});

test("timeline: deterministic — same inputs twice -> identical JSON", () => {
  const gen = function* () {
    yield { at: "2026-11-27T09:03:11Z", source: "cc", session: "s1", ref: { file: "/b.md" } };
    yield { at: "2026-11-27T09:03:11Z", source: "cc", session: "s1", ref: { file: "/a.md" } };
  };
  const a = JSON.stringify(timeline({ sources: [gen] }));
  const b = JSON.stringify(timeline({ sources: [gen] }));
  assert.equal(a, b);
});

test("timeline: bare generator function accepted as source", () => {
  const gen = function* () {
    yield { at: "2026-11-27T09:03:11Z", source: "cc", session: "ses_1", ref: { file: "/a.md" } };
  };
  const rows = timeline({ sources: [gen] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, "cc");
  assert.equal(rows[0].ref.file, "/a.md");
});

test("timeline: missing source yields nothing, never throws", () => {
  assert.deepEqual(timeline({ sources: [] }), []);
  assert.deepEqual(timeline({ sources: [(function* () {})()] }), []);
});

// ---------------------------------------------------------------------------
// timeline: drops excluded refs before anything is opened (real generator)
// ---------------------------------------------------------------------------

test("timeline: cc events() never opens a Vault transcript file (skip before open)", () => {
  const home = makeTmpHome();
  try {
    // A cc transcript under $HOME/Vault (excluded) and one under $HOME/keep (not excluded).
    const vaultProj = path.join(home, "Vault", "proj");
    fs.mkdirSync(vaultProj, { recursive: true });
    fs.writeFileSync(
      path.join(vaultProj, "sess-vault.jsonl"),
      '{"type":"user","message":{"content":"vault"},"timestamp":"2026-01-01T00:01:00Z","sessionId":"ses_v"}',
    );
    const vaultFile = path.join(vaultProj, "sess-vault.jsonl");

    const opened = [];
    const realReadFileSync = fs.readFileSync;
    fs.readFileSync = function (file) {
      opened.push(String(file));
      return realReadFileSync.apply(this, arguments);
    };
    try {
      const rows = withEnv("HOME", home, () =>
        Array.from(
          ccEvents({
            projectsDir: path.join(home, "Vault"),
            skip: (p) => isExcluded({ file: p }, { includeScratch: true }),
          }),
        ),
      );
      // Vault transcript excluded -> not yielded, never opened
      assert.deepEqual(rows, []);
      assert.ok(!opened.some((f) => f === vaultFile), `Vault file was opened: ${opened.join(",")}`);
    } finally {
      fs.readFileSync = realReadFileSync;
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// The fixture home must live outside /tmp (isExcluded treats /tmp/ paths as
// scratch) and must not sit inside the real ~/.claude (cc would scan real
// transcripts). An isolated dir under HOME with a non-scratch name satisfies
// both; it is removed in the finally block.
test("timeline: forwards skip to cc events() (fs stubbed, skipped path never opened)", () => {
  const home = mkdtempSync(path.join(homedir(), ".learn-timeline-test-"));
  try {
    const proj = path.join(home, ".claude", "projects", "keep");
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(
      path.join(proj, "sess-keep.jsonl"),
      '{"type":"user","message":{"content":"keep me"},"timestamp":"2026-01-01T00:01:00Z","sessionId":"ses_keep"}',
    );
    const keepFile = path.join(proj, "sess-keep.jsonl");
    // A second transcript that skip() must exclude before it is opened.
    const skipProj = path.join(home, ".claude", "projects", "skip-me");
    fs.mkdirSync(skipProj, { recursive: true });
    fs.writeFileSync(
      path.join(skipProj, "sess-skip.jsonl"),
      '{"type":"user","message":{"content":"skip me"},"timestamp":"2026-01-01T00:02:00Z","sessionId":"ses_skip"}',
    );
    const skipFile = path.join(skipProj, "sess-skip.jsonl");

    const opened = [];
    const realReadFileSync = fs.readFileSync;
    fs.readFileSync = function (file) {
      opened.push(String(file));
      return realReadFileSync.apply(this, arguments);
    };
    try {
      const rows = withEnv("HOME", home, () =>
        timeline({
          sources: [ccEvents],
          skip: (p) => p === skipFile || String(p).endsWith("/skip-me"),
        }),
      );
      assert.equal(rows.length, 1);
      assert.equal(rows[0].session, "ses_keep");
      assert.ok(!opened.includes(skipFile), `skipped transcript was opened: ${opened.join(",")}`);
      assert.ok(opened.includes(keepFile), `kept transcript was not opened: ${opened.join(",")}`);
    } finally {
      fs.readFileSync = realReadFileSync;
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});
