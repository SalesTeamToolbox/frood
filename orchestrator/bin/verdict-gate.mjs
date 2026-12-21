#!/usr/bin/env node
// Mechanical verdict gate for critic findings. A critic's own VERDICT line is advice; this is the decision.
//
//   node verdict-gate.mjs <findings.md> [--free]
//
// Rules (2026-11-12 bake-off: free critics FOUND a call-site regression but still APPROVED it):
//   - no VERDICT line                       -> INVALID   (not a review)
//   - no BLAST RADIUS section / no entries  -> INVALID   (caller trace is mandatory)
//   - no TOKEN SURFACE section / no entries -> INVALID   (token surface check is mandatory)
//   - any BLAST RADIUS line whose first word (after a leading skip run of checkboxes, non-letter
//     characters, and single-letter list markers `a.`/`a)`; bullets `-`/`*`/`+` are always entries)
//     is UNREQUESTED (any case) -> CHANGES_REQUESTED, whatever follows — EXCEPT a line whose whole
//     remainder after the tag is `none` or `none found` (any case, optional trailing punctuation), which
//     counts as NO tag: it neither approves nor requests changes (the critic wrote "UNREQUESTED — none
//     found", i.e. there is nothing unrequested). `UNREQUESTED — none; a.js:3 …` still requests changes;
//     unchanged/intended first word,
//     closed by emphasis/brackets then a separator (` — ` ` – ` ` -- ` ` - ` `:` `|`) or end of line
//     -> does not count; any other line (old format) -> today's separator walk plus the no-dash-separator
//     fail safe -> CHANGES_REQUESTED if UNREQUESTED is in tag position.
//   - any [blocker] or [major] finding       -> CHANGES_REQUESTED, whatever the critic wrote —
//     EXCEPT a recap of an earlier finding: a numbered line that, after the tag, references a prior
//     finding (`r<N> finding <M>`, `r<N>#<M>`, `r<N> #<M>`, case-insensitive) AND carries an uppercase
//     `FIXED` or `RESOLVED` word AND carries no negation (`NOT FIXED`, `not fixed`, `UNFIXED`,
//     `unresolved`, `NOT RESOLVED`, `still open`, `remains`, `left open`, `regressed`/`regression`,
//     `partially`, case-insensitive) is resolved, not open.
//     A line without a prior-finding reference is never exempted, even if it contains "fixed".
//     A `RESOLVED:` section line is never counted (its lines are not numbered, so the majors regex
//     already skips them).
//   - EXTENSION (EGM-revised): a numbered `[major]`/`[blocker]` line is ALSO resolved when the critic
//     re-lists an already-fixed finding as fixed. Backtick code spans (`` `...` ``) are stripped from
//     the line first and every check below runs on the stripped text (`` `--no-check` `` must not read
//     as negation). After the tag, the FIRST status separator (` — `, ` – `, ` -- `, ` - `) must be
//     followed immediately by an optional `still ` / `now `, then `fixed` or `resolved` (any case,
//     optionally wrapped in `**`, `*` or `_`), then `:`, ` — `, `.`, `,` or end of line — only the
//     first separator counts, so `1. [major] fixed handling breaks X` (no separator before `fixed`)
//     and `1. [major] fixed-size buffer overflows` (`fixed` glued to a suffix, no terminator) stay
//     open. The whole stripped line must carry none of the existing negations
//     (`not fixed`/`not resolved`, `unfixed`, `unresolved`, `still open`, `partially`, case-insensitive),
//     and the text after the tag must carry none of `but`, `however`, `not`, `unfixed`, `unresolved`,
//     `regress*`, `reopen*`, `broken`, `still (open|fails|failing|broken|crashes)` (whole words,
//     any case) — so `1. [major] X — fixed: but it still fails on Y`, `1. [major] X — fixed. Not
//     really, Z is broken`, `1. [major] X — not fixed` and `1. [major] X — partially fixed` stay open.
//     The old `r<N> finding <M>` + uppercase FIXED rule is unchanged and stays in force alongside this one.
//   - a [major]/[blocker] WASTE line without a non-empty `try:` AND a non-empty `keeps:`
//     (or with `keeps: none`) -> INVALID (capability guard); a complete [major]/[blocker]
//     WASTE line -> CHANGES_REQUESTED
//   - otherwise the critic's verdict stands
// --free marks the review as done on a free model: an APPROVED becomes APPROVED_FREE
// (the ticket may reach READY but needs a paid critic / senior / human before boarding).
// Prints JSON {effective, critic, overridden, reasons, unrequested, majors, resolved, waste}; exit 0 APPROVED*,
// 1 CHANGES_REQUESTED, 2 INVALID.
import "./no-window.mjs"; // hide console windows of every child process (Windows)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function gate(text, { free = false } = {}) {
  const t = String(text || "").replace(/\r\n/g, "\n");
  const v = t.match(/^\s*VERDICT:\s*(APPROVED|CHANGES_REQUESTED)\b/m);
  const critic = v ? v[1] : null;
  const reasons = [];
  if (!critic) return { effective: "INVALID", critic, overridden: false, reasons: ["no VERDICT line"], unrequested: [], majors: [], resolved: [], waste: [] };

  // BLAST RADIUS section: from its heading to the first numbered finding / SENIOR_REVIEW / blank-then-non-bullet.
  // A blast-line entry is a list item whose first content word is a tag (`UNREQUESTED`/`unchanged`/`intended`):
  // a bullet (`-`, `*`, `+`) is always collected; any leading skip unit — a checkbox, a non-letter
  // character, or a single-letter list marker (`a.`/`a)`) — opens a line, then zero or more skip units
  // may precede the tag, so decorated bullets (`• UNREQUESTED`, `[x] UNREQUESTED`, `❌ UNREQUESTED`) and
  // decorated numbered lines (`1. **UNREQUESTED**`, `a) UNREQUESTED`) are collected too. Numbered findings
  // (`1. [minor] ...`) and `1. none` / `1. No findings` / `1. (none)` placeholders stay findings because
  // their first content word is not a tag. The loop has no optional nested quantifier, so it is linear and
  // cannot backtrack exponentially on spaced decoration runs.
  const SKIP = String.raw`(?:\[[xX]\]|[^\p{L}]|[a-zA-Z][.)])`;
  // One skip unit before the first word: checkbox, any non-letter character, or single-letter marker.
  const BLAST_LINE = new RegExp(
    String.raw`^\s*(?:[-*+]\s|(?:\[[xX]\]|[^\p{L}\s]|[a-zA-Z][.)])${SKIP}*(?:UNREQUESTED|unchanged|intended)(?![A-Za-z0-9]))`,
    "iu"
  );
  const lines = t.split("\n");
  // BLAST RADIUS heading: the uppercase `BLAST RADIUS` line wins, so a reviewer's
  // prose "Blast radius: …" (mixed case) above the real heading can no longer
  // shadow it and gate a valid reply INVALID. Otherwise fall back to the first
  // case-insensitive match after the VERDICT line — prose before the verdict never
  // matches, and prose between verdict and heading still loses to the uppercase
  // heading. Replies without prose are unchanged.
  const HEADING_RE = /^\s*\**BLAST RADIUS:?\**/;          // case-sensitive uppercase
  const PROSE_RE = /^\s*\**BLAST RADIUS:?\**/i;            // case-insensitive fallback
  const VERDICT_LINE = /^\s*VERDICT:/i;
  let start = lines.findIndex((l) => HEADING_RE.test(l));
  if (start < 0) {
    const verdictAt = lines.findIndex((l) => VERDICT_LINE.test(l));
    const scanFrom = verdictAt >= 0 ? verdictAt + 1 : 0;
    start = lines.findIndex((l, i) => i >= scanFrom && PROSE_RE.test(l));
  }
  const entries = [];
  if (start >= 0) {
    for (let i = start + 1; i < lines.length; i++) {
      const l = lines[i];
      if (BLAST_LINE.test(l)) entries.push(l.trim());
      else if (/^\s*$/.test(l)) continue;
      else break;
    }
  }
  if (start < 0 || !entries.length) {
    return { effective: "INVALID", critic, overridden: true, reasons: ["no BLAST RADIUS entries (caller trace is mandatory)"], unrequested: [], majors: [], resolved: [], waste: [] };
  }

  // TOKEN SURFACE section: heading line `TOKEN SURFACE:` alone on its line (a plain-text heading; a
  // `## TOKEN SURFACE` markdown heading is intentionally not accepted). Entries are collected from the
  // line after the heading: blank lines are skipped, each line matching
  //   /^\s*[-*+]\s+[*_`\[(]*(ok|tradeoff|waste)(?![A-Za-z0-9])/i
  // is an entry, and the loop stops at the first other non-blank line. No heading or zero entries -> INVALID.
  // A WASTE entry (tag `waste`, any case) that also contains [major] or [blocker] (any case) is a blocking
  // candidate: it must carry a non-empty `try:` field AND a non-empty `keeps:` field. A blocking candidate
  // missing either -> INVALID (capability guard). Otherwise collect trimmed blocking lines in `waste`;
  // when non-empty -> CHANGES_REQUESTED via the reason below. WASTE without [major]/[blocker], tradeoff
  // and ok never change the verdict.
  const TS_HEADING = /^\s*\**TOKEN SURFACE:?\**\s*$/i;
  const TS_ENTRY = /^\s*[-*+]\s+[*_`\[(]*(ok|tradeoff|waste)(?![A-Za-z0-9])/i;
  const HAS_TRY = /\btry:\s*\S/i;
  const HAS_KEEPS = /\bkeeps:\s*\S/i;
  const KEEPS_NONE = /\bkeeps:\s*(none|nothing|-)?\s*(—|$)/i;
  const tsStart = lines.findIndex((l) => TS_HEADING.test(l));
  const waste = [];
  const tsEntries = [];
  if (tsStart >= 0) {
    for (let i = tsStart + 1; i < lines.length; i++) {
      const l = lines[i];
      if (/^\s*$/.test(l)) continue;
      if (!TS_ENTRY.test(l)) break;
      tsEntries.push(l.trim());
      const tag = l.match(TS_ENTRY)[1].toLowerCase();
      if (tag === "waste" && (/\[major\]/i.test(l) || /\[blocker\]/i.test(l))) {
        const hasTry = HAS_TRY.test(l);
        const hasKeeps = HAS_KEEPS.test(l);
        const keepsNone = KEEPS_NONE.test(l);
        if (!(hasTry && hasKeeps && !keepsNone)) {
          return { effective: "INVALID", critic, overridden: true, reasons: ["WASTE [major] line without try:/keeps: (capability guard)"], unrequested: [], majors: [], resolved: [], waste: [] };
        }
        waste.push(l.trim());
      }
    }
  }
  if (tsStart < 0 || tsEntries.length === 0) {
    return { effective: "INVALID", critic, overridden: true, reasons: ["no TOKEN SURFACE entries (token surface check is mandatory)"], unrequested: [], majors: [], resolved: [], waste: [] };
  }
  // New format: the blast line's FIRST word is its tag. Before reading it, strip a leading decoration
  // run (bullet, list numbering, checkbox, emoji/symbol, emphasis/bracket openers), repeated in any
  // order with whitespace between. UNREQUESTED (any case) as the first word -> the line counts as
  // UNREQUESTED, whatever follows (fail safe). unchanged/intended as the first word, closed by
  // emphasis/brackets
  // (`*`, `_`, backtick, `]`, `)`) then followed by a separator (` — ` ` – ` ` -- ` ` - ` `:` `|`)
  // or end of line -> the line does NOT count, whatever the rest says.
  // Transition (old format): any other line (first word not a tag, or unchanged/intended followed by
  // ordinary words) is judged by today's rule unchanged — the separator walk plus the no-dash
  // fail safe. Files are gated when they are recorded (board round, board signoff, desk verdict,
  // oc-worker receipt): a findings file written on the old contract (no VERDICT line, no BLAST RADIUS
  // entries, or no TOKEN SURFACE entries) gates INVALID after this ships — intended, the critic is re-run.
  const MENTION = /(?<![A-Za-z0-9])UNREQUESTED(?![A-Za-z0-9])/;
  const SEP = / — | – | -- | - |: /g;
  const KNOWN = /^[*_`\[(]*(unchanged|intended|UNREQUESTED)(?![A-Za-z0-9])/;
  // Leading decoration run, repeated in any order, whitespace allowed between:
  // checkbox, any non-letter character, or single-letter list marker (`a.`/`a)`).
  const DECOR = new RegExp(`^${SKIP}*`, "u");
  const TAG = /^[A-Za-z]+/;
  const IS_TAG = /^(unchanged|intended|UNREQUESTED)$/i;
  const IS_UNREQ = /^UNREQUESTED$/i;
  const CLOSE = /^[*_`\]\)]*/;
  // After closing emphasis, a separator closes the tag only with whitespace around it:
  // end of line, `: ` / `| `, or whitespace + dash + whitespace/end. A bare `-`/`—`
  // glued to the tag (e.g. `unchanged-callers.mjs`) is NOT a separator — that keeps
  // old-format caller names like `unchanged-callers` from being misread as benign tags.
  const TAG_CLOSE = /^(?:\s*$|\s*[:|](?:\s|$)|\s+(?:—|–|--|-)(?:\s|$))/;
  const isUnrequested = (e) => {
    const body = e.replace(DECOR, "");
    const first = body.match(TAG);
    const tag = first ? first[0] : "";
    if (IS_TAG.test(tag)) {
      if (IS_UNREQ.test(tag)) {
        // "- UNREQUESTED — none found." is NO tag: the whole remainder after the tag is `none`/`none found`.
        // Anything more (`none; a.js:3 …`) still counts.
        const rest = body.slice(tag.length).replace(CLOSE, "").replace(/^[\s:|—–-]+/, "").trim();
        if (/^none(\s+found)?\s*[.,;:!?)\]}'"—–-]*$/i.test(rest)) return false;
        return true; // rule 2: UNREQUESTED first word -> counts, whatever follows
      }
      // rule 3: unchanged/intended first word, closed then separator/EOL -> does not count
      const closed = body.slice(tag.length).replace(CLOSE, "");
      if (TAG_CLOSE.test(closed)) return false;
      // unchanged/intended followed by ordinary words -> fall through to the transition (old format)
    }
    // Transition (old format): the separator walk plus the no-dash-separator fail safe.
    if (!MENTION.test(e)) return false;
    let dash = false, benign = false;
    for (const m of e.matchAll(SEP)) {
      const colon = m[0] === ": ";
      if (!colon) dash = true;
      if (colon && benign) continue;
      const k = e.slice(m.index + m[0].length).trimStart().match(KNOWN);
      if (!k) continue;
      if (k[1] === "UNREQUESTED") return true;
      if (!colon) benign = true;
    }
    return !dash;
  };
  const unrequested = entries.filter(isUnrequested);
  // A numbered [blocker]/[major] line that recaps an earlier finding as FIXED/RESOLVED is resolved,
  // not open (belt and braces for critics that ignore the RESOLVED: contract): after the tag it must
  // reference a prior finding (`r<N> finding <M>`, `r<N>#<M>`, `r<N> #<M>`, case-insensitive) AND carry
  // an uppercase `FIXED` or `RESOLVED` word AND carry no negation (`NOT FIXED`, `not fixed`, `UNFIXED`,
  // `unresolved`, `NOT RESOLVED`, `still open`, `remains`, `left open`, `regressed`/`regression`,
  // `partially`, case-insensitive). Anything else stays an
  // open finding, exactly as today; in particular a line without a prior-finding reference is never
  // exempted, even if it contains "fixed". `RESOLVED:` section lines are not numbered, so the majors
  // regex already skips them.
  // MAJOR matches a numbered/bulleted [blocker]/[major] finding in any accepted form:
  // `1. [major]`, `1. **[major]**`, `- [major]`, `1) [major]` (and blocker equivalents).
  // MAJOR_LINE and MAJOR_TAG used to be two copies differing only in capture group, which
  // let them drift. One constant keeps them in sync. The leading decoration run (number or
  // bullet plus optional emphasis around the tag) is consumed, so `l.replace(MAJOR, "")`
  // in isResolved*/isResolvedRecap starts at the finding text.
  const MAJOR = /^\s*(?:\d+[.)]|[-*+])\s*(?:\*\*|\*|_)?\[(?:blocker|major)\](?:\*\*|\*|_)?/i;
  const PRIOR_REF = /\br\d+\s*(?:finding\s+\d+|#\s*\d+)/i;
  const DONE_WORD = /\b(?:FIXED|RESOLVED)\b/;
  const NEGATION = /not\s+(?:fixed|resolved)|\bunfixed\b|\bunresolved\b|\bstill\s+open\b|\bremains\b|\bleft\s+open\b|\bregress(?:ed|ion)\b|\bpartially\b/i;
  const isResolvedRecap = (l) => {
    const after = l.replace(MAJOR, "");
    return PRIOR_REF.test(after) && DONE_WORD.test(after) && !NEGATION.test(after);
  };
  // EGM-revised: a numbered [major]/[blocker] line the critic re-lists as fixed is resolved too —
  // no prior-finding reference needed, but the fixed/resolved word must follow the first status
  // separator (` — ` ` – ` ` -- ` ` - `), optionally preceded by `still ` / `now ` and wrapped in
  // `**`/`*`/`_`, and closed by `:`, ` — `, `.`, `,` or end of line.
  const RESOLVED_FIXED = /^(?:still\s+|now\s+)?(?:\*\*|\*|_)?(fixed|resolved)(?:\*\*|\*|_)?(?::| — |\.|,|$)/i;
  // Negations that reopen a fixed-marked line, checked on the text after the tag, whole words,
  // any case. `still open` stays in the whole-line set (NEGATION); `still fails|failing|broken|crashes`
  // live here. `regress*`/`reopen*` match regressed/reopened etc. `only`/`except`/`remaining` reopen a
  // fixed-marked line too (`fixed. Only on the read path`, `fixed, except on Windows`, `resolved.
  // Remaining: the upload path`).
  const AFTER_MARKER_NEG = /\bbut\b|\bhowever\b|\bnot\b|\bonly\b|\bexcept\b|\bremaining\b|\bremains\b|\bunfixed\b|\bunresolved\b|\bmissing\b|\buntouched\b|\bincomplete\b|\bregress\w*|\breopen\w*|\bbroken\b|\bstill\s+(?:open|fails|failing|broken|crashes)\b/i;
  const isResolvedFixedMarked = (l) => {
    const stripped = l.replace(/`[^`]*`/g, ""); // (a) code spans never count as negation
    if (NEGATION.test(stripped)) return false; // (c) whole line: existing negations
    const after = stripped.replace(MAJOR, "");
    if (AFTER_MARKER_NEG.test(after)) return false; // (c) text after the tag
    const sep = / — | – | -- | - /.exec(after); // (b) first status separator only
    if (!sep) return false;
    return RESOLVED_FIXED.test(after.slice(sep.index + sep[0].length));
  };
  const isResolved = (l) => isResolvedRecap(l) || isResolvedFixedMarked(l);
  const numbered = lines.filter((l) => MAJOR.test(l)).map((l) => l.trim());
  const resolved = numbered.filter(isResolved);
  const majors = numbered.filter((l) => !isResolved(l));
  if (unrequested.length) reasons.push(`${unrequested.length} UNREQUESTED caller change(s)`);
  if (majors.length) reasons.push(`${majors.length} blocker/major finding(s)`);
  if (waste.length) reasons.push(`${waste.length} major WASTE token finding(s)`);

  let effective = reasons.length ? "CHANGES_REQUESTED" : critic;
  if (effective === "APPROVED" && free) effective = "APPROVED_FREE";
  return { effective, critic, overridden: effective.replace("_FREE", "") !== critic, reasons, unrequested, majors, resolved, waste };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  if (!file) {
    console.error("usage: verdict-gate.mjs <findings.md> [--free]");
    process.exit(2);
  }
  const r = gate(fs.readFileSync(file, "utf8"), { free: process.argv.includes("--free") });
  console.log(JSON.stringify(r));
  process.exit(r.effective.startsWith("APPROVED") ? 0 : r.effective === "CHANGES_REQUESTED" ? 1 : 2);
}
