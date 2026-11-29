// ---------------------------------------------------------------------------
// Desk daemon readers — moved from bin/frood-learn.mjs (bodies unchanged,
// paths now lazy via paths.orchRoot()).
// Also exports the sweep `events()` generator (M1b, plan § Schemas).
// ---------------------------------------------------------------------------

import fs from "fs";
import path from "path";
import { orchRoot } from "./paths.mjs";
import { isoToMs, msBound } from "./util.mjs";

function deskDaemonDir() {
  return path.join(orchRoot(), "desk-daemon");
}

export function readDeskDaemonLogs() {
  const logPath = path.join(deskDaemonDir(), "daemon.log");
  if (!fs.existsSync(logPath)) return [];
  const content = fs.readFileSync(logPath, "utf8");
  return content.split("\n").filter((line) => line.trim());
}

export function readStreamEscalations(streamName) {
  const p = path.join(deskDaemonDir(), "escalations.jsonl");
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, "utf8").split("\n")
    .filter((l) => l.trim())
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((e) => e && e.stream === streamName);
}

// Time-window sweep over the desk escalations log. Yields Event rows per the
// plan schema:
//   {at, source:"desk", session, harness:"desk", repo:null, stream, kind, data, ref:{file, line}}
// kind is "escalation", or "resolve" when the reason names a resolution.
// `data` never carries message text (privacy).
export function* events({ since = null, until = null } = {}) {
  const sinceMs = msBound(since);
  const untilMs = msBound(until);
  const p = path.join(deskDaemonDir(), "escalations.jsonl");
  if (process.env.DEBUG_DESK) console.error("DESK DEBUG p=", p, "exists=", fs.existsSync(p), "HOME=", process.env.HOME);
  let content;
  try { content = fs.readFileSync(p, "utf8"); } catch { return; }
  let lineNo = 0;
  for (const line of content.split("\n")) {
    lineNo += 1;
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e !== "object") continue;
    const atMs = isoToMs(e.at);
    if (!atMs) continue;
    const at = new Date(atMs).toISOString();
    if (sinceMs != null && atMs < sinceMs) continue;
    if (untilMs != null && atMs > untilMs) continue;
    const reason = String(e.reason || "");
    const kind = /^resolved?\b/i.test(reason) ? "resolve" : "escalation";
    yield {
      at,
      source: "desk",
      session: e.session || null,
      harness: "desk",
      repo: null,
      stream: e.stream || null,
      kind,
      data: { key: e.key || null },
      ref: { file: p, line: lineNo },
    };
  }
}
