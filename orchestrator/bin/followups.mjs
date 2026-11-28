#!/usr/bin/env node
// Follow-ups at the end of a stream: read a plan's `## Handoff` section, find its follow-up
// lists and mark items ticketed/deferred. Pure functions plus a CLI; no network.
//
//   node followups.mjs list --plan <p> [--repo <dir>] [--json]
//   node followups.mjs mark --plan <p> --item <n>[,<n>…] (--ticket <id> | --defer "<reason>")
//
// Exit codes: 0 ok; 2 usage; 3 plan file not found; 4 item out of range / conflicting marker
//             (all-or-nothing: nothing is written when any requested item fails).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

// ---------------------------------------------------------------- pure parsing

// A header line (inside a Handoff section, case-insensitive). Either:
//   - a heading of at least 3 `#` whose text contains `follow-ups` / `followups`
//   - a line where the word `follow-ups` / `followups` starts the line (after an optional
//     bullet, optional `**`, and at most three qualifier words such as New / Optional /
//     Candidate / Desk). A label such as `Next: … Follow-ups: …` is NOT a header.
const HEADER_HEADING_RE = /^#{3,6}\s.*\bfollow[- ]?ups\b/i;
const HEADER_LINE_RE = /^(\s*)(?:[-*]\s+|\d+[.)]\s+)?(?:\*\*)?(?:[a-z0-9]+\s+){0,3}follow[- ]?ups\b/i;

// Marker regexes (NOT end-anchored: text after a marker is ignored; the LAST marker wins).
const TICKET_RE = /(?:→|->)\s*tickets?\s+([a-z0-9][a-z0-9-]*(?:\s*,\s*[a-z0-9][a-z0-9-]*)*)/g;
const DEFERRED_RE = /(?:→|->)\s*deferred:\s*(.+)/g;

const SECTION_START_RE = /^## Handoff\b/;
const SECTION_END_RE = /^## /;
const FOLLOWUPS_MENTION_RE = /\bfollow[- ]?ups\b/i;
const BULLET_RE = /^(\s*)(?:[-*]\s+|\d+[.)]\s+)/;

function lineIndent(line) {
  const m = /^\s*/.exec(line);
  return m ? m[0].length : -1;
}

function itemText(lines) {
  // Text = physical lines trimmed and joined with one space; bullet marker removed from the first line.
  const first = lines[0].replace(BULLET_RE, "").trim();
  const rest = lines.slice(1).map((l) => l.trim());
  return [first, ...rest].filter(Boolean).join(" ");
}

function markerState(text) {
  // State comes from the LAST marker in the item text (text after it is ignored).
  let last = null; // {index, kind}
  let m;
  TICKET_RE.lastIndex = 0;
  while ((m = TICKET_RE.exec(text)) !== null) {
    if (last === null || m.index > last.index) last = { index: m.index, kind: "ticket", match: m };
  }
  DEFERRED_RE.lastIndex = 0;
  while ((m = DEFERRED_RE.exec(text)) !== null) {
    if (last === null || m.index > last.index) last = { index: m.index, kind: "deferred", match: m };
  }
  if (last === null) return { state: "open", ids: [], reason: null };
  if (last.kind === "ticket") {
    return { state: "ticketed", ids: last.match[1].split(/\s*,\s*/).map((s) => s.trim()).filter(Boolean), reason: null };
  }
  return { state: "deferred", ids: [], reason: last.match[1].trim() };
}

/** Parse a plan's Handoff section into follow-up items. Items carry private `_lineStart`/`_lastLine`
 *  indices into the full text's line array (used by markFollowups). */
