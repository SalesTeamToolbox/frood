#!/usr/bin/env node
// Read usage metadata only. A rollout can be large and can end in an incomplete event.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { orchDir } from "./usage.mjs";

const HOUR = 3600000;
const unknown = reason => ({ state: "unknown", reason });
const millis = at => typeof at === "number" ? (at < 1e12 ? at * 1000 : at) : Date.parse(at);

function newestRollout(dir) {
  if (!fs.existsSync(dir)) return null;
  let latest;
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/^rollout-.*\.jsonl$/.test(entry.name)) continue;
    const file = path.join(entry.parentPath, entry.name);
    const time = fs.statSync(file).mtimeMs;
    if (!latest || latest.time < time) latest = { file, time };
  }
  return latest?.file;
}

function latestLimits(file) {
  if (!file || !fs.existsSync(file)) return null;
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(65536);
    let suffix = "";
    for (let end = fs.fstatSync(fd).size; end > 0;) {
      const size = Math.min(end, buffer.length);
      end -= size;
      const n = fs.readSync(fd, buffer, 0, size, end);
      const lines = (buffer.toString("utf8", 0, n) + suffix).split("\n");
      if (end) suffix = lines.shift();
      for (const line of lines.reverse()) {
        if (!line.includes('"rate_limits"')) continue;
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        const limits = event?.rate_limits ?? event?.payload?.rate_limits;
        const at = millis(event?.at ?? event?.timestamp);
        if (Number.isFinite(at) && (limits?.primary || limits?.secondary)) return { at, limits };
      }
    }
    return null;
  } finally { fs.closeSync(fd); }
}

export function readCodexPace(now = Date.now()) {
  try {
    const captured = latestLimits(path.join(orchDir(), "codex-usage.jsonl"));
    const rollout = latestLimits(newestRollout(path.join(os.homedir(), ".codex", "sessions")));
    const sample = !captured || rollout?.at > captured.at ? rollout : captured;
    if (!sample) return unknown("no rate limits");
    const { at, limits } = sample;
    if (now - at > 6 * HOUR) return unknown("stale rate limits");
    const primary = millis(limits.primary?.resets_at) <= now ? null : limits.primary?.used_percent;
    const weekly = limits.secondary?.used_percent;
    const reset = millis(limits.secondary?.resets_at);
    const window = (limits.secondary?.window_minutes ?? 10080) * 60000;
    const elapsed = window - (reset - at);
    const projected = Number.isFinite(weekly) && window > 0 && elapsed >= window * 0.05 && elapsed <= window ? weekly * window / elapsed : null;
    if (!Number.isFinite(primary) && projected === null) return unknown("missing windows");
    const state = primary >= 90 || projected > 100 ? "over" : "under";
    return { state, primary: primary ?? null, weekly: weekly ?? null, projected, at: new Date(at).toISOString() };
  } catch { return unknown("rate limit read failed"); }
}

export function statusLine(p) {
  const pct = value => Number.isFinite(value) ? Math.round(value) + "%" : "?";
  return p.state === "unknown" ? "UNKNOWN " + p.reason :
    `${p.state.toUpperCase()} primary ${pct(p.primary)} wk ${pct(p.weekly)}→${pct(p.projected)}`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const p = readCodexPace();
  console.log(process.argv.includes("--json") ? JSON.stringify(p) : statusLine(p));
}
