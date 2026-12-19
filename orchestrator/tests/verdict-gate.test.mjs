import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gate } from "../bin/verdict-gate.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, "fixtures", "verdict-gate");
const gw = (r) => fs.readFileSync(path.join(FIX, `gw-t4-${r}.md`), "utf8");

const doc = (verdict, blast, findings = "1. [minor] a.py:1 — nit — none", tokens = "- ok — no token surface") =>
  `VERDICT: ${verdict}\nTESTS: pytest -> 10 passed\nBLAST RADIUS:\n${blast}\nTOKEN SURFACE:\n${tokens}\n${findings}\nSENIOR_REVIEW: not-needed — small`;

test("clean approval stands; free approval is marked APPROVED_FREE", () => {
  const d = doc("APPROVED", "- a.py:3 — unchanged\n- b.py:9 — intended (Mandate rule 2)");
  assert.equal(gate(d).effective, "APPROVED");
  assert.equal(gate(d, { free: true }).effective, "APPROVED_FREE");
  assert.equal(gate(d, { free: true }).overridden, false);
});

test("an UNREQUESTED caller change overrides APPROVED (the bake-off failure)", () => {
  const d = doc("APPROVED", "- keys.py:120 — intended\n- known_orgs.py:81 — UNREQUESTED: junk state now matches the \"\" bucket (false Signed up)");
  const r = gate(d, { free: true });
  assert.equal(r.effective, "CHANGES_REQUESTED");
  assert.equal(r.overridden, true);
  assert.equal(r.unrequested.length, 1);
});

test("a [major] finding overrides APPROVED", () => {
  const r = gate(doc("APPROVED", "- a.py:1 — unchanged", "1. [major] ledger.py:247 — wildcard — guard"));
  assert.equal(r.effective, "CHANGES_REQUESTED");
});

test("missing verdict or missing caller trace is INVALID, not approval", () => {
  assert.equal(gate("looks good to me").effective, "INVALID");
  assert.equal(gate("VERDICT: APPROVED\nTESTS: ok\n1. [minor] x").effective, "INVALID");
  assert.equal(gate("VERDICT: APPROVED\nBLAST RADIUS:\n\n1. [minor] x").effective, "INVALID");
});

test("CHANGES_REQUESTED from the critic stands", () => {
  assert.equal(gate(doc("CHANGES_REQUESTED", "- a.py:1 — unchanged")).effective, "CHANGES_REQUESTED");
});

test("UNREQUESTED only as the tag: prose mention in an intended line is ignored (the real case)", () => {
  const d = doc("APPROVED", "- boardRounds (desk.mjs:926) — new pure helper; its four callers are the lines above, all inside desk.mjs; no callers elsewhere in the repo; no UNREQUESTED callers.");
  const r = gate(d);
  assert.equal(r.effective, "APPROVED");
  assert.equal(r.overridden, false);
  assert.equal(r.unrequested.length, 0);
});

test("negated UNREQUESTED wording in tagged lines does not count", () => {
  const d = doc("APPROVED", "- a.py:1 — unchanged; no UNREQUESTED change\n- b.py:2 — intended (nothing UNREQUESTED)");
  const r = gate(d);
  assert.equal(r.effective, "APPROVED");
  assert.equal(r.overridden, false);
  assert.equal(r.unrequested.length, 0);
});

test("UNREQUESTED tag still overrides APPROVED: plain, emphasized, backticked, en-dash, double-dash", () => {
  const blasts = [
    "- x.py:9 — UNREQUESTED: …",
    "- x.py:9 — **UNREQUESTED**: …",
    "- x.py:9 – UNREQUESTED",
    "- x.py:9 -- UNREQUESTED: …",
  ];
  for (const blast of blasts) {
    const r = gate(doc("APPROVED", blast));
    assert.equal(r.effective, "CHANGES_REQUESTED", blast);
    assert.equal(r.overridden, true, blast);
    assert.equal(r.unrequested.length, 1, blast);
  }
});

test("fail safe: UNREQUESTED with no separator still counts", () => {
  const d = doc("APPROVED", "- UNREQUESTED change in x.py:9 with no separator");
  const r = gate(d);
  assert.equal(r.effective, "CHANGES_REQUESTED");
  assert.equal(r.overridden, true);
  assert.equal(r.unrequested.length, 1);
});

test("UNREQUESTED still counts when an earlier dash precedes the tag (senior finding 1)", () => {
  const blasts = [
    "- orchestrator/bin/x.mjs:10 (a - b) — UNREQUESTED: changes y",
    "- foo.mjs:3 -- helper (a - b) — UNREQUESTED: z",
    "- desk.mjs:1324 – verdict path — UNREQUESTED: changed",
    "- node x.mjs -- --free (cli) — UNREQUESTED: flag changed",
    "- oc-worker.mjs:1018-1021 runChain: UNREQUESTED. No fallback hop — see finding 2",
    "- x.mjs:10: UNREQUESTED: changes y - and z",
    "- oc-worker.mjs:863 watch(child.pid) — unchanged; the receipt can now list serve in orphans_killed — UNREQUESTED: not asked",
    "- run.ts (150-161) — intended (deviation 3). A job with no sealed config now pauses - UNREQUESTED: ticket 5 must seal {}",
  ];
  for (const blast of blasts) {
    const r = gate(doc("APPROVED", blast));
    assert.equal(r.effective, "CHANGES_REQUESTED", blast);
    assert.equal(r.overridden, true, blast);
    assert.equal(r.unrequested.length, 1, blast);
  }
});

test("UNREQUESTED counts with punctuation around/after the tag (senior finding 2)", () => {
  const blasts = [
    "- x.py:9 — UNREQUESTED. changed y",
    "- x.py:9 — UNREQUESTED; changed y",
    "- x.py:9 — UNREQUESTED, changed y",
    "- x.py:9 — *UNREQUESTED*: …",
    "- x.py:9 — ***UNREQUESTED***: …",
    "- x.py:9 — [UNREQUESTED]: …",
    "- x.py:9 — (UNREQUESTED) …",
  ];
  for (const blast of blasts) {
    const r = gate(doc("APPROVED", blast));
    assert.equal(r.effective, "CHANGES_REQUESTED", blast);
    assert.equal(r.overridden, true, blast);
    assert.equal(r.unrequested.length, 1, blast);
  }
});