export function parseFollowups(text) {
  const lines = text.split(/\r?\n/);
  let sectionStart = -1;
  for (let i = 0; i < lines.length; i++) {
    if (SECTION_START_RE.test(lines[i])) { sectionStart = i; break; }
  }
  if (sectionStart === -1) return { items: [], warnings: [] };

  let sectionEnd = lines.length;
  for (let i = sectionStart + 1; i < lines.length; i++) {
    if (SECTION_END_RE.test(lines[i])) { sectionEnd = i; break; }
  }

  const items = [];
  const warnings = [];
  let n = 0;
  let i = sectionStart;
  while (i < sectionEnd) {
    const line = lines[i];
    const isHeading = HEADER_HEADING_RE.test(line);
    const lineMatch = HEADER_LINE_RE.exec(line);
    if (!isHeading && !lineMatch) {
      if (FOLLOWUPS_MENTION_RE.test(line)) warnings.push({ line: i + 1, text: line });
      i++;
      continue;
    }
    // It is a header.
    const headerTrimmed = line.trim();
    const isBulletHeader = Boolean(lineMatch) && /^\s*[-*]\s/.test(line);
    const headerIndent = isBulletHeader ? lineMatch[1].length : lineIndent(line);

    // List vs inline: the immediately following line is a bullet indented >= header's indent
    // (strictly deeper when the header is itself a bullet).
    const nextLine = lines[i + 1] || "";
    const nextBullet = BULLET_RE.exec(nextLine);
    let isList = false;
    if (nextBullet) {
      const nextIndent = nextBullet[1].length;
      isList = isBulletHeader ? nextIndent > headerIndent : nextIndent >= headerIndent;
    }

    if (isList) {
      const listHeaderIndent = headerIndent;
      // A sibling bullet continues the list when it is deeper than a bullet header (the header
      // itself is a bullet at that indent) or at least as deep as a non-bullet header.
      const validSibling = (bIndent) =>
        isBulletHeader ? bIndent > listHeaderIndent : bIndent >= listHeaderIndent;
      i++; // move past the header to the first candidate bullet
      while (i < sectionEnd) {
        const bl = lines[i];
        if (bl.trim() === "") break; // blank line ends the list
        const bm = BULLET_RE.exec(bl);
        if (!bm) break;
        const bIndent = bm[1].length;
        if (!validSibling(bIndent)) break; // not a sibling bullet of this list
        const itemIndent = bIndent;
        const itemLines = [bl];
        let lastLine = i;
        const itemStart = i;
        i++;
        while (i < sectionEnd) {
          const cl = lines[i];
          if (cl.trim() === "") break; // blank line ends the item
          if (lineIndent(cl) <= itemIndent) break;
          itemLines.push(cl);
          lastLine = i;
          i++;
        }
        n++;
        const rec = Object.assign({ n, header: headerTrimmed, text: itemText(itemLines), missing: null }, markerState(itemText(itemLines)));
        rec._lineStart = itemStart;
        rec._lastLine = lastLine;
        items.push(rec);
        // i now points at the line after the item (a sibling bullet, a blank, or the list end);
        // the inner while re-checks it.
      }
      // i points at the line that ended the list; continue the outer scan there.
      continue;
    }

    // Inline item: text is everything after the first `:` that follows the label, plus continuations.
    const afterLabel = line.replace(/^.*?follow[- ]?ups\b/i, "");
    const colon = afterLabel.indexOf(":");
    let itemTextStr = colon === -1 ? "" : afterLabel.slice(colon + 1);
    const itemStart = i;
    let lastLine = i;
    i++;
    while (i < sectionEnd) {
      const cl = lines[i];
      if (cl.trim() === "") break;
      if (lineIndent(cl) <= headerIndent) break;
      itemTextStr = (itemTextStr ? itemTextStr + " " : "") + cl.trim();
      lastLine = i;
      i++;
    }
    if (itemTextStr.trim() !== "") {
      n++;
      const rec = Object.assign({ n, header: headerTrimmed, text: itemTextStr.trim(), missing: null }, markerState(itemTextStr.trim()));
      rec._lineStart = itemStart;
      rec._lastLine = lastLine;
      items.push(rec);
    }
    // i points at the line that ended the inline item; continue the outer scan there.
    continue;
  }

  return { items, warnings };
}

// ---------------------------------------------------------------- marking

const MARKER_TICKET_PREFIX = " → ticket ";
const MARKER_DEFERRED_PREFIX = " → deferred: ";

function idValid(id) {
  return typeof id === "string" && /^[a-z0-9][a-z0-9-]*$/.test(id);
}

