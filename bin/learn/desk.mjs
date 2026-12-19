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

// Keys this stream has resolved (resolved: true lines in its acks file).
export function readResolvedAckKeys(streamName) {
  const p = path.join(orchRoot(), "streams", `${streamName}.acks.jsonl`);
  if (!fs.existsSync(p)) return new Set();
  const resolved = new Set();
  try {
    fs.readFileSync(p, "utf8").split("\n").forEach((l) => {
      if (!l.trim()) return;
      let e;
      try { e = JSON.parse(l); } catch { return; }
      if (e && e.resolved === true && typeof e.key === "string") resolved.add(e.key);
    });
  } catch {}
  return resolved;
}

// Time-window sweep over the desk daemon log and per-stream acks.
// Yields Event rows per the plan schema:
//   {at, source:"desk", session, harness:"desk", repo:null, stream, kind, data, ref:{file, line}}
// kind is "escalation" (from desk-daemon/escalations.jsonl) or "resolve" (from
// streams/<stem>.acks.jsonl lines with resolved: true). `data` never carries
// message text (privacy).
export function* events({ since = null, until = null, orch = orchRoot(), skip = () => false } = {}) {
  const sinceMs = msBound(since);
  const untilMs = msBound(until);
  // Escalations: one row per line in desk-daemon/escalations.jsonl.
  // `skip` guards only this read: a `metaExclusions` entry that names the
  // escalations file must not also suppress the per-stream ack resolutions
  // below (each ack file is individually skip-guarded at its own read).
  const escalations = path.join(orch, "desk-daemon", "escalations.jsonl");
  try {
    if (!skip(escalations)) {
      const content = fs.readFileSync(escalations, "utf8");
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
        yield {
          at,
          source: "desk",
          session: e.session || null,
          harness: "desk",
          repo: null,
          stream: e.stream || null,
          kind: "escalation",
          data: { key: e.key || null },
          ref: { file: escalations, line: lineNo },
        };
      }
    }
  } catch {}

  // Resolutions: one row per line in streams/<stem>.acks.jsonl with resolved: true.
  let ackFiles;
  try { ackFiles = fs.readdirSync(path.join(orch, "streams")).filter((f) => f.endsWith(".acks.jsonl")); } catch { return; }
  ackFiles.sort();
  for (const file of ackFiles) {
    const stream = file.slice(0, -".acks.jsonl".length);
    const p = path.join(orch, "streams", file);
    if (skip(p)) continue;
    let content;
    try { content = fs.readFileSync(p, "utf8"); } catch { continue; }
    let lineNo = 0;
    for (const line of content.split("\n")) {
      lineNo += 1;
      if (!line.trim()) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (!e || typeof e !== "object" || e.resolved !== true) continue;
      const atMs = isoToMs(e.at);
      if (!atMs) continue;
      const at = new Date(atMs).toISOString();
      if (sinceMs != null && atMs < sinceMs) continue;
      if (untilMs != null && atMs > untilMs) continue;
      yield {
        at,
        source: "desk",
        session: e.session || null,
        harness: "desk",
        repo: null,
        stream,
        kind: "resolve",
        data: { key: e.key || null },
        ref: { file: p, line: lineNo },
      };
    }
  }
}