test("intended tag after an earlier dash is still the tag; its UNREQUESTED detail is ignored", () => {
  const d = doc("APPROVED", "- c.py:3 (a - b) — intended: nothing UNREQUESTED");
  const r = gate(d);
  assert.equal(r.effective, "APPROVED");
  assert.equal(r.overridden, false);
  assert.equal(r.unrequested.length, 0);
});

test("backtick-wrapped unchanged tag then `: UNREQUESTED none` still passes (senior must-pass)", () => {
  const d = doc("APPROVED", "- b.py:2 -- `unchanged`: UNREQUESTED none");
  const r = gate(d);
  assert.equal(r.effective, "APPROVED");
  assert.equal(r.overridden, false);
  assert.equal(r.unrequested.length, 0);
});

// Pass bar 1: the real false positive — a doc whose only blast line is the new-format
// form of gate-unrequested-tag/findings-r4.md:7 must stay APPROVED.
test("tag-first intended line quoting UNREQUESTED in its detail stays APPROVED (pass bar 1)", () => {
  const d = doc("APPROVED", "- intended — orchestrator/bin/board.mjs:928: two-clause lines such as `— unchanged; … — UNREQUESTED: …` override APPROVED again");
  const r = gate(d);
  assert.equal(r.effective, "APPROVED");
  assert.equal(r.overridden, false);
  assert.equal(r.unrequested.length, 0);
});

// Pass bar 2: new-format tag-first lines whose detail mentions UNREQUESTED stay APPROVED.
test("tag-first unchanged/intended lines with UNREQUESTED in the detail do not count (pass bar 2)", () => {
  const blasts = [
    "- unchanged — a.py:1 — UNREQUESTED: quoted in prose",
    "- intended — b.py:2: no UNREQUESTED callers",
    "- **intended** — c.py:3 (nothing UNREQUESTED)",
    "- unchanged: d.py:4 — UNREQUESTED",
    "- intended | e.py:5 — UNREQUESTED",
  ];
  for (const blast of blasts) {
    const r = gate(doc("APPROVED", blast));
    assert.equal(r.effective, "APPROVED", blast);
    assert.equal(r.overridden, false, blast);
    assert.equal(r.unrequested.length, 0, blast);
  }
});

// Pass bar 3: new format catches — tag-first UNREQUESTED overrides APPROVED in every form.
test("tag-first UNREQUESTED line overrides APPROVED: plain, emphasized, backticked, bracketed, colon, lowercase, no separator (pass bar 3)", () => {
  const blasts = [
    "- UNREQUESTED — x.py:9: …",
    "- **UNREQUESTED** — x.py:9: …",
    "- `UNREQUESTED` — x.py:9",
    "- [UNREQUESTED] x.py:9",
    "- UNREQUESTED: x.py:9 …",
    "- unrequested — x.py:9: …",
    "- UNREQUESTED x.py:9 changed",
  ];
  for (const blast of blasts) {
    const r = gate(doc("APPROVED", blast));
    assert.equal(r.effective, "CHANGES_REQUESTED", blast);
    assert.equal(r.overridden, true, blast);
    assert.equal(r.unrequested.length, 1, blast);
  }
});

// Pass bar 4: every senior-r2/r3 line still CHANGES_REQUESTED in old format, and its
// tag-first rewrite also CHANGES_REQUESTED; senior-r2.md:34 (INVALID rules … unchanged) does not count.
const SENIOR_R2 = [
  "- orchestrator/bin/board.mjs:928 (round verdict from a critic receipt) — UNREQUESTED: a blast line whose tag is UNREQUESTED but has an earlier dash, a colon separator with a dash in the detail, or punctuation after the tag no longer overrides APPROVED; the Mandate expects \"lines whose tag is UNREQUESTED still override APPROVED\"",
  "- orchestrator/bin/board.mjs:944 (round verdict from a native subagent) — UNREQUESTED: same miss, and this path is always treated as a paid review, so the wrong APPROVED is final for the round",
  "- orchestrator/bin/board.mjs:1065 (signoff refusal on non-APPROVED) — UNREQUESTED: same miss; signoff no longer refuses a findings file carrying such a line",
  "- orchestrator/bin/desk.mjs:1324 (desk verdict) — UNREQUESTED: same miss; the desk records APPROVED and moves the ticket on instead of sending it back",
  "- orchestrator/bin/oc-worker.mjs:1548 (receipt verdict; :1701 on main) — UNREQUESTED: same miss; the receipt's gate result says APPROVED, and board.mjs:928 then reads that receipt",
];
const SENIOR_R3 = [
  "- orchestrator/bin/board.mjs:928 — UNREQUESTED: a two-clause line ending `— UNREQUESTED:` no longer overrides APPROVED at 26d90cc7",
  "- orchestrator/bin/board.mjs:944 — UNREQUESTED: same miss",
  "- orchestrator/bin/board.mjs:1065 — UNREQUESTED: same miss",
  "- orchestrator/bin/desk.mjs:1324 — UNREQUESTED: same miss",
  "- oc-worker.mjs gate call — UNREQUESTED: same miss",
];
test("senior-r2/r3 old-format lines still CHANGES_REQUESTED; tag-first rewrites also CHANGES_REQUESTED; INVALID-rule line does not count (pass bar 4)", () => {
  for (const blast of [...SENIOR_R2, ...SENIOR_R3]) {
    const r = gate(doc("APPROVED", blast));
    assert.equal(r.effective, "CHANGES_REQUESTED", blast);
    assert.equal(r.overridden, true, blast);
    assert.equal(r.unrequested.length, 1, blast);
  }
  // Tag-first rewrites: - UNREQUESTED — <caller>: <detail>
  for (const blast of [...SENIOR_R2, ...SENIOR_R3]) {
    const caller = blast.split(/ — | – |: /, 2)[0];
    const rewrite = `- UNREQUESTED — ${caller}: rewritten by this ticket`;
    const r = gate(doc("APPROVED", rewrite));
    assert.equal(r.effective, "CHANGES_REQUESTED", rewrite);
    assert.equal(r.overridden, true, rewrite);
    assert.equal(r.unrequested.length, 1, rewrite);
  }
  // senior-r2.md:34 "- INVALID rules … — unchanged" does not count
  const r = gate(doc("APPROVED", "- INVALID rules (no VERDICT line, no BLAST RADIUS entries) and the blocker/major override — unchanged"));
  assert.equal(r.effective, "APPROVED");
  assert.equal(r.overridden, false);
  assert.equal(r.unrequested.length, 0);
});