/** Split text into [lineContent, ending] pairs preserving CRLF/LF and a missing final newline. */
function splitLinesKeep(text) {
  const parts = text.split(/(\r?\n)/);
  const out = [];
  for (let k = 0; k < parts.length; k += 2) {
    out.push({ content: parts[k] ?? "", ending: parts[k + 1] ?? "" });
  }
  return out;
}

function trailingWs(content) {
  const m = /(\s*)$/.exec(content);
  return m ? m[1] : "";
}

/**
 * Apply markers to the given item numbers. Returns { text, results } where each result is
 * { n, action: "marked" | "unchanged" }. Throws on usage/range/conflict errors (nothing written).
 */
export function markFollowups(text, itemNumbers, marker) {
  // Dedupe item numbers (preserving first-seen order) so `--item 1,1` marks once, not twice.
  const seen = new Set();
  const numbers = itemNumbers.filter((n) => {
    if (seen.has(n)) return false;
    seen.add(n);
    return true;
  });
  const parsed = parseFollowups(text);
  const byN = new Map(parsed.items.map((it) => [it.n, it]));
  // Validate every item before writing anything (all-or-nothing).
  for (const n of numbers) {
    const it = byN.get(n);
    if (!it) throw new Error(`item ${n} out of range`);
    const existing = it.state;
    const wantTicket = marker.startsWith(MARKER_TICKET_PREFIX);
    const wantDeferred = marker.startsWith(MARKER_DEFERRED_PREFIX);
    if (existing === "open") continue;
    if (existing === "ticketed" && wantTicket && it.ids.length === 1 && it.ids[0] === marker.slice(MARKER_TICKET_PREFIX.length)) continue; // identical marker
    if (existing === "deferred" && wantDeferred && it.reason === marker.slice(MARKER_DEFERRED_PREFIX.length)) continue; // identical marker
    throw new Error(`item ${n} already ${existing}; refusing a different marker`);
  }

  const cells = splitLinesKeep(text);
  const results = [];
  for (const n of numbers) {
    const it = byN.get(n);
    const already =
      (it.state === "ticketed" && marker.startsWith(MARKER_TICKET_PREFIX) && it.ids.length === 1 && it.ids[0] === marker.slice(MARKER_TICKET_PREFIX.length)) ||
      (it.state === "deferred" && marker.startsWith(MARKER_DEFERRED_PREFIX) && it.reason === marker.slice(MARKER_DEFERRED_PREFIX.length));
    if (already) {
      results.push({ n, action: "unchanged" });
      continue;
    }
    const lastLine = cells[it._lastLine];
    const tws = trailingWs(lastLine.content);
    const visible = lastLine.content.slice(0, lastLine.content.length - tws.length);
    lastLine.content = visible + marker + tws;
    results.push({ n, action: "marked" });
  }
  let out = "";
  for (const c of cells) out += c.content + c.ending;
  return { text: out, results };
}

function repoRoot(plan, repoFlag) {
  if (repoFlag) return path.resolve(repoFlag);
  const dir = path.dirname(plan);
  const r = spawnSync("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8", timeout: 5000 });
  if (r.status !== 0 || !r.stdout.trim()) return null;
  return path.dirname(r.stdout.trim());
}

function ticketExists(root, id) {
  try {
    return fs.existsSync(path.join(root, ".opencode", "board", "tickets", id + ".json"));
  } catch { return false; }
}

function attachMissing(items, root) {
  const hasBoard = root && fs.existsSync(path.join(root, ".opencode", "board", "tickets"));
  for (const it of items) {
    if (!hasBoard) { it.missing = null; continue; }
    it.missing = it.ids.filter((id) => !ticketExists(root, id));
    if (it.missing.length === 0) it.missing = [];
  }
}

// ---------------------------------------------------------------- CLI

function parseArgs(argv, accepted) {
  const values = new Map();
  const flags = new Set();
  const allowed = new Set(accepted || []);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new Error(`unexpected argument ${JSON.stringify(arg)}`);
    const key = arg.slice(2);
    if (!allowed.has(key)) throw new Error(`unknown flag --${key}`);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) flags.add(key);
    else { values.set(key, next); i++; }
  }
  return { has: (k) => flags.has(k) || values.has(k), get: (k) => values.get(k) };
}

