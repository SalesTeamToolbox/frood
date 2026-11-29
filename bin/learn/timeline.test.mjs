// bin/learn/timeline.mjs unit tests — synthetic fixtures only
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  normaliseAt,
  buildIdentity,
  desktopAliases,
  isExcluded,
  timeline,
} from "./timeline.mjs";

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

test("buildIdentity: unresolved alias stays its own node, resolved:false", () => {
  const iden = buildIdentity({
    desktopMeta: [{ localId: "local_2", cliSessionId: null, title: "T" }],
  });
  assert.equal(iden.canonical("local_2"), "local_2");
  const node = iden.nodes.get("local_2");
  assert.ok(node);
  assert.equal(node.resolved, false);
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
    // a non-vault path under home: only metaExclusions can exclude it
    const other = path.join(home, "projects", "x.md");
    assert.ok(withEnv("HOME", home, () => isExcluded(other, { metaExclusions: [other], includeScratch: true })));
    assert.ok(!withEnv("HOME", home, () => isExcluded(other, { metaExclusions: [], includeScratch: true })));
  } finally { rmSync(home, { recursive: true, force: true }); }
  assert.equal(isExcluded(null), false);
  assert.equal(isExcluded(undefined), false);
});

// ---------------------------------------------------------------------------
// timeline
// ---------------------------------------------------------------------------

test("timeline: merges rows, normalises at, maps session, sorts by (at, source, ref)", () => {
  const iden = buildIdentity({
    desktopMeta: [{ localId: "local_1", cliSessionId: "cli_1" }],
  });
  const genA = function* () {
    yield { at: "2026-11-27T09:03:11-05:00", source: "cc", session: "local_1", ref: { file: "/a.md" } };
    yield { at: 1700000000, source: "oc", session: "ses_9", ref: { file: "/b.md" } };
  };
  const genB = function* () {
    yield { at: "2026-11-27T14:03:11Z", source: "desk", session: "ses_9", ref: { file: "/c.md" } };
  };
  const rows = timeline({ sources: [genA, genB], identity: iden });
  assert.equal(rows.length, 3);
  // sorted by at: 1700000000 (2023-11-14) first, then the two 2026-11-27T14:03:11Z rows (cc < desk).
  assert.equal(rows[0].at, "2023-11-14T22:13:20.000Z");
  assert.equal(rows[0].source, "oc");
  assert.equal(rows[0].session, "ses_9");
  assert.equal(rows[1].at, "2026-11-27T14:03:11.000Z");
  assert.equal(rows[1].source, "cc");
  assert.equal(rows[1].session, "cli_1"); // local_1 -> cli_1 via identity
  assert.equal(rows[2].at, "2026-11-27T14:03:11.000Z");
  assert.equal(rows[2].source, "desk");
  assert.equal(rows[2].session, "ses_9");
});

test("timeline: drops excluded refs (Vault never opened)", () => {
  const opened = [];
  const realOpenSync = fs.openSync;
  const realReadFileSync = fs.readFileSync;
  fs.openSync = (...args) => { opened.push(String(args[0])); return realOpenSync.apply(fs, args); };
  fs.readFileSync = (...args) => { opened.push(String(args[0])); return realReadFileSync.apply(fs, args); };
  try {
    const home = makeTmpHome();
    try {
      const vaultPath = path.join(home, "Vault", "secret.md");
      const goodPath = path.join(home, "good.md");
      const gen = function* () {
        yield { at: "2026-11-27T09:03:11Z", source: "cc", session: "ses_1", ref: { file: vaultPath } };
        yield { at: "2026-11-27T09:04:11Z", source: "cc", session: "ses_1", ref: { file: goodPath } };
      };
      // includeScratch: true so the /tmp-backed fixture home isn't wrongly
      // treated as scratch; the Vault check is independent of that flag.
      const rows = withEnv("HOME", home, () => timeline({ sources: [gen], includeScratch: true }));
      assert.equal(rows.length, 1);
      assert.equal(rows[0].ref, goodPath);
      // Vault path must never be opened (timeline never opens files; the stub
      // records any open and it must stay empty).
      assert.equal(opened.length, 0, `files were opened: ${opened.join(",")}`);
    } finally { rmSync(home, { recursive: true, force: true }); }
  } finally {
    fs.openSync = realOpenSync;
    fs.readFileSync = realReadFileSync;
  }
});

test("timeline: deterministic — same inputs twice -> identical JSON", () => {
  const gen = function* () {
    yield { at: "2026-11-27T09:03:11Z", source: "cc", session: "ses_1", ref: { file: "/b.md" } };
    yield { at: "2026-11-27T09:03:11Z", source: "cc", session: "ses_1", ref: { file: "/a.md" } };
  };
  const a = JSON.stringify(timeline({ sources: [gen] }));
  const b = JSON.stringify(timeline({ sources: [gen] }));
  assert.equal(a, b);
  // within one run, /a.md sorts before /b.md at equal (at, source)
  const rows = timeline({ sources: [gen] });
  assert.equal(rows[0].ref, "/a.md");
  assert.equal(rows[1].ref, "/b.md");
});

test("timeline: bare generator function accepted as source", () => {
  const gen = function* () {
    yield { at: "2026-11-27T09:03:11Z", source: "cc", session: "ses_1", ref: { file: "/a.md" } };
  };
  const rows = timeline({ sources: [gen] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, "cc");
});

test("timeline: missing source yields nothing, never throws", () => {
  assert.deepEqual(timeline({ sources: [] }), []);
  assert.deepEqual(timeline({ sources: [(function* () {})()] }), []);
});