// Pass bar 5: transition (old format) keeps today's answers.
test("transition: old-format two-clause line and no-separator UNREQUESTED still CHANGES_REQUESTED (pass bar 5)", () => {
  const d = gate(doc("APPROVED", "- unchanged callers in x.py — UNREQUESTED: y"));
  assert.equal(d.effective, "CHANGES_REQUESTED");
  assert.equal(d.overridden, true);
  assert.equal(d.unrequested.length, 1);
  const d2 = gate(doc("APPROVED", "- UNREQUESTED change in x.py:9 with no separator"));
  assert.equal(d2.effective, "CHANGES_REQUESTED");
  assert.equal(d2.overridden, true);
  assert.equal(d2.unrequested.length, 1);
});

// Pass bar (senior-r1 blocker): an old-format line whose caller token starts with
// `unchanged`/`intended` plus an UNSPACED dash must NOT be read as a benign tag-first
// line; it falls through to the transition walk and counts UNREQUESTED. Each failed
// (returned APPROVED) on 9734ba4a.
test("caller token starting with unchanged/intended + unspaced dash still counts UNREQUESTED (senior-r1 blocker)", () => {
  const blasts = [
    "- intended-callers.mjs:3 — UNREQUESTED: real change",
    "- unchanged-callers.test.mjs:12 — UNREQUESTED: real change",
    "- `intended-use.mjs:3` — UNREQUESTED: real change",
    "- Unchanged-by-design paths in a.mjs — UNREQUESTED: y",
    "- unchanged—x — UNREQUESTED: real",
    "- unchanged-UNREQUESTED",
  ];
  for (const blast of blasts) {
    const r = gate(doc("APPROVED", blast));
    assert.equal(r.effective, "CHANGES_REQUESTED", blast);
    assert.equal(r.overridden, true, blast);
    assert.equal(r.unrequested.length, 1, blast);
  }
});

// Pass bar (this ticket): decoration before the first word never hides an UNREQUESTED tag.
test("decorated UNREQUESTED blast lines count: emoji, checkbox, numbering, emphasis", () => {
  const blasts = [
    "- ❌ UNREQUESTED — a.mjs:1: x",
    "+ UNREQUESTED — a.mjs:1: x",
    "- [x] UNREQUESTED — a.mjs:1: x",
    "- [ ] UNREQUESTED — a.mjs:1: x",
    "- 1. UNREQUESTED — a.mjs:1: x",
    "1. UNREQUESTED — a.mjs:1: x",
    "- (a) UNREQUESTED — a.mjs:1: x",
    "- a) UNREQUESTED — a.mjs:1: x",
    "- **❌ UNREQUESTED** — a.mjs:1: x",
    "- ⚠️ UNREQUESTED — a.mjs:1: x",
    "- • UNREQUESTED — b.mjs:2: x",
    // decoration as the bullet itself, or between a numbering and the tag (finding 1)
    "❌ UNREQUESTED — a.mjs:1: x",
    "• UNREQUESTED — b.mjs:2: x",
    "[x] UNREQUESTED — a.mjs:1: x",
    "1. **UNREQUESTED** — b.mjs:2: x",
    "1. ❌ UNREQUESTED — a.mjs:1: x",
    "1. [x] UNREQUESTED — a.mjs:1: x",
  ];
  for (const blast of blasts) {
    const r = gate(doc("APPROVED", blast));
    assert.equal(r.effective, "CHANGES_REQUESTED", blast);
    assert.equal(r.overridden, true, blast);
    assert.equal(r.unrequested.length, 1, blast);
  }
});

// Pass bar (this ticket): a decorated UNREQUESTED line counts even when it is not the
// first blast-line entry (real findings-file shape — a plain entry precedes it).
test("decorated UNREQUESTED blast line counts after a plain entry", () => {
  const d = doc(
    "APPROVED",
    "- a.mjs:1 — unchanged\n- ❌ UNREQUESTED — b.mjs:2: the caller now returns null",
  );
  const r = gate(d);
  assert.equal(r.effective, "CHANGES_REQUESTED");
  assert.equal(r.overridden, true);
  assert.equal(r.unrequested.length, 1);
  assert.equal(r.unrequested[0], "- ❌ UNREQUESTED — b.mjs:2: the caller now returns null");
});

// A standalone decoration acting as the bullet (no `-`/`*`/`+`) still counts after a plain entry.
test("standalone decoration bullet counts after a plain entry", () => {
  const d = doc(
    "APPROVED",
    "- a.mjs:1 — unchanged\n• UNREQUESTED — b.mjs:2: the caller now returns null",
  );
  const r = gate(d);
  assert.equal(r.effective, "CHANGES_REQUESTED");
  assert.equal(r.overridden, true);
  assert.equal(r.unrequested.length, 1);
  assert.equal(r.unrequested[0], "• UNREQUESTED — b.mjs:2: the caller now returns null");
});

