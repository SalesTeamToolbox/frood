import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = pathDir();
const ROUND_CAP = path.join(HERE, "..", "bin", "round-cap.mjs");
const COMMANDS_MD = path.join(HERE, "..", "commands", "frood-orchestrator.md");

function pathDir() {
  return path.dirname(fileURLToPath(import.meta.url));
}

async function loadRoundCap() {
  const mod = await import(ROUND_CAP);
  return mod;
}

test("round-cap: ROUND_CAP is 3 and EXTEND_CAP is 2", async () => {
  const { ROUND_CAP: cap, EXTEND_CAP: ext } = await loadRoundCap();
  assert.equal(cap, 3);
  assert.equal(ext, 2);
});

test("round-cap: roundCap defaults to ROUND_CAP when max_rounds is absent", async () => {
  const { roundCap } = await loadRoundCap();
  assert.equal(roundCap({}), 3);
  assert.equal(roundCap({ rounds: [], max_rounds: undefined }), 3);
  assert.equal(roundCap({ rounds: [], max_rounds: null }), 3);
});

test("round-cap: roundCap uses max_rounds when present (1..5 bounds)", async () => {
  const { roundCap } = await loadRoundCap();
  assert.equal(roundCap({ rounds: [], max_rounds: 1 }), 1);
  assert.equal(roundCap({ rounds: [], max_rounds: 3 }), 3);
  assert.equal(roundCap({ rounds: [], max_rounds: 5 }), 5);
  // Outside 1..5 falls back to ROUND_CAP (the ticket schema also rejects it, but roundCap itself is defensive).
  assert.equal(roundCap({ rounds: [], max_rounds: 0 }), 3);
  assert.equal(roundCap({ rounds: [], max_rounds: 6 }), 3);
  assert.equal(roundCap({ rounds: [], max_rounds: "3" }), 3);
});

test("round-cap: roundCap sums only this lap's extensions", async () => {
  const { roundCap, lapIndex } = await loadRoundCap();
  const base = { rounds: [{ n: 1, counted: true }, { n: 2, counted: true }, { n: 3, counted: true }], reopens: [], extensions: [] };
  assert.equal(lapIndex(base), 0);
  assert.equal(roundCap(base), 3, "no extensions: cap is ROUND_CAP");

  // One extension on lap 0 grants +1 → cap 4.
  const withOne = {
    ...base,
    extensions: [{ rounds: 1, by: "human", note: "x", at: "2026-12-03T00:00:00Z", after_round: 3, lap: 0 }],
  };
  assert.equal(roundCap(withOne), 4, "one extension raises the cap to 4");

  // Two extensions on lap 0 grant +1 and +2 → cap 6 (3 + 1 + 2).
  const withTwo = {
    ...base,
    extensions: [
      { rounds: 1, by: "human", note: "x", at: "2026-12-03T00:00:00Z", after_round: 3, lap: 0 },
      { rounds: 2, by: "human", note: "x", at: "2026-12-03T00:00:00Z", after_round: 3, lap: 0 },
    ],
  };
  assert.equal(roundCap(withTwo), 6, "two extensions raise the cap to 6");
});

test("round-cap: extensions from an earlier lap do not count after a reopen", async () => {
  const { roundCap, lapIndex, lapFloor } = await loadRoundCap();
  // Ticket with 3 counted rounds, then a reopen starts lap 1 (floor = after_round of the reopen).
  const t = {
    reopens: [{ n: 1, at: "2026-12-03T00:00:00Z", by: "s1", note: "train refused", after_round: 3, refused_sha: "abc" }],
    rounds: [
      { n: 1, counted: true },
      { n: 2, counted: true },
      { n: 3, counted: true },
      { n: 4, counted: true },
    ],
    extensions: [
      { rounds: 1, by: "human", note: "grant before the reopen", at: "2026-12-03T00:00:00Z", after_round: 3, lap: 0 },
    ],
    max_rounds: undefined,
  };
  assert.equal(lapIndex(t), 1, "one reopen ⇒ lap 1");
  assert.equal(lapFloor(t), 3, "the new lap starts after round 3");
  // The lap-0 extension is stamped lap 0 and must not count on lap 1.
  assert.equal(roundCap(t), 3, "an earlier lap's extension does not count on the new lap");

  // An extension stamped lap 1 counts on lap 1 → cap 4.
  const t2 = {
    ...t,
    extensions: [
      ...t.extensions,
      { rounds: 1, by: "human", note: "grant after the reopen", at: "2026-12-03T00:00:01Z", after_round: 3, lap: 1 },
    ],
  };
  assert.equal(roundCap(t2), 4, "this lap's extension counts on the new lap");
});

