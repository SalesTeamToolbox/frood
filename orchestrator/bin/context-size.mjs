#!/usr/bin/env node
// Context guard (owner rule 2026-12-11): how big is this Claude Code session's context right now?
//
//   node bin/context-size.mjs [--session <id>] [--transcript <path>] [--limit <tokens>] [--json]
//
// Reads the session transcript (~/.claude/projects/*/<session>.jsonl; the session id defaults to
// $CLAUDE_CODE_SESSION_ID) and takes the newest main-thread assistant turn's usage:
// context = input_tokens + cache_read_input_tokens + cache_creation_input_tokens. Every turn re-reads that much,
// so an orchestrator past the limit (default 200000, ORCH_CONTEXT_LIMIT overrides) writes its handoff and asks for a
// fresh successor (/frood-orchestrator, Standing rule "Context guard").
// Prints `context: <n>k / <limit>k ok|OVER`. Exit 0 under the limit, 3 over it, 1 when nothing can be read
// (no transcript, no usage) — never blocks work on its own.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_LIMIT = 200_000;

// The newest main-thread (not sidechain) assistant usage in a transcript's text, as context tokens, or null.
export function contextTokens(jsonl) {
  const lines = String(jsonl).split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"usage"')) continue;
    let d;
    try {
      d = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    const u = d && d.type === "assistant" && !d.isSidechain && d.message && typeof d.message === "object" ? d.message.usage : null;
    if (!u || typeof u !== "object") continue;
    const n = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"].reduce((s, k) => s + (Number(u[k]) || 0), 0);
    if (n > 0) return n;
  }
  return null;
}

// ~/.claude/projects/<any>/<session>.jsonl, newest mtime first when several match.
export function findTranscript(session, home = process.env.ORCH_HOME || os.homedir()) {
  const root = path.join(home, ".claude", "projects");
  let best = null;
  let dirs = [];
  try {
    dirs = fs.readdirSync(root);
  } catch {
    return null;
  }
  for (const d of dirs) {
    const p = path.join(root, d, `${session}.jsonl`);
    try {
      const m = fs.statSync(p).mtimeMs;
      if (!best || m > best.m) best = { p, m };
    } catch {
      /* not here */
    }
  }
  return best ? best.p : null;
}

function main(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--json") o.json = true;
    else if (k === "-h" || k === "--help") o.help = true;
    else if (k.startsWith("--")) o[k.slice(2)] = argv[++i];
  }
  if (o.help) {
    const src = fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n");
    process.stdout.write(src.slice(1).filter((l) => l.startsWith("//")).map((l) => l.replace(/^\/\/ ?/, "")).join("\n") + "\n");
    return 0;
  }
  const limit = Number(o.limit || process.env.ORCH_CONTEXT_LIMIT) || DEFAULT_LIMIT;
  const session = o.session || process.env.CLAUDE_CODE_SESSION_ID || "";
  const file = o.transcript || (session ? findTranscript(session) : null);
  let n = null;
  try {
    if (file) n = contextTokens(fs.readFileSync(file, "utf8"));
  } catch {
    n = null;
  }
  if (n == null) {
    process.stderr.write(`context-size: no usage found (${file || "no transcript; pass --session or --transcript"})\n`);
    return 1;
  }
  const over = n > limit;
  if (o.json) process.stdout.write(JSON.stringify({ tokens: n, limit, over, transcript: file }) + "\n");
  else process.stdout.write(`context: ${Math.round(n / 1000)}k / ${Math.round(limit / 1000)}k ${over ? "OVER — write the handoff and ask for a fresh successor" : "ok"}\n`);
  return over ? 3 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