// Pass bar (this ticket): decoration before the first word never hides an UNREQUESTED tag,
// whatever follows the tag (: end of line, glued dash, comma). These all failed APPROVED at HEAD.
test("decorated UNREQUESTED tag counts whatever follows it (finding 2)", () => {
  const blasts = [
    "- a.mjs:1 — unchanged\n1. UNREQUESTED: a.mjs:1 x",
    "- a.mjs:1 — unchanged\n1. UNREQUESTED",
    "- a.mjs:1 — unchanged\n1. UNREQUESTED— a.mjs:1: x",
    "- a.mjs:1 — unchanged\n1. **UNREQUESTED:** a.mjs:1 x",
    "- a.mjs:1 — unchanged\n1) UNREQUESTED: …",
    "- a.mjs:1 — unchanged\n(a) UNREQUESTED: …",
    "- a.mjs:1 — unchanged\na. UNREQUESTED: …",
    "- a.mjs:1 — unchanged\n❌ UNREQUESTED: …",
    "- a.mjs:1 — unchanged\n[x] UNREQUESTED: …",
    "- a.mjs:1 — unchanged\n• UNREQUESTED: …",
    "- a.mjs:1 — unchanged\n**UNREQUESTED**: …",
    "- a.mjs:1 — unchanged\n1. _UNREQUESTED_ — …",
    "- a.mjs:1 — unchanged\n1. __UNREQUESTED__ — …",
    "- a.mjs:1 — unchanged\n(1) UNREQUESTED — a.mjs:1: x",
  ];
  for (const blast of blasts) {
    const r = gate(doc("APPROVED", blast));
    assert.equal(r.effective, "CHANGES_REQUESTED", blast);
    assert.equal(r.overridden, true, blast);
    assert.equal(r.unrequested.length, 1, blast);
  }
});

// Pass bar (this ticket): out-of-set decorations (arrow, dagger, skin-tone emoji, keycap) count
// as the bullet (critic r4 finding 1). These failed APPROVED at HEAD.
test("out-of-set decoration bullets count: arrow, dagger, skin-tone, keycap", () => {
  const blasts = [
    "- a.mjs:1 — unchanged\n→ UNREQUESTED — b.mjs:2: x",
    "- a.mjs:1 — unchanged\n⇒ UNREQUESTED — b.mjs:2: x",
    "- a.mjs:1 — unchanged\n‣ UNREQUESTED — b.mjs:2: x",
    "- a.mjs:1 — unchanged\n⁃ UNREQUESTED — b.mjs:2: x",
    "- a.mjs:1 — unchanged\n✋🏽 UNREQUESTED — b.mjs:2: x",
    "- a.mjs:1 — unchanged\n1️⃣ UNREQUESTED — b.mjs:2: x",
  ];
  for (const blast of blasts) {
    const r = gate(doc("APPROVED", blast));
    assert.equal(r.effective, "CHANGES_REQUESTED", blast);
    assert.equal(r.overridden, true, blast);
    assert.equal(r.unrequested.length, 1, blast);
  }
});

// Pass bar (this ticket): spaced decoration runs must gate in bounded time (no exponential
// backtracking). A 200-unit spaced run must not spin for minutes to hours.
test("spaced decoration run gates in bounded time (no exponential backtracking)", () => {
  const spaced = "_ ".repeat(200) + "UNREQUESTED — x.mjs:1: x";
  const emoji = "❌ ".repeat(200) + "UNREQUESTED — x.mjs:1: x";
  const start = Date.now();
  const r1 = gate(doc("APPROVED", "- a.mjs:1 — unchanged\n" + spaced));
  const mid = Date.now();
  const r2 = gate(doc("APPROVED", "- a.mjs:1 — unchanged\n" + emoji));
  const end = Date.now();
  assert.equal(r1.effective, "CHANGES_REQUESTED");
  assert.equal(r1.unrequested.length, 1);
  assert.equal(r2.effective, "CHANGES_REQUESTED");
  assert.equal(r2.unrequested.length, 1);
  assert.ok(end - start < 1000, `spaced decoration gated in ${end - start} ms, expected < 1000`);
});

// A bare tag-first numbered line with no decoration stays collected (finding 2).
test("bare tag-first numbered line counts: a) UNREQUESTED", () => {
  const r = gate(
    doc("APPROVED", "- a.mjs:1 — unchanged\na) UNREQUESTED — a.mjs:1: x"),
  );
  assert.equal(r.effective, "CHANGES_REQUESTED");
  assert.equal(r.overridden, true);
  assert.equal(r.unrequested.length, 1);
  assert.equal(r.unrequested[0], "a) UNREQUESTED — a.mjs:1: x");
});

test("decorated unchanged/intended blast lines stay APPROVED", () => {
  const blasts = [
    "- ✅ unchanged — a.mjs:1: x",
    "- [x] intended — a.mjs:1: x",
    "- 1. unchanged — a.mjs:1: no UNREQUESTED callers",
  ];
  for (const blast of blasts) {
    const r = gate(doc("APPROVED", blast));
    assert.equal(r.effective, "APPROVED", blast);
    assert.equal(r.overridden, false, blast);
    assert.equal(r.unrequested.length, 0, blast);
  }
});

// Pass bar (so-desk-safety): "- UNREQUESTED — none found." is NO tag — the critic found nothing
// unrequested — so an APPROVED verdict stands. A real UNREQUESTED line still requests changes.
test("UNREQUESTED tag with a none remainder is NO tag (so-desk-safety)", () => {
  const nones = [
    "- UNREQUESTED — none found.",
    "- UNREQUESTED — none",
    "- UNREQUESTED — none.",
    "- UNREQUESTED — none found.",
    "- unrequested — None Found.",
    "- UNREQUESTED: none",
    "- **UNREQUESTED** — none found.",
  ];
  for (const blast of nones) {
    const r = gate(doc("APPROVED", blast));
    assert.equal(r.effective, "APPROVED", blast);
    assert.equal(r.overridden, false, blast);
    assert.equal(r.unrequested.length, 0, blast);
  }
});