test("round-cap: lapCounted counts only this lap's counted rounds", async () => {
  const { lapCounted, lapFloor } = await loadRoundCap();
  const t = {
    reopens: [{ after_round: 3 }],
    rounds: [
      { n: 1, counted: true },
      { n: 2, counted: true },
      { n: 3, counted: true },
      { n: 4, counted: true },
      { n: 5, counted: false }, // uncounted, not counted
    ],
  };
  assert.equal(lapFloor(t), 3);
  assert.equal(lapCounted(t), 1, "only round 4 is counted in this lap (n > 3)");
});

test("frood-orchestrator.md names the owner's board.mjs extend command", () => {
  const md = fs.readFileSync(COMMANDS_MD, "utf8");
  assert.ok(/board\.mjs extend/.test(md), "frood-orchestrator.md must name board.mjs extend");
});

// ---------------------------------------------------------------- bakeoffs.json evidence file
const BAKEOFFS = path.join(HERE, "..", "bakeoffs.json");

test("bakeoffs.json exists, parses, and seeds the three recorded bake-offs", () => {
  assert.ok(fs.existsSync(BAKEOFFS), "bakeoffs.json must exist");
  let data;
  assert.doesNotThrow(() => { data = JSON.parse(fs.readFileSync(BAKEOFFS, "utf8")); }, "bakeoffs.json must be valid JSON");
  assert.ok(Array.isArray(data) && data.length > 0, "bakeoffs.json must be a non-empty array");
  const dates = new Set(data.map((e) => e.date));
  for (const d of ["2026-11-12", "2026-11-18", "2026-12-11"]) {
    assert.ok(dates.has(d), `bakeoffs.json must seed the ${d} bake-off`);
  }
  for (const e of data) {
    assert.equal(e.role, "critic", `every seeded entry is a critic bake-off: ${JSON.stringify(e)}`);
    assert.ok(e.model && typeof e.model === "string", `entry needs a model: ${JSON.stringify(e)}`);
    assert.equal(e.provider, e.model.split("/")[0]);
    assert.ok(e.model.includes("/"));
    assert.ok(e.fixture && typeof e.fixture === "string", `entry needs a fixture: ${JSON.stringify(e)}`);
    assert.equal(typeof e.pass, "boolean", `entry needs a boolean pass: ${JSON.stringify(e)}`);
    assert.ok(e.date && typeof e.date === "string", `entry needs a date: ${JSON.stringify(e)}`);
    assert.ok(e.outcome && typeof e.outcome === "string", `entry needs an outcome: ${JSON.stringify(e)}`);
  }
  // critic-nvidia has multiple entries; its latest (2026-12-11) is failing (2/13),
  // so latest-wins means it currently has NO evidence and cannot sign off alone.
  const nvidia = data.filter((e) => e.model === "nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b");
  assert.ok(nvidia.length > 0, "critic-nvidia must have recorded entries");
  const nvidiaLatest = nvidia.reduce((a, b) => (a.date > b.date ? a : b));
  assert.equal(nvidiaLatest.pass, false, "critic-nvidia's latest bake-off entry must be failing");
  // opencode/deepseek-v4.1-flash-free has a passing entry (2026-12-11 pst-d1-switch)
  const deepseek = data.filter((e) => e.model === "opencode/deepseek-v4.1-flash-free" && e.pass === true);
  assert.deepEqual(data.filter(e => e.date === "2026-12-11" && e.pass).map(e => e.model),
    ["opencode/deepseek-v4.1-flash-free"]);
  assert.equal(data.some(e => e.model.startsWith("opencode-go/")), false, "no paid Go measurements in these fixtures");
  assert.ok(deepseek.length > 0, "DeepSeek free must have a passing critic-bake-off entry (2026-12-11)");
});
