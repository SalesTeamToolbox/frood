// ---------------------------------------------------------------------------
// Stream readers — moved from bin/frood-learn.mjs (bodies unchanged, paths now
// lazy via paths.orchRoot()).
// Also exports the sweep `events()` generator (M1b, plan § Schemas).
// ---------------------------------------------------------------------------

import fs from "fs";
import path from "path";
import { orchRoot } from "./paths.mjs";
import { isoToMs, msBound } from "./util.mjs";

function streamsDir() {
  return path.join(orchRoot(), "streams");
}

export function readStreamState(streamName) {
  const streamPath = path.join(streamsDir(), `${streamName}.json`);
  if (!fs.existsSync(streamPath)) return null;
  return JSON.parse(fs.readFileSync(streamPath, "utf8"));
}

export function readStreamEvents(streamName) {
  const eventsPath = path.join(streamsDir(), `${streamName}.events.jsonl`);
  if (!fs.existsSync(eventsPath)) return [];
  return fs.readFileSync(eventsPath, "utf8").split("\n")
    .filter((l) => l.trim())
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
}

export function readStreamHandoffs(streamName) {
  const streamPath = path.join(streamsDir(), `${streamName}.json`);
  if (!fs.existsSync(streamPath)) return null;
  return JSON.parse(fs.readFileSync(streamPath, "utf8"));
}

// Time-window sweep over every ~/.config/orchestrator/streams/*.events.jsonl
// line. Yields Event rows per the plan schema:
//   {at, source:"stream", session, harness:"desk", repo:null, stream, kind, data, ref:{file, line}}
// kind comes from the line's key/kind/event fields: claim, release, child,
// run_start (key ends ":queued"), run_done (kind "run-done"), run_dead.
// Unmapped kinds are skipped. `data` carries only run_done outcome/exit/agent.
export function* events({ since = null, until = null, orch = orchRoot(), skip = () => false } = {}) {
  const sinceMs = msBound(since);
  const untilMs = msBound(until);
  let files;
  try { files = fs.readdirSync(path.join(orch, "streams")).filter((f) => f.endsWith(".events.jsonl")); } catch { return; }
  files.sort();
  for (const file of files) {
    const stream = file.slice(0, -".events.jsonl".length);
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
      if (!e || typeof e !== "object") continue;
      const atMs = isoToMs(e.at);
      if (!atMs) continue;
      const at = new Date(atMs).toISOString();
      if (sinceMs != null && atMs < sinceMs) continue;
      if (untilMs != null && atMs > untilMs) continue;

      const key = String(e.key || "");
      let kind = null;
      let data = {};
      if (key.endsWith(":queued")) {
        kind = "run_start";
        data = { run: e.run || null };
      } else if (e.kind === "run-done") {
        kind = "run_done";
        data = { outcome: e.outcome, exit: e.exit, agent: e.agent, session: e.session || null, run: e.run || null };
      } else if (e.kind === "run-dead") {
        kind = "run_dead";
      } else if (e.event === "claim") {
        kind = "claim";
      } else if (e.event === "release") {
        kind = "release";
      } else if (e.event === "child") {
        kind = "child";
        data = { child: e.session || null, role: e.role || null, harness: e.harness || null };
      }
      if (!kind) continue;
      yield {
        at,
        source: "stream",
        session: e.session || null,
        harness: "desk",
        repo: null,
        stream,
        kind,
        data,
        ref: { file: p, line: lineNo },
      };
    }
  }
}