test("UNREQUESTED tag with more than none still requests changes (so-desk-safety)", () => {
  const blasts = [
    "- UNREQUESTED — a.js:3: changed",
    "- UNREQUESTED — none; a.js:3: changed",
    "- UNREQUESTED — none found in a.js",
  ];
  for (const blast of blasts) {
    const r = gate(doc("APPROVED", blast));
    assert.equal(r.effective, "CHANGES_REQUESTED", blast);
    assert.equal(r.overridden, true, blast);
    assert.equal(r.unrequested.length, 1, blast);
  }
});

// ---------------- TOKEN SURFACE (this ticket) ----------------

test("missing TOKEN SURFACE section is INVALID", () => {
  const d = `VERDICT: APPROVED\nTESTS: ok\nBLAST RADIUS:\n- a.py:1 — unchanged\n1. [minor] a.py:1 — nit\nSENIOR_REVIEW: not-needed — small`;
  const r = gate(d);
  assert.equal(r.effective, "INVALID");
  assert.equal(r.reasons[0], "no TOKEN SURFACE entries (token surface check is mandatory)");
  assert.deepEqual(r.waste, []);
});

test("TOKEN SURFACE heading with zero entries is INVALID", () => {
  const d = `VERDICT: APPROVED\nTESTS: ok\nBLAST RADIUS:\n- a.py:1 — unchanged\nTOKEN SURFACE:\n1. [minor] a.py:1 — nit\nSENIOR_REVIEW: not-needed — small`;
  const r = gate(d);
  assert.equal(r.effective, "INVALID");
  assert.equal(r.reasons[0], "no TOKEN SURFACE entries (token surface check is mandatory)");
});

test("prose line 'Token surface looks fine' before the real heading does not shadow it", () => {
  const d = `VERDICT: APPROVED\nTESTS: ok\nBLAST RADIUS:\n- a.py:1 — unchanged\nToken surface looks fine\nTOKEN SURFACE:\n- ok — token-check: A +0 tok/session\n1. [minor] a.py:1 — nit\nSENIOR_REVIEW: not-needed — small`;
  const r = gate(d);
  assert.equal(r.effective, "APPROVED");
  assert.deepEqual(r.waste, []);
});

test("a '## TOKEN SURFACE' markdown heading is not accepted (plain-text heading required)", () => {
  const d = `VERDICT: APPROVED\nTESTS: ok\nBLAST RADIUS:\n- a.py:1 — unchanged\n## TOKEN SURFACE:\n- ok — token-check: A +0 tok/session\n1. [minor] a.py:1 — nit\nSENIOR_REVIEW: not-needed — small`;
  const r = gate(d);
  assert.equal(r.effective, "INVALID");
  assert.equal(r.reasons[0], "no TOKEN SURFACE entries (token surface check is mandatory)");
});

test("- ok — entry leaves the critic's verdict standing", () => {
  const d = doc("APPROVED", "- a.py:1 — unchanged", "1. [minor] a.py:1 — nit", "- ok — token-check: A +0 tok/session");
  const r = gate(d);
  assert.equal(r.effective, "APPROVED");
  assert.deepEqual(r.waste, []);
});

test("- tradeoff — entry only, critic APPROVED stays APPROVED", () => {
  const d = doc("APPROVED", "- a.py:1 — unchanged", "1. [minor] a.py:1 — nit", "- tradeoff — bin/dump.mjs:5 — 200 tok — try: print less — keeps: full dump behind flag");
  const r = gate(d);
  assert.equal(r.effective, "APPROVED");
  assert.deepEqual(r.waste, []);
});

test("WASTE [major] with try:/keeps: overrides APPROVED → CHANGES_REQUESTED, waste.length === 1", () => {
  const d = doc("APPROVED", "- a.py:1 — unchanged", "1. [minor] a.py:1 — nit", "- WASTE [major] — bin/dump.mjs:3 — 400 tok — try: add --json — keeps: full dump behind flag");
  const r = gate(d);
  assert.equal(r.effective, "CHANGES_REQUESTED");
  assert.equal(r.overridden, true);
  assert.equal(r.waste.length, 1);
  assert.ok(r.reasons.some((x) => /major WASTE token/.test(x)));
});

test("WASTE [minor] does not block", () => {
  const d = doc("APPROVED", "- a.py:1 — unchanged", "1. [minor] a.py:1 — nit", "- WASTE [minor] — bin/dump.mjs:3 — 40 tok — try: add --json — keeps: summary");
  const r = gate(d);
  assert.equal(r.effective, "APPROVED");
  assert.deepEqual(r.waste, []);
});

test("decorated **WASTE** [major] with try:/keeps: blocks", () => {
  const d = doc("APPROVED", "- a.py:1 — unchanged", "1. [minor] a.py:1 — nit", "- **WASTE** [major] — bin/dump.mjs:3 — 400 tok — try: add --json — keeps: full dump");
  const r = gate(d);
  assert.equal(r.effective, "CHANGES_REQUESTED");
  assert.equal(r.waste.length, 1);
});

test("WASTE [major] without keeps: is INVALID (capability guard)", () => {
  const d = doc("APPROVED", "- a.py:1 — unchanged", "1. [minor] a.py:1 — nit", "- WASTE [major] — bin/dump.mjs:3 — 400 tok — try: add --json");
  const r = gate(d);
  assert.equal(r.effective, "INVALID");
  assert.equal(r.reasons[0], "WASTE [major] line without try:/keeps: (capability guard)");
  assert.deepEqual(r.waste, []);
});

test("WASTE [major] with keeps: none is INVALID (capability guard)", () => {
  const d = doc("APPROVED", "- a.py:1 — unchanged", "1. [minor] a.py:1 — nit", "- WASTE [major] — bin/dump.mjs:3 — 400 tok — try: add --json — keeps: none");
  const r = gate(d);
  assert.equal(r.effective, "INVALID");
  assert.equal(r.reasons[0], "WASTE [major] line without try:/keeps: (capability guard)");
});

