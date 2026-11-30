// bin/learn/graph.mjs unit tests — pure function over synthetic rows
import test from "node:test";
import assert from "node:assert/strict";

import { buildGraph } from "./graph.mjs";

const REF = { file: "/a.jsonl", line: 1 };
const row = (overrides) => ({
  at: "2026-01-01T00:00:00.000Z",
  source: "cc",
  session: "s1",
  harness: "claude-code",
  repo: "/r",
  stream: null,
  kind: "prompt",
  data: {},
  ref: REF,
  ...overrides,
});

const iden = (overrides = {}) => {
  const nodes = new Map();
  const register = (id, resolved, title) => {
    if (id == null || String(id) === "") return;
    nodes.set(String(id), { id: String(id), resolved: !!resolved, title });
  };
  register("s1", true);
  register("s2", true);
  register("s3", false);
  register("desktop-local", false);
  register("desktop-cli", true);
  register("parent-sess", true);
  for (const [k, v] of Object.entries(overrides.nodes || {})) nodes.set(k, v);
  const parents = Array.isArray(overrides.parents) ? overrides.parents : [];
  return { canonical: (id) => (id == null ? id : String(id)), nodes, parents };
};

test("buildGraph: empty input", () => {
  const got = buildGraph([], iden());
  assert.deepEqual(got.nodes, []);
  assert.deepEqual(got.edges, []);
});

test("buildGraph: nodes from rows, first_at/last_at, harness, repo, sorted by id", () => {
  // A node's harness comes only from cc/oc rows; s3 appears only as a peer
  // target (never a cc/oc session) so it stays resolved:false.
  const rows = [
    row({ session: "s1", at: "2026-01-01T00:01:00.000Z", kind: "prompt" }), // cc -> claude-code, resolved
    row({ source: "oc", session: "s2", at: "2026-01-01T00:02:00.000Z", kind: "prompt", repo: "/r2" }), // oc -> opencode, resolved
    row({ source: "peer", session: "s1", kind: "peer_send", data: { to: "s3", status: "unread" } }), // s3: peer target only
  ];
  const got = buildGraph(rows, iden());
  assert.deepEqual(got.nodes.map((n) => n.id), ["s1", "s2", "s3"]);
  const n1 = got.nodes.find((n) => n.id === "s1");
  assert.equal(n1.harness, "claude-code");
  assert.equal(n1.repo, "/r");
  // the peer_send row (session s1, at 00:00:00) is an s1 event too
  assert.equal(n1.first_at, "2026-01-01T00:00:00.000Z");
  assert.equal(n1.last_at, "2026-01-01T00:01:00.000Z");
  assert.equal(n1.resolved, true);
  const n2 = got.nodes.find((n) => n.id === "s2");
  assert.equal(n2.harness, "opencode");
  assert.equal(n2.repo, "/r2");
  assert.equal(n2.first_at, "2026-01-01T00:02:00.000Z");
  assert.equal(n2.last_at, "2026-01-01T00:02:00.000Z");
  assert.equal(n2.resolved, true);
  const n3 = got.nodes.find((n) => n.id === "s3");
  assert.equal(n3.harness, null);
  assert.equal(n3.resolved, false);
  assert.equal(n3.parent, null);
  // peer_mail edge s1 -> s3
  assert.deepEqual(got.edges, [
    { from: "s1", to: "s3", kind: "peer_mail", at: "2026-01-01T00:00:00.000Z", ref: REF },
  ]);
});

test("buildGraph: title rows set node title", () => {
  const rows = [
    row({ session: "s1", kind: "title", data: { title: "My Session" } }),
    row({ session: "s1", kind: "prompt" }),
  ];
  const got = buildGraph(rows, iden());
  assert.equal(got.nodes.find((n) => n.id === "s1").title, "My Session");
});

test("buildGraph: peer_mail edges from peer_send rows (from -> to)", () => {
  const rows = [
    row({ source: "peer", session: "s1", kind: "peer_send", data: { to: "s2", status: "unread" } }),
    row({ source: "peer", session: "s2", kind: "peer_send", data: { to: "s1", status: "acked" } }),
    row({ source: "peer", session: "s1", kind: "peer_send", data: { to: "s1", status: "unread" } }), // self -> no edge
    row({ source: "peer", session: "s1", kind: "peer_inbox", data: { to: "s2" } }), // not peer_send -> no edge
  ];
  const got = buildGraph(rows, iden());
  assert.deepEqual(got.edges, [
    { from: "s1", to: "s2", kind: "peer_mail", at: "2026-01-01T00:00:00.000Z", ref: REF },
    { from: "s2", to: "s1", kind: "peer_mail", at: "2026-01-01T00:00:00.000Z", ref: REF },
  ]);
});

test("buildGraph: claim_handover from consecutive claims on one stream", () => {
  const rows = [
    row({ source: "stream", stream: "fx", session: "s1", kind: "claim", at: "2026-01-01T00:01:00.000Z" }),
    row({ source: "stream", stream: "fx", session: "s1", kind: "claim", at: "2026-01-01T00:02:00.000Z" }), // same claimant -> no edge
    row({ source: "stream", stream: "fx", session: "s2", kind: "claim", at: "2026-01-01T00:03:00.000Z" }), // handover s1 -> s2
    row({ source: "stream", stream: "other", session: "s3", kind: "claim", at: "2026-01-01T00:04:00.000Z" }), // different stream
    row({ source: "stream", stream: "fx", session: "s3", kind: "release", at: "2026-01-01T00:05:00.000Z" }), // not a claim
  ];
  const got = buildGraph(rows, iden());
  assert.deepEqual(got.edges, [
    { from: "s1", to: "s2", kind: "claim_handover", at: "2026-01-01T00:03:00.000Z", ref: REF },
  ]);
});

