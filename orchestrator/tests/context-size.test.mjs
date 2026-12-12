import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { contextTokens, findTranscript } from "../bin/context-size.mjs";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "context-size.mjs");
const turn = (u, extra = {}) => JSON.stringify({ type: "assistant", message: { usage: u }, ...extra });

test("contextTokens: newest main-thread assistant usage; sidechains and junk are skipped", () => {
  const text = [
    turn({ input_tokens: 5, cache_read_input_tokens: 1000, cache_creation_input_tokens: 10 }),
    "not json {\"usage\"",
    turn({ input_tokens: 2, cache_read_input_tokens: 150000, cache_creation_input_tokens: 500 }),
    turn({ input_tokens: 1, cache_read_input_tokens: 9 }, { isSidechain: true }),
  ].join("\n");
  assert.equal(contextTokens(text), 150502);
  assert.equal(contextTokens(""), null);
});

test("cli: exit 0 under the limit, 3 over it, 1 with no transcript", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-size-"));
  const dir = path.join(home, ".claude", "projects", "-some-proj");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "s1.jsonl"), turn({ input_tokens: 2, cache_read_input_tokens: 210000 }) + "\n");
  const env = { ...process.env, ORCH_HOME: home, CLAUDE_CODE_SESSION_ID: "s1", ORCH_CONTEXT_LIMIT: "" };
  assert.equal(findTranscript("s1", home), path.join(dir, "s1.jsonl"));
  const over = spawnSync(process.execPath, [BIN], { env, encoding: "utf8" });
  assert.equal(over.status, 3, over.stderr);
  assert.match(over.stdout, /context: 210k \/ 200k OVER/);
  const ok = execFileSync(process.execPath, [BIN, "--limit", "300000", "--json"], { env, encoding: "utf8" });
  assert.equal(JSON.parse(ok).over, false);
  const none = spawnSync(process.execPath, [BIN, "--session", "nope"], { env, encoding: "utf8" });
  assert.equal(none.status, 1);
});