test("TOKEN SURFACE right after BLAST RADIUS entries, with and without a blank line", () => {
  const withBlank = `VERDICT: APPROVED\nTESTS: ok\nBLAST RADIUS:\n- a.py:1 — unchanged\n\nTOKEN SURFACE:\n- ok — token-check: A +0 tok/session\n1. [minor] a.py:1 — nit\nSENIOR_REVIEW: not-needed — small`;
  const noBlank = `VERDICT: APPROVED\nTESTS: ok\nBLAST RADIUS:\n- a.py:1 — unchanged\nTOKEN SURFACE:\n- ok — token-check: A +0 tok/session\n1. [minor] a.py:1 — nit\nSENIOR_REVIEW: not-needed — small`;
  assert.equal(gate(withBlank).effective, "APPROVED");
  assert.equal(gate(noBlank).effective, "APPROVED");
});

// ---------------- RESOLVED recaps (verdict-gate-resolved) ----------------

// (a) The fake-inhibit-reap findings-r3 shape: an APPROVED verdict whose numbered
// findings only recap earlier findings as FIXED stays APPROVED. The [major] recap
// lands in `resolved`; the [minor] recaps were never counted anyway.
test("resolved recap: APPROVED with FIXED recaps of earlier findings stays APPROVED (a)", () => {
  const d = doc(
    "APPROVED",
    "- a.py:1 — unchanged",
    "1. [major] r1 finding 1 (assert swallowed by try/catch) — FIXED: wrapped in assert.throws, see a.py:12\n2. [minor] r1 finding 2 (typo in comment) — FIXED: corrected, see a.py:3\n3. [minor] r1 finding 3 (unused import) — FIXED: removed, see a.py:1",
  );
  const r = gate(d);
  assert.equal(r.effective, "APPROVED");
  assert.equal(r.overridden, false);
  assert.deepEqual(r.majors, []);
  assert.equal(r.resolved.length, 1);
  assert.match(r.resolved[0], /r1 finding 1/);
});

// (b) A recap that says NOT FIXED is still an open finding.
test("resolved recap: NOT FIXED recap stays CHANGES_REQUESTED (b)", () => {
  const d = doc("APPROVED", "- a.py:1 — unchanged", "1. [major] r1 finding 1 — NOT FIXED: still swallows the assert");
  const r = gate(d);
  assert.equal(r.effective, "CHANGES_REQUESTED");
  assert.equal(r.overridden, true);
  assert.equal(r.majors.length, 1);
  assert.deepEqual(r.resolved, []);
});

// (c) A partially-fixed recap is still an open finding.
test("resolved recap: partially-fixed recap stays CHANGES_REQUESTED (c)", () => {
  const d = doc("APPROVED", "- a.py:1 — unchanged", "1. [major] r2#3 — partially fixed: edge case remains");
  const r = gate(d);
  assert.equal(r.effective, "CHANGES_REQUESTED");
  assert.equal(r.majors.length, 1);
  assert.deepEqual(r.resolved, []);
});

// (d) A "fixed" word without a prior-finding reference is still an open finding.
test("resolved recap: fixed-size wording without a prior reference stays CHANGES_REQUESTED (d)", () => {
  const d = doc("APPROVED", "- a.py:1 — unchanged", "1. [major] path:12 — fixed-size buffer overflows on long input");
  const r = gate(d);
  assert.equal(r.effective, "CHANGES_REQUESTED");
  assert.equal(r.majors.length, 1);
  assert.deepEqual(r.resolved, []);
});

// (e) A RESOLVED: section with no numbered majors stays APPROVED, and its lines
// are never counted (they are not numbered, so the majors regex skips them).
test("RESOLVED: section lines never count; no numbered majors stays APPROVED (e)", () => {
  const d = doc(
    "APPROVED",
    "- a.py:1 — unchanged",
    "RESOLVED:\n- r1#1 fixed — a.py:12\n- r1#2 disputed — not applicable, see a.py:3\n1. [minor] a.py:1 — nit",
  );
  const r = gate(d);
  assert.equal(r.effective, "APPROVED");
  assert.deepEqual(r.majors, []);
  assert.deepEqual(r.resolved, []);
});

// (f) One resolved recap plus one genuinely open [major]: CHANGES_REQUESTED with
// exactly the open line in majors and the recap in resolved.
test("resolved recap: one resolved recap plus one open major blocks only on the open line (f)", () => {
  const d = doc(
    "APPROVED",
    "- a.py:1 — unchanged",
    "1. [major] r1 finding 1 — FIXED: wrapped in assert.throws, see a.py:12\n2. [major] b.py:7 — null deref on empty input — guard",
  );
  const r = gate(d);
  assert.equal(r.effective, "CHANGES_REQUESTED");
  assert.equal(r.majors.length, 1);
  assert.match(r.majors[0], /b\.py:7/);
  assert.equal(r.resolved.length, 1);
  assert.match(r.resolved[0], /r1 finding 1/);
});

// (g) Every agent contract carrying the numbered findings template also carries
// the RESOLVED: section.
test("agent contracts: every numbered-findings template has a RESOLVED: section (g)", () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "agents");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md"));
  assert.ok(files.length > 0);
  const withTemplate = files.filter((f) => /1\. \[blocker/.test(fs.readFileSync(path.join(dir, f), "utf8")));
  assert.ok(withTemplate.length > 0);
  for (const f of withTemplate) {
    const text = fs.readFileSync(path.join(dir, f), "utf8");
    assert.ok(text.includes("RESOLVED:"), `${f} has the numbered template but no RESOLVED: section`);
  }
});

// ---------------- EGM-revised: fixed-marked [major]/[blocker] recaps (this ticket) ----------------