function usage() {
  console.error(
    "usage: followups.mjs list --plan <p> [--repo <dir>] [--json]\n" +
    "       followups.mjs mark --plan <p> --item <n>[,<n>…] (--ticket <id> | --defer \"<reason>\")\n" +
    "Exit codes: 0 ok; 2 usage; 3 plan file not found; 4 item out of range / conflicting marker"
  );
}

function cmdList(a) {
  const plan = a.get("plan");
  if (!plan) throw new Error("--plan is required");
  if (!fs.existsSync(plan)) {
    console.error(`followups: plan file not found: ${plan}`);
    return 3;
  }
  const repo = a.get("repo");
  const text = fs.readFileSync(plan, "utf8");
  const { items, warnings } = parseFollowups(text);
  attachMissing(items, repo ? path.resolve(repo) : repoRoot(plan));
  const open = items.filter((it) => it.state === "open").length;
  const out = { plan, items: items.map((it) => ({ n: it.n, header: it.header, text: it.text, state: it.state, ids: it.ids, reason: it.reason, missing: it.missing })), open, warnings };
  if (a.has("json")) {
    console.log(JSON.stringify(out));
  } else {
    for (const it of out.items) {
      const cut = it.text.length > 100 ? it.text.slice(0, 100) : it.text;
      console.log(`${it.n}. [${it.state}] ${cut}`);
    }
    console.log(`${open} open`);
    for (const w of warnings) console.error(`followups: warning: line ${w.line}: ${w.text}`);
  }
  return 0;
}

function parseItemList(s) {
  const out = [];
  for (const t of String(s).split(",")) {
    const tok = t.trim();
    if (!tok) continue;
    if (!/^\d+$/.test(tok)) throw new Error(`--item value must be integers, got ${JSON.stringify(tok)}`);
    out.push(Number(tok));
  }
  return out;
}

function cmdMark(a) {
  const plan = a.get("plan");
  if (!plan) throw new Error("--plan is required");
  if (!fs.existsSync(plan)) {
    console.error(`followups: plan file not found: ${plan}`);
    return 3;
  }
  const hasTicket = a.has("ticket");
  const hasDeferred = a.has("defer");
  if (hasTicket === hasDeferred) throw new Error("exactly one of --ticket / --defer is required");
  let marker;
  if (hasTicket) {
    const id = a.get("ticket");
    if (!idValid(id)) throw new Error("ticket id must match [a-z0-9][a-z0-9-]*");
    marker = " → ticket " + id;
  } else {
    const reason = a.get("defer");
    if (reason === undefined || reason === "") throw new Error("--defer requires a non-empty reason");
    marker = " → deferred: " + reason;
  }
  const itemNumbers = parseItemList(a.get("item"));
  if (!itemNumbers.length) throw new Error("--item is required");
  const text = fs.readFileSync(plan, "utf8");
  let result;
  try {
    result = markFollowups(text, itemNumbers, marker);
  } catch (e) {
    console.error(`followups: ${e.message}`);
    return e.exitCode || 4;
  }
  fs.writeFileSync(plan, result.text);
  for (const r of result.results) console.log(`marked ${r.n}: ${r.action === "marked" ? marker : "unchanged"}`);
  return 0;
}

function main(argv) {
  const [cmd, ...rest] = argv;
  let a;
  try {
    switch (cmd) {
      case "list": a = parseArgs(rest, ["plan", "repo", "json"]); break;
      case "mark": a = parseArgs(rest, ["plan", "item", "ticket", "defer"]); break;
      default: throw new Error(`unknown command ${JSON.stringify(cmd)}`);
    }
  } catch (e) { console.error(`followups: ${e.message}`); usage(); return 2; }
  try {
    switch (cmd) {
      case "list": return cmdList(a);
      case "mark": return cmdMark(a);
      default: usage(); return 2;
    }
  } catch (e) {
    console.error(`followups: ${e.message}`);
    return e.exitCode !== undefined ? e.exitCode : 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let code = 2;
  try { code = main(process.argv.slice(2)); } catch (e) { console.error(`followups: ${e.message}`); code = e.exitCode !== undefined ? e.exitCode : 2; }
  process.exit(code);
}