test("buildGraph: claim_handover edges across streams sorted by at", () => {
  const rows = [
    row({ source: "stream", stream: "b", session: "s2", kind: "claim", at: "2026-01-01T00:01:00.000Z" }),
    row({ source: "stream", stream: "a", session: "s1", kind: "claim", at: "2026-01-01T00:02:00.000Z" }),
    row({ source: "stream", stream: "a", session: "s3", kind: "claim", at: "2026-01-01T00:03:00.000Z" }),
    row({ source: "stream", stream: "b", session: "s1", kind: "claim", at: "2026-01-01T00:04:00.000Z" }),
  ];
  const got = buildGraph(rows, iden());
  assert.deepEqual(got.edges.map((e) => [e.at, e.kind, e.from, e.to]), [
    ["2026-01-01T00:03:00.000Z", "claim_handover", "s1", "s3"],
    ["2026-01-01T00:04:00.000Z", "claim_handover", "s2", "s1"],
  ]);
});

test("buildGraph: run_owner from stream holder at run_start -> run_done.session", () => {
  const rows = [
    row({ source: "stream", stream: "fx", session: "s1", kind: "claim", at: "2026-01-01T00:01:00.000Z" }), // holder = s1
    row({ source: "stream", stream: "fx", session: "s1", kind: "run_start", data: { run: "r1" }, at: "2026-01-01T00:02:00.000Z" }),
    row({ source: "stream", stream: "fx", session: "s9", kind: "run_done", data: { run: "r1", session: "s2" }, at: "2026-01-01T00:04:00.000Z" }),
    // run_done without a matching run_start -> no edge
    row({ source: "stream", stream: "fx", session: "s7", kind: "run_done", data: { run: "r2", session: "s8" }, at: "2026-01-01T00:05:00.000Z" }),
  ];
  const got = buildGraph(rows, iden());
  assert.deepEqual(got.edges, [
    { from: "s1", to: "s2", kind: "run_owner", at: "2026-01-01T00:02:00.000Z", ref: null },
  ]);
});

test("buildGraph: parent edges from identity.parents (desktop parentSessionId)", () => {
  const identity = iden({
    parents: [
      { child: "desktop-local", parent: "parent-sess", ref: { file: "/desktop/local.json" } },
      { child: "desktop-cli", parent: "parent-sess", ref: { file: "/desktop/local.json" } },
      { child: "s1", parent: "s1", ref: null }, // self -> dropped
      { child: "s1", parent: "nope", ref: null }, // parent not a node -> still created as node? ensure() creates it
    ],
  });
  const got = buildGraph([], identity);
  assert.deepEqual(got.nodes.map((n) => [n.id, n.parent]), [
    ["desktop-cli", "parent-sess"],
    ["desktop-local", "parent-sess"],
    ["nope", null],
    ["parent-sess", null],
    ["s1", "nope"], // last parent link wins
  ]);
  assert.deepEqual(got.edges.map((e) => [e.from, e.to, e.kind]), [
    ["desktop-cli", "parent-sess", "parent"],
    ["desktop-local", "parent-sess", "parent"],
    ["s1", "nope", "parent"],
  ]);
});

test("buildGraph: edges sorted by (at, kind, from, to)", () => {
  const rows = [
    row({ source: "peer", session: "s2", kind: "peer_send", data: { to: "s1" }, at: "2026-01-01T00:02:00.000Z" }),
    row({ source: "peer", session: "s1", kind: "peer_send", data: { to: "s2" }, at: "2026-01-01T00:01:00.000Z" }),
    row({ source: "stream", stream: "fx", session: "s1", kind: "claim", at: "2026-01-01T00:01:00.000Z" }),
    row({ source: "stream", stream: "fx", session: "s2", kind: "claim", at: "2026-01-01T00:02:00.000Z" }),
  ];
  const got = buildGraph(rows, iden());
  assert.deepEqual(got.edges.map((e) => [e.at, e.kind, e.from, e.to]), [
    ["2026-01-01T00:01:00.000Z", "peer_mail", "s1", "s2"],
    ["2026-01-01T00:02:00.000Z", "claim_handover", "s1", "s2"],
    ["2026-01-01T00:02:00.000Z", "peer_mail", "s2", "s1"],
  ]);
});

test("buildGraph: deterministic — same input twice -> identical JSON", () => {
  const rows = [
    row({ source: "peer", session: "s2", kind: "peer_send", data: { to: "s1" } }),
    row({ session: "s1", kind: "prompt" }),
  ];
  const a = JSON.stringify(buildGraph(rows, iden()));
  const b = JSON.stringify(buildGraph(rows, iden()));
  assert.equal(a, b);
});

test("buildGraph: null/undefined rows skipped, never throws", () => {
  const got = buildGraph([null, undefined, row({ session: null }), row({ session: "" })], iden());
  assert.equal(got.nodes.length, 0);
  assert.deepEqual(got.edges, []);
});