test("gw-t4 r5/r6: a [major] re-listed as fixed after the first separator resolves; r4's open major stays", () => {
  const r4 = gate(gw("r4"));
  assert.equal(r4.effective, "CHANGES_REQUESTED", "r4: critic CHANGES_REQUESTED with an open major");
  assert.equal(r4.majors.length, 1);
  assert.deepEqual(r4.resolved, []);
  const r5 = gate(gw("r5"));
  assert.equal(r5.effective, "APPROVED", "r5: `--no-check` never read — **fixed**: is resolved");
  assert.deepEqual(r5.majors, []);
  assert.equal(r5.resolved.length, 1);
  assert.match(r5.resolved[0], /--no-check/);
  const r6 = gate(gw("r6"));
  assert.equal(r6.effective, "APPROVED", "r6: r4's `--no-check` never read — still fixed: is resolved");
  assert.deepEqual(r6.majors, []);
  assert.equal(r6.resolved.length, 1);
  assert.match(r6.resolved[0], /r4's/);
});

test("fixed-marked major: resolved forms (APPROVED)", () => {
  const approved = [
    "1. [major] X — fixed:",
    "1. [major] X — **fixed**:",
    "1. [major] X — still fixed:",
    "1. [major] X — now resolved:",
    "1. [major] X — *fixed*.",
    "1. [major] X — _resolved_,",
    "1. [major] X — fixed",
    "1. [major] X — fixed, more detail",
    "1. [blocker] B — fixed.",
    // (a) code spans never count as negation: `` `not fixed` `` inside backticks is invisible
    "1. [major] X — fixed: \`not fixed\` inside a code span stays fixed",
  ];
  for (const l of approved) {
    const r = gate(doc("APPROVED", "- a.py:1 — unchanged", l));
    assert.equal(r.effective, "APPROVED", `expected APPROVED: ${l}`);
    assert.deepEqual(r.majors, [], `no open majors: ${l}`);
  }
});

test("fixed-marked major: must stay OPEN (CHANGES_REQUESTED)", () => {
  const open = [
    "1. [major] fixed handling breaks X", // no separator before `fixed`
    "1. [major] fixed-size buffer overflows", // `fixed` glued to a suffix, no terminator
    "1. [major] X — fixed: but it still fails on Y",
    "1. [major] X — fixed. Not really, Z is broken",
    "1. [major] X — not fixed",
    "1. [major] X — partially fixed",
    "1. [major] X — fixed but regressed",
    "1. [major] X — fixed. still failing on Z",
    "1. [major] r1 finding 1 — NOT FIXED: still broken",
    // critic finding 5: residual false-APPROVED wordings outside the mandated negation list stay open
    "1. [major] X — fixed. Only on the read path; …",
    "1. [major] X — fixed, except on Windows where it crashes",
    "1. [major] X — resolved. Remaining: the upload path",
    // existing negations on the whole line win even when the tail looks fixed
    "1. [major] r2 finding 2 — FIXED: done, but not fixed on the edge case",
  ];
  for (const l of open) {
    const r = gate(doc("APPROVED", "- a.py:1 — unchanged", l));
    assert.equal(r.effective, "CHANGES_REQUESTED", `expected CHANGES_REQUESTED: ${l}`);
    assert.equal(r.majors.length, 1, `one open major: ${l}`);
    assert.deepEqual(r.resolved, [], `nothing resolved: ${l}`);
  }
});

test("the old r<N> finding <M> + uppercase FIXED recap rule is unchanged", () => {
  const r = gate(doc(
    "APPROVED",
    "- a.py:1 — unchanged",
    "1. [major] r3 finding 5 — FIXED: wrapped in assert.throws, see a.py:12\n2. [major] r3 finding 6 — FIXED: corrected",
  ));
  assert.equal(r.effective, "APPROVED");
  assert.deepEqual(r.majors, []);
  assert.equal(r.resolved.length, 2);
  // a recap with FIXED but a negation stays open under both rules
  const r2 = gate(doc("APPROVED", "- a.py:1 — unchanged", "1. [major] r3 finding 5 — FIXED: done but not fixed on the edge case"));
  assert.equal(r2.effective, "CHANGES_REQUESTED");
  assert.equal(r2.majors.length, 1);
  assert.deepEqual(r2.resolved, []);
});

// Pass bar (this ticket): recap cases (h)–(l). A recap without a prior-finding
// reference is never exempted even if it says FIXED; a recap with a negation
// stays open; real references (r<N> finding <M> / r<N>#<M>, spaced or
// parenthesized) still resolve under the recap rule.

test("recap: FIXED without any prior-finding reference stays open (h)", () => {
  const d = doc("APPROVED", "- a.py:1 — unchanged", "1. [major] a.py:12 FIXED the null guard is gone");
  const r = gate(d);
  assert.equal(r.effective, "CHANGES_REQUESTED", "h: effective");
  assert.equal(r.majors.length, 1, "h: majors");
  assert.deepEqual(r.resolved, [], "h: resolved");
});

test("recap: var1#2 is not a prior-finding reference (i)", () => {
  const d = doc("APPROVED", "- a.py:1 — unchanged", "1. [major] see var1#2 FIXED");
  const r = gate(d);
  assert.equal(r.effective, "CHANGES_REQUESTED", "i: effective");
  assert.equal(r.majors.length, 1, "i: majors");
  assert.deepEqual(r.resolved, [], "i: resolved");
});

test("recap: RESOLVED with 'remains' stays open (j)", () => {
  const d = doc("APPROVED", "- a.py:1 — unchanged", "1. [major] r2 finding 1 — RESOLVED the try/catch; the crash remains");
  const r = gate(d);
  assert.equal(r.effective, "CHANGES_REQUESTED", "j: effective");
  assert.equal(r.majors.length, 1, "j: majors");
  assert.deepEqual(r.resolved, [], "j: resolved");
});

test("recap: FIXED with 'left open' stays open (k)", () => {
  const d = doc("APPROVED", "- a.py:1 — unchanged", "1. [major] r1#2 — FIXED, left open for the Windows path");
  const r = gate(d);
  assert.equal(r.effective, "CHANGES_REQUESTED", "k: effective");
  assert.equal(r.majors.length, 1, "k: majors");
  assert.deepEqual(r.resolved, [], "k: resolved");
});

test("recap: FIXED with 'regression'/'regressed' stays open (l)", () => {
  const lines = [
    "1. [major] r2#3 — FIXED, regression in the upload path",
    "1. [major] r2#3 — FIXED, regressed on Windows",
  ];
  for (const l of lines) {
    const r = gate(doc("APPROVED", "- a.py:1 — unchanged", l));
    assert.equal(r.effective, "CHANGES_REQUESTED", `l: effective ${l}`);
    assert.equal(r.majors.length, 1, `l: majors ${l}`);
    assert.deepEqual(r.resolved, [], `l: resolved ${l}`);
  }
});

test("real prior references still resolve under the recap rule", () => {
  const lines = [
    "1. [major] r3 finding 5 — FIXED: x",
    "1. [major] r1#2 — FIXED: x",
    "1. [major] r1 #2 — FIXED: x",
    "1. [major] (r1#2) — FIXED: x",
    // no status separator: only the recap rule (isResolvedRecap) can resolve these
    "1. [major] r1#2 FIXED x",
    "1. [major] r1 #2 FIXED x",
    "1. [major] (r3 finding 5) FIXED x",
  ];
  for (const l of lines) {
    const r = gate(doc("APPROVED", "- a.py:1 — unchanged", l));
    assert.equal(r.effective, "APPROVED", `reference resolves: ${l}`);
    assert.equal(r.majors.length, 0, `no open majors: ${l}`);
    assert.equal(r.resolved.length, 1, `one resolved: ${l}`);
  }
});

// ---------------- verdict-gate-parsing ticket gaps (this ticket) ----------------

test("gap 1: prose 'Blast radius:' before the real BLAST RADIUS heading no longer shadows it", () => {
  const d = `VERDICT: APPROVED\nTESTS: ok\nBlast radius: this touches only the launcher\nBLAST RADIUS:\n- a.py:1 — unchanged\nTOKEN SURFACE:\n- ok — token-check: A +0 tok/session\n1. [minor] a.py:1 — nit\nSENIOR_REVIEW: not-needed — small`;
  const r = gate(d);
  assert.equal(r.effective, "APPROVED", "prose above the heading must not gate INVALID");
  assert.equal(r.overridden, false);
  assert.deepEqual(r.reasons, []);
});

test("gap 1 negative: prose 'Blast radius:' with no uppercase heading stays INVALID", () => {
  const d = `VERDICT: APPROVED\nTESTS: ok\nBlast radius: this touches only the launcher\nTOKEN SURFACE:\n- ok — token-check: A +0 tok/session\n1. [minor] a.py:1 — nit\nSENIOR_REVIEW: not-needed — small`;
  const r = gate(d);
  assert.equal(r.effective, "INVALID", "prose alone is not a heading");
  assert.equal(r.reasons[0], "no BLAST RADIUS entries (caller trace is mandatory)");
});

test("gap 2: emphasized/bullet/paren [major]/[blocker] forms count as open majors", () => {
  const forms = [
    "1. **[major]** ledger.py:247 — wildcard guard",
    "- [major] ledger.py:247 — wildcard guard",
    "1) [major] ledger.py:247 — wildcard guard",
    "1. **[blocker]** ledger.py:247 — wildcard guard",
    "- [blocker] ledger.py:247 — wildcard guard",
    "1) [blocker] ledger.py:247 — wildcard guard",
  ];
  for (const f of forms) {
    const r = gate(doc("APPROVED", "- a.py:1 — unchanged", f));
    assert.equal(r.effective, "CHANGES_REQUESTED", f);
    assert.equal(r.majors.length, 1, f);
    assert.match(r.majors[0], /ledger\.py:247/, f);
  }
});

test("gap 2 negative: new major forms still resolve when fixed-marked; plain 1. [major] unchanged", () => {
  const resolved = [
    "1. **[major]** ledger.py:247 — fixed: guard added",
    "- [major] ledger.py:247 — fixed: guard added",
    "1) [major] ledger.py:247 — fixed: guard added",
  ];
  for (const f of resolved) {
    const r = gate(doc("APPROVED", "- a.py:1 — unchanged", f));
    assert.equal(r.effective, "APPROVED", f);
    assert.deepEqual(r.majors, [], f);
    assert.equal(r.resolved.length, 1, f);
    assert.match(r.resolved[0], /ledger\.py:247/, f);
  }
  const r = gate(doc("APPROVED", "- a.py:1 — unchanged", "1. [major] ledger.py:247 — wildcard guard"));
  assert.equal(r.effective, "CHANGES_REQUESTED");
  assert.equal(r.majors.length, 1);
});

test("gap 3: missing/untouched/remains/incomplete after a fixed marker keep the finding open", () => {
  const forms = [
    "1. [major] ledger.py:247 — fixed. The guard is still missing",
    "1. [major] ledger.py:247 — fixed. The path is untouched",
    "1. [major] ledger.py:247 — fixed. The crash remains",
    "1. [major] ledger.py:247 — fixed. The fix is incomplete",
  ];
  for (const f of forms) {
    const r = gate(doc("APPROVED", "- a.py:1 — unchanged", f));
    assert.equal(r.effective, "CHANGES_REQUESTED", f);
    assert.equal(r.majors.length, 1, f);
    assert.deepEqual(r.resolved, [], f);
  }
});

test("gap 3 negative: fixed with a clean tail still resolves", () => {
  const r = gate(doc("APPROVED", "- a.py:1 — unchanged", "1. [major] ledger.py:247 — fixed. The guard is now in place"));
  assert.equal(r.effective, "APPROVED");
  assert.deepEqual(r.majors, []);
  assert.equal(r.resolved.length, 1);
  assert.match(r.resolved[0], /ledger\.py:247/);
});
