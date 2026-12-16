// ---------------------------------------------------------------------------
// Board readers — moved from bin/frood-learn.mjs (bodies unchanged).
// Also exports the sweep `events()` generator (M1b, plan § Schemas).
// ---------------------------------------------------------------------------

import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";
import { readStreamEvents } from "./stream.mjs";
import { streamRunDirs, isoToMs, msBound } from "./util.mjs";

// Stream cross-check (default stream run): a ticket on the stream whose branch is
// merged to local main but whose board record has empty rounds/gates/signoffs.
// deniedBoardSessions are sessions whose child review produced a high
// blocked-actions (denied board/handoff write) finding, linked into the finding.
export function streamBoardIntegrityFindings(streamName, deniedBoardSessions) {
  const findings = [];
  for (const dir of streamRunDirs(readStreamEvents(streamName))) {
    let ticket;
    try {
      ticket = JSON.parse(fs.readFileSync(path.join(dir, "ticket.json"), "utf8"));
    } catch {
      continue;
    }
    const { ticket: tid, branch, repo } = ticket || {};
    if (!tid || !branch || !repo) continue;
    let board;
    try {
      board = JSON.parse(fs.readFileSync(path.join(repo, ".opencode", "board", "tickets", `${tid}.json`), "utf8"));
    } catch {
      continue;
    }
    if (!board || typeof board !== "object") continue;
    // Merged = branch is an ancestor of the repo's local main.
    let merged = false;
    try {
      const mb = spawnSync("git", ["-C", repo, "merge-base", "--is-ancestor", branch, "main"], {
        encoding: "utf8",
        timeout: 10000,
      });
      merged = mb.status === 0;
    } catch {
      merged = false;
    }
    if (!merged) continue;
    const rounds = board.rounds, gates = board.gates, signoffs = board.signoffs;
    const empty = Array.isArray(rounds) && rounds.length === 0
      && Array.isArray(gates) && gates.length === 0
      && Array.isArray(signoffs) && signoffs.length === 0;
    if (!empty) continue;
    let detail = `board ticket ${tid} merged with no recorded rounds/gates/signoffs`;
    const evidence = [];
    const linked = deniedBoardSessions.filter(Boolean);
    if (linked.length) {
      detail += `; a board write was denied in session ${linked.join(", ")}`;
      evidence.push(...linked);
    }
    findings.push({
      area: "board",
      focus: `board ticket ${tid}`,
      lens: "board-integrity",
      status: "analyzed",
      severity: "high",
      detail,
      recommendation: "Record the round/gate/signoff on the board ticket (or re-run the blocked board write from a session with permission) so the desk can merge it.",
      evidence,
      source: "session-data",
    });
  }
  return findings;
}

// Time-window sweep over board tickets. For each repo in `repos` (default []),
// `<repo>/.opencode/board/tickets/*.json` history[] entries -> board_step rows.
//   {at, source:"board", session, harness:"train", repo, stream:null, kind, data:{id,cmd,from,to}, ref:{file,path:"history[<i>]"}}
export function* events({ repos = [], since = null, until = null, skip = () => false } = {}) {
  const sinceMs = msBound(since);
  const untilMs = msBound(until);
  // Dedupe by (file, history index) so two streams naming the same repo yield
  // each board step once, even if the repo is listed twice.
  const seen = new Set();
  for (const repo of repos) {
    const ticketsDir = path.join(repo, ".opencode", "board", "tickets");
    let files;
    try { files = fs.readdirSync(ticketsDir).filter((f) => f.endsWith(".json")); } catch { continue; }
    files.sort();
    for (const file of files) {
      const p = path.join(ticketsDir, file);
      if (skip(p)) continue;
      let board;
      try { board = JSON.parse(fs.readFileSync(p, "utf8")); } catch { continue; }
      if (!board || typeof board !== "object" || !Array.isArray(board.history)) continue;
      for (let i = 0; i < board.history.length; i += 1) {
        const key = `${p}\0${i}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const h = board.history[i];
        if (!h || typeof h !== "object") continue;
        const atMs = isoToMs(h.at);
        if (!atMs) continue;
        const at = new Date(atMs).toISOString();
        if (sinceMs != null && atMs < sinceMs) continue;
        if (untilMs != null && atMs > untilMs) continue;
        yield {
          at,
          source: "board",
          session: h.by || null,
          harness: "train",
          repo,
          stream: null,
          kind: "board_step",
          data: { id: h.id, cmd: h.cmd, from: h.from, to: h.to },
          ref: { file: p, path: `history[${i}]` },
        };
      }
    }
  }
}
