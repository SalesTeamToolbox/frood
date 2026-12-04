#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const args = process.argv.slice(2);
const o = {};
for (let i = 0; i < args.length; i++) { if (args[i].startsWith("--")) o[args[i].slice(2)] = args[++i]; }
const callsPath = o.out + ".calls";
try { fs.appendFileSync(callsPath, JSON.stringify({ argv: args, at: new Date().toISOString() }) + "\n"); } catch {}
if (o.out) { try { fs.mkdirSync(path.dirname(o.out), { recursive: true }); } catch {} }
const streamDir = path.join(process.env.ORCH_HOME || os.homedir(), ".config", "orchestrator", "streams");
try { fs.mkdirSync(streamDir, { recursive: true }); } catch {}
const ev = { key: `run:${o.ticket}/worker-r1:queued`, kind: "queued", run: `${o.ticket}/worker-r1`, out: o.out, pid: process.pid, agent: "fake", ticket: path.join(path.dirname(o.out), "ticket.json") };
if (process.env.TS_FAKE_WORKER_MODE === "fail") { process.exit(1); }
try { fs.appendFileSync(path.join(streamDir, `${o.stream}.events.jsonl`), JSON.stringify(ev) + "\n"); } catch {}
process.exit(process.env.TS_FAKE_WORKER_MODE === "fail" ? 1 : 0);
