// ---------------------------------------------------------------------------
// Worker receipt reader — moved from bin/frood-learn.mjs (body unchanged,
// paths now lazy via paths.orchRoot()).
// Also exports the sweep `events()` generator (M1b, plan § Schemas).
// ---------------------------------------------------------------------------

import fs from "fs";
import path from "path";
import { orchRoot } from "./paths.mjs";
import { streamRunDirs, isoToMs, msBound } from "./util.mjs";
import { readStreamEvents } from "./stream.mjs";

function streamsDir() {
  return path.join(orchRoot(), "streams");
}

export function readWorkerReceipts(streamName) {
  const receipts = [];
  for (const dir of streamRunDirs(readStreamEvents(streamName))) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).sort()) {
      if (!/^worker-r\d+\.md\.receipt\.json$/.test(f)) continue;
      try {
        receipts.push(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
      } catch {}
    }
  }
  return receipts;
}

// Time-window sweep over run-done stream events. For each run-done event whose
// `<out>.receipt.json` exists, one run_done row:
//   {at, source:"receipt", session, harness:"opencode", repo:null, stream, kind:"run_done",
//    data:{agent, model, exit, verdict, seconds}, ref:{file}}
// ref.file is the receipt file path. `data` never carries message text.
export function* events({ since = null, until = null } = {}) {
  const sinceMs = msBound(since);
  const untilMs = msBound(until);
  let files;
  try { files = fs.readdirSync(streamsDir()).filter((f) => f.endsWith(".events.jsonl")); } catch { return; }
  files.sort();
  for (const file of files) {
    const stream = file.slice(0, -".events.jsonl".length);
    const p = path.join(streamsDir(), file);
    let content;
    try { content = fs.readFileSync(p, "utf8"); } catch { continue; }
    for (const line of content.split("\n")) {
      if (!line.trim()) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (!e || typeof e !== "object" || e.kind !== "run-done") continue;
      const atMs = isoToMs(e.at);
      if (!atMs) continue;
      const at = new Date(atMs).toISOString();
      if (sinceMs != null && atMs < sinceMs) continue;
      if (untilMs != null && atMs > untilMs) continue;
      const out = e.out;
      if (!out || typeof out !== "string") continue;
      const receiptPath = `${out}.receipt.json`;
      if (process.env.DEBUG_RECEIPTS) console.error("RECEIPTS DEBUG run-done out=", out, "receiptPath=", receiptPath, "exists=", fs.existsSync(receiptPath));
      let receipt;
      try { receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8")); } catch { continue; }
      if (!receipt || typeof receipt !== "object") continue;
      let m = keyStream(String(e.key || ""));
      if (!m) m = stream;
      yield {
        at,
        source: "receipt",
        session: e.session || null,
        harness: "opencode",
        repo: null,
        stream: m,
        kind: "run_done",
        data: {
          agent: receipt.agent,
          model: receipt.model,
          exit: receipt.exit,
          verdict: receipt.verdict,
          seconds: receipt.seconds,
        },
        ref: { file: receiptPath },
      };
    }
  }
}

// Extract the stream from a run key `run:<stream>/<run>:done`.
function keyStream(key) {
  const m = key.match(/^run:([^:/]+)\//);
  return m ? m[1] : null;
}
