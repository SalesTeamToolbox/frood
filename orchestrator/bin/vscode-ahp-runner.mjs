#!/usr/bin/env node
/**
 * vscode-ahp-runner.mjs — CLI that runs one worker or critic turn on Copilot in
 * VS Code (ticket `ahp-m1-runner`, M1 part 2 of 2).
 *
 * Commands (§2):
 *   agents --json
 *   run --dir <ticket-worktree> --prompt <mandate.md> --role worker|critic \
 *       --model <owner-allowed-id|auto> --out <run.out> [--timeout-s 1800] [--idle-s 1200]
 *   resume --session vscodechat_<24hex> --prompt <revision.md> --out <run.out>
 *   cancel --session vscodechat_<24hex> [--wait-ms 30000]
 *
 * All paths absolute. Prompt text is read from a file, never from argv. No
 * connection token or token-bearing URL is accepted on a command line.
 * Diagnostics go to stderr; protocol events go to stdout as NDJSON and to
 * <out>.events.jsonl; <out> holds final response text only;
 * <out>.receipt.json holds terminal status/model/usage/timings.
 *
 * Importable without side effects: the CLI dispatch runs only under IS_MAIN.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { AhpClient } from '@microsoft/agent-host-protocol/client';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  ERROR_CLASS, ERROR_TO_EXIT, AhpError, redact, registerSecret,
  registerSecretsFrom, AhpWsTransport,
} from './vscode-ahp-transport.mjs';
import {
  readRegistry, loadOwnerConfig, selectHost, resolveModel, entryShapeValid, entryIsLive,
} from './vscode-ahp-host.mjs';

// ── IS_MAIN guard ───────────────────────────────────────────────────────

const SELF = fileURLToPath(import.meta.url);
const IS_MAIN = path.resolve(process.argv[1] || '') === SELF;

// ── Time scaling (test-only) ────────────────────────────────────────────

const TIME_SCALE = (() => {
  const n = Number(process.env.ORCH_VSCODE_AHP_TIME_SCALE);
  return Number.isFinite(n) && n > 0 ? n : 1;
})();
if (TIME_SCALE !== 1) {
  process.stderr.write(
    `ahp-runner: ORCH_VSCODE_AHP_TIME_SCALE=${TIME_SCALE} (timers shrunk; test only)\n`,
  );
}
const ms = (n) => Math.max(1, Math.floor(n * TIME_SCALE));

// ── Constants (§2) ──────────────────────────────────────────────────────

const DEFAULT_TIMEOUT_S = 1800;
const DEFAULT_IDLE_S = 1200;
const PROGRESS_MS = 15000;
const CANCEL_CONFIRM_MS = 30000;
const RPC_TIMEOUT_MS = 10000;
const SESSION_TOKEN_PREFIX = 'vscodechat_';
const SESSION_TOKEN_RE = /^vscodechat_[0-9a-f]{24}$/;
const STATE_SUBDIR = '.config/orchestrator/vscode-ahp/sessions';

const DEFAULT_CLASS = 'error';
const DEFAULT_EXIT = ['error', 5];

// ── Orchestrator home / path resolution ─────────────────────────────────

function orchHome() {
  return process.env.ORCH_HOME || os.homedir();
}

function configPath() {
  return path.join(orchHome(), '.config', 'orchestrator', 'vscode-copilot.json');
}

function registryDir() {
  return path.join(orchHome(), '.config', 'Code', 'agent-host', 'local-endpoint', 'entries');
}

function stateDir() {
  return path.join(orchHome(), STATE_SUBDIR);
}

function stateFilePath(token) {
  return path.join(stateDir(), `${token}.json`);
}

function dirUri(dir) {
  return pathToFileURL(path.resolve(dir)).href.replace(/\/$/, '') + '/';
}

function isAbsolute(p) {
  return typeof p === 'string' && path.isAbsolute(p) && p.length > 0;
}

// ── Role policy (sent at createSession; shared with live smoke + tests) ──
//
// Worker: isolation:"folder", mode:"interactive", autoApprove:"default".
// critic:    isolation:"worktree", deny Edit/Write/WebFetch/Mcp, ask Shell.
// worker:    deny WebFetch/Mcp, ask Edit/Shell.
//
// Critic's allow-local-commit is forced false everywhere else.

export function rolePolicy(role) {
  const base = { isolation: 'folder', mode: 'interactive', autoApprove: 'default' };
  if (role === 'critic') {
    return {
      ...base,
      isolation: 'worktree',
      permissions: { allow: [], deny: ['Edit', 'Write', 'WebFetch', 'Mcp'], ask: ['Shell'] },
    };
  }
  return {
    ...base,
    permissions: { allow: [], deny: ['WebFetch', 'Mcp'], ask: ['Edit', 'Shell'] },
  };
}

// Hosts can omit values that the client supplied. Explicit resolved
// values must agree with the critic policy, independent of rule order.
function matchesCriticPolicy(values, policy) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) return false;
  for (const key of ['isolation', 'mode', 'autoApprove']) {
    if (Object.hasOwn(values, key) && values[key] !== policy[key]) return false;
  }
  if (!Object.hasOwn(values, 'permissions')) return true;
  const permissions = values.permissions;
  if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)) return false;
  return Object.entries(policy.permissions).every(([key, rules]) => {
    const actual = permissions[key];
    return Array.isArray(actual) && actual.length === rules.length &&
      rules.every(rule => actual.includes(rule));
  });
}

// ── Prompt file parsing (§2 Allowed commands / Git mutation) ────────────

const TIMEOUT_CMD_RE = /^timeout ([1-9]\d*) (.*)$/s;

function readPrompt(promptPath, role) {
  try { return fs.readFileSync(promptPath, 'utf8'); } catch (err) {
    const message = role === 'worker'
      ? `cannot read prompt file ${promptPath}: ${redact(err.message)}`
      : 'cannot read prompt file';
    throw new AhpError(message, DEFAULT_CLASS);
  }
}

/** Section body between a `## <name>` header and the next `##` header or EOF. */
function sectionBody(text, name) {
  const re = new RegExp(`^## ${escapeRegExp(name)}\\s*$([\\s\\S]*?)(?=^## |$)`, 'm');
  const m = text.match(re);
  return m ? m[1] : '';
}

function escapeRegExp(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/** Allowed command lines: inline-code lines starting `timeout <positive-int> `. */
function parseAllowedCommands(text) {
  const body = sectionBody(text, 'Allowed commands');
  const commands = [];
  if (body) {
    for (const line of body.split(/\r?\n/)) {
      const trimmed = line.trim();
      const m = /^`([^`]*)`$/.exec(trimmed);
      if (!m) continue;
      const cmd = m[1];
      if (TIMEOUT_CMD_RE.test(cmd)) commands.push(cmd);
    }
  }
  return commands;
}

function parseAllowLocalCommit(text, role) {
  if (role === 'critic') return false;
  const body = sectionBody(text, 'Git mutation');
  return /^allow-local-commit:\s*true\s*$/m.test(body);
}

// ── Path mediation helpers ──────────────────────────────────────────────

const GLOB_CHARS = /[*?[\]{}]/;

/** Resolve `p` (relative to dir) and require it to be inside dir, using the
 *  realpath of the nearest existing parent so symlink escapes are caught. */
function resolveInsideDir(dir, p) {
  if (typeof p !== 'string' || p === '') return null;
  const resolved = path.resolve(dir, p);
  const prefix = dir.endsWith(path.sep) ? dir : dir + path.sep;
  if (resolved !== dir && !resolved.startsWith(prefix)) return null;
  // Best-effort symlink-escape guard: realpath both the directory and the
  // resolved target, then require the real target to be inside the real dir.
  // This catches symlinks that point outside the worktree.
  let realDir;
  try { realDir = fs.realpathSync(dir); } catch { realDir = dir; }
  let realTarget;
  try { realTarget = fs.realpathSync(resolved); } catch { realTarget = resolved; }
  const rprefix = realDir.endsWith(path.sep) ? realDir : realDir + path.sep;
  if (realTarget !== realDir && !realTarget.startsWith(rprefix)) return null;
  return resolved;
}

/** Glob-char guard for `git add -- <p>...` paths. */
function pathHasGlob(p) { return GLOB_CHARS.test(p); }

// ── Tool call evaluation (exported; shared with live smoke + tests) ─────

const EDIT_TOOLS = new Set([
  'apply_patch', 'create', 'str_replace_editor', 'edit', 'str_replace', 'insert', 'patch',
]);
const READ_ONLY_TOOLS = new Set(['view', 'list_bash']);
const CRITIC_EDITS = new Set([...EDIT_TOOLS, 'write', 'multiedit', 'Edit', 'Write']);
const TOOL_LABELS = new Set([...CRITIC_EDITS, ...READ_ONLY_TOOLS, 'bash', 'task']);

function patchPaths(text) {
  const paths = [];
  if (typeof text !== 'string') return paths;
  for (const m of text.matchAll(/\*\*\*\s+(?:Update|Add|Delete) File:\s*(\S+)/g)) paths.push(m[1]);
  for (const m of text.matchAll(/\*\*\*\s+Move to:\s*(\S+)/g)) paths.push(m[1]);
  return paths;
}

// AHP sends inline arguments as text. Keep raw patches intact and never
// follow a ContentRef to obtain authorization data from the host.
function inlineArguments(input) {
  if (typeof input !== 'string') return input;
  try {
    const parsed = JSON.parse(input);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {}
  return input;
}

function editPaths(toolName, toolInput) {
  if (typeof toolInput === 'string') return patchPaths(toolInput);
  if (!toolInput || typeof toolInput !== 'object') return [];
  const paths = [];
  if (toolInput.path) paths.push(toolInput.path);
  if (toolInput.filePath) paths.push(toolInput.filePath);
  if (toolInput.file_path) paths.push(toolInput.file_path);
  if (Array.isArray(toolInput.paths)) paths.push(...toolInput.paths);
  if (Array.isArray(toolInput.edits)) {
    for (const ed of toolInput.edits) {
      if (ed && typeof ed === 'object') {
        if (ed.path) paths.push(ed.path);
        if (ed.filePath) paths.push(ed.filePath);
      }
    }
  }
  return paths.filter((p) => typeof p === 'string' && p.length > 0);
}

function normalizeEditTool(toolName, toolInput) {
  if (toolName === 'apply_patch' || toolName === 'patch') return 'patch';
  if (toolName === 'create') return 'write';
  if (Array.isArray(toolInput && toolInput.edits)) return 'multiedit';
  return 'edit';
}

function capString(s, cap) {
  if (typeof s !== 'string') return s;
  return s.length > cap ? s.slice(0, cap) : s;
}

/** Build the `part.state.input` for a tool event: paths preserved (so
 *  worktree-fence.mjs can read them), everything else redacted and capped. */
function toolEventInput(toolName, toolInput) {
  const paths = editPaths(toolName, toolInput);
  const input = {};
  if (paths.length === 1) input.path = paths[0];
  if (paths.length > 0) input.paths = paths;
  if (toolInput && typeof toolInput === 'object') {
    for (const k of ['command', 'filePath', 'file_path', 'oldString', 'newString', 'content']) {
      if (k in toolInput && toolInput[k] != null) {
        input[k] = capString(redact(String(toolInput[k])), 300);
      }
    }
  }
  return input;
}

/** Evaluate a Copilot tool call against the client-side default-deny policy.
 *  Returns { allow, denial, reason }. Default is deny. */
export function evaluateToolCall({ toolName, toolInput, toolCallId }, { worktreeDir, role, allowLocalCommit, allowedCommands }) {
  const denial = (reason) => ({ allow: false, denial: `denial:${reason}`, reason });

  // --- bash: command equals an Allowed commands line (CRLF normalized only) ---
  if (toolName === 'bash') {
    let command = '';
    if (typeof toolInput === 'string') {
      try { command = String(JSON.parse(toolInput).command || ''); } catch { command = toolInput; }
    } else if (toolInput && typeof toolInput === 'object') {
      command = String(toolInput.command || '');
    }
    command = command.replace(/\r\n/g, '\n');
    if (allowedCommands.includes(command)) return { allow: true, denial: null, reason: 'allowed command' };
    // Worker + allow-local-commit: git add / git commit are additionally allowed.
    if (role === 'worker' && allowLocalCommit) {
      const mAdd = /^git add -- (.+)$/.exec(command);
      if (mAdd) {
        const ps = mAdd[1].split(/\s+/).filter(Boolean);
        if (ps.every((p) => !pathHasGlob(p) && resolveInsideDir(worktreeDir, p) != null)) {
          return { allow: true, denial: null, reason: 'git add' };
        }
        return denial('outside-worktree');
      }
      const mCommit = /^git commit -m '([^']*)'$/.exec(command);
      if (mCommit) return { allow: true, denial: null, reason: 'git commit' };
    }
    return denial('command-not-allowed');
  }

  // --- edit-style tools (apply_patch and kin) ---
  if (EDIT_TOOLS.has(toolName)) {
    if (role === 'critic') return denial('read-only');
    const paths = editPaths(toolName, toolInput);
    if (paths.length === 0) return denial('unobservable-path');
    if (paths.some((p) => resolveInsideDir(worktreeDir, p) == null)) return denial('outside-worktree');
    return { allow: true, denial: null, reason: 'in-worktree edit' };
  }

  // --- read-only tools: inside worktree ---
  if (READ_ONLY_TOOLS.has(toolName)) {
    if (role === 'critic') {
      const input = inlineArguments(toolInput);
      if (!input || typeof input !== 'object' || Array.isArray(input) || 'uri' in input) {
        return denial('unobservable-path');
      }
      const paths = editPaths(toolName, input);
      if (toolName === 'view' && paths.length === 0) return denial('unobservable-path');
      if (paths.some(p => resolveInsideDir(worktreeDir, p) == null)) return denial('outside-worktree');
    } else {
      const p = editPaths(toolName, toolInput)[0];
      if (p != null && resolveInsideDir(worktreeDir, p) == null) return denial('outside-worktree');
    }
    return { allow: true, denial: null, reason: 'read-only' };
  }

  // --- task and anything else ---
  return denial('unknown-tool');
}

// ── Token / state file helpers ──────────────────────────────────────────

function makeSessionToken() {
  return SESSION_TOKEN_PREFIX + crypto.randomBytes(12).toString('hex');
}

function ensureStateDir() {
  const dir = stateDir();
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch {}
  try { fs.chmodSync(dir, 0o700); } catch {}
  return dir;
}

function writeStateFile(token, state) {
  ensureStateDir();
  const file = stateFilePath(token);
  fs.writeFileSync(file, JSON.stringify(state, null, 1), 'utf8');
  try { fs.chmodSync(file, 0o600); } catch {}
}

function readStateFile(token) {
  try {
    const raw = fs.readFileSync(stateFilePath(token), 'utf8');
    return JSON.parse(raw);
  } catch { return null; }
}

// Use local transport only. Neither the caller's Git environment nor its
// user configuration should redirect discovery, fetch or checkout.
function snapshotGit(cwd, ...args) {
  return execFileSync('git', [
    '--no-optional-locks', '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
    ...args,
  ], {
    cwd, encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1024 * 1024,
    env: {
      PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0',
      GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
    },
  }).replace(/\n$/, '');
}

function cleanHead(root) {
  if (snapshotGit(root, 'rev-parse', '--show-toplevel') !== root ||
      snapshotGit(root, 'status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none')) {
    throw new Error('invalid or dirty ticket');
  }
  const sha = snapshotGit(root, 'rev-parse', '--verify', 'HEAD^{commit}');
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) throw new Error('invalid HEAD');
  return sha;
}

function prepareSnapshot(ticket, resources) {
  try {
    const root = fs.realpathSync(ticket);
    const reviewedSha = cleanHead(root);
    const parent = fs.mkdtempSync(path.join(fs.realpathSync(ensureStateDir()), 'critic-'));
    resources.snapshot = { parent, reviewedSha };
    fs.chmodSync(parent, 0o700);
    const copy = path.join(parent, 'review');
    const format = reviewedSha.length === 64 ? 'sha256' : 'sha1';
    snapshotGit(parent, 'init', '--template=', '--object-format=' + format, copy);
    // Fetch directly by object ID without a named remote, FETCH_HEAD,
    // local clone hardlinks, alternates, or a link to the ticket's refs.
    snapshotGit(copy, 'fetch', '--depth=1', '--no-tags', '--no-write-fetch-head',
      '--no-recurse-submodules', '--no-auto-maintenance', '--', root, reviewedSha);
    snapshotGit(copy, 'checkout', '--detach', reviewedSha);
    if (cleanHead(copy) !== reviewedSha || cleanHead(root) !== reviewedSha) {
      throw new Error('snapshot mismatch');
    }
    return copy;
  } catch {
    throw new AhpError('critic requires a clean Git ticket root and independent snapshot', ERROR_CLASS.POLICY_UNAVAILABLE);
  }
}

// Register each locally chosen URI before its create request. Even a failed
// request can have created the resource if the response was lost.
async function releaseResources(resources, detached) {
  if (resources.released) return resources.released;
  let safe = !detached;
  if (!detached) {
    for (const [method, channel] of resources.disposals) {
      try {
        const ack = await resources.client.request(method, { channel });
        // AHP disposeChat and disposeSession both have result: null.
        if (ack !== null) safe = false;
      } catch { safe = false; }
    }
  }
  const receipt = {};
  if (resources.snapshot) {
    const { parent, reviewedSha } = resources.snapshot;
    if (safe) {
      try { fs.rmSync(parent, { recursive: true }); } catch { safe = false; }
    }
    receipt.isolation = { mode: 'worktree', reviewedSha, cleanup: safe ? 'removed' : 'retained' };
    if (!safe) receipt.isolation.retainedPath = parent;
  }
  resources.released = receipt;
  return receipt;
}

// ── Event emission & output writers ─────────────────────────────────────

let eventsFd = null;
let outPath = null;

// Keep output failures local so a live turn can finish and publish its
// fence. Report each failed destination once, without raw I/O errors.
const failedOutputs = new Set();

function outputFailed(name) {
  if (failedOutputs.has(name)) return;
  failedOutputs.add(name);
  try { fs.writeSync(2, 'ahp-runner: cannot write ' + name + '\n'); } catch {}
}

function tryOutput(name, write) {
  try { write(); } catch { outputFailed(name); }
}

function openEventsStream() {
  if (!outPath || eventsFd !== null) return;
  // Open synchronously so a missing parent cannot escape setup cleanup
  // via an asynchronous stream error after the host has allocated a chat.
  eventsFd = fs.openSync(outPath + '.events.jsonl', 'w', 0o600);
  try { fs.fchmodSync(eventsFd, 0o600); } catch {}
}

function encodeEvent(event) {
  try { return JSON.stringify(event) + '\n'; }
  catch { outputFailed('event encoding'); return null; }
}

function recordEvent(event) {
  const line = encodeEvent(event);
  if (line && eventsFd !== null && !failedOutputs.has('events')) {
    tryOutput('events', () => fs.writeFileSync(eventsFd, line));
  }
  return line;
}

function emit(event) {
  const line = recordEvent(event);
  if (line && !failedOutputs.has('stdout')) {
    tryOutput('stdout', () => process.stdout.write(line));
  }
}

// Once an outcome has failed, later output errors cannot replace it.
function applyOutputFailure(receipt) {
  if (receipt.exitCode !== 0 || !failedOutputs.size) return false;
  Object.assign(receipt, {
    status: 'error', exitLabel: 'error', exitCode: 5,
    errorClass: DEFAULT_CLASS, errorMessage: 'cannot write turn output',
  });
  return true;
}

async function publishResult(receipt, result) {
  applyOutputFailure(receipt);
  tryOutput('receipt', () => writeReceipt(receipt));
  applyOutputFailure(receipt);

  // Record once before publishing to stdout. If the log fails on this
  // very record, correct the writable receipt and the still-unsent result.
  result.status = receipt.status;
  let line = recordEvent(result);
  if (applyOutputFailure(receipt)) {
    tryOutput('receipt', () => writeReceipt(receipt));
    result.status = receipt.status;
    line = encodeEvent(result);
  }
  if (line && !failedOutputs.has('stdout')) {
    try {
      await new Promise((resolve, reject) => {
        process.stdout.write(line, err => err ? reject(err) : resolve());
      });
    } catch {
      outputFailed('stdout');
      if (applyOutputFailure(receipt)) tryOutput('receipt', () => writeReceipt(receipt));
    }
  }
}

function writeFinalText(text) {
  if (!outPath) return;
  fs.writeFileSync(outPath, text, 'utf8');
}

function writeReceipt(receipt) {
  if (!outPath) return;
  fs.writeFileSync(outPath + '.receipt.json', JSON.stringify(receipt, null, 1), 'utf8');
  try { fs.chmodSync(outPath + '.receipt.json', 0o600); } catch {}
}

function writeFence(reason, session, at) {
  if (!outPath) return;
  fs.writeFileSync(outPath + '.fence.json', JSON.stringify({ reason, session, at }, null, 1), 'utf8');
  try { fs.chmodSync(outPath + '.fence.json', 0o600); } catch {}
}

function exitFor(err) {
  if (err instanceof AhpError) return [err.exitLabel, err.exitCode];
  return DEFAULT_EXIT;
}

// ── Admission & connection ──────────────────────────────────────────────

/** Select the host the state was bound to (resume). The recorded instance
 *  must be live — never fall back to a different live editor. */
function selectRecordedHost(entries, hostIdentity) {
  const hostType = hostIdentity && hostIdentity.type;
  const recordedId = hostIdentity && hostIdentity.instanceId;
  const live = [];
  for (const e of entries) {
    if (!entryShapeValid(e)) continue;
    if (e.type !== hostType) continue;
    if (e.instanceId !== recordedId) continue;
    if (entryIsLive(e)) live.push(e);
  }
  if (live.length === 0) throw new AhpError(
    `recorded agent host ${recordedId} is not live`, ERROR_CLASS.SESSION_UNKNOWN);
  return live[0];
}

/** Connect to a registry entry and run the AHP 1.1.0 initialize handshake. */
async function connectFresh(entry, clientId) {
  registerSecret(entry.connectionToken);
  registerSecretsFrom(entry);
  const transport = new AhpWsTransport(entry.endpoint.path, entry.connectionToken);
  await transport.connect(RPC_TIMEOUT_MS);
  const client = new AhpClient(transport, { requestTimeoutMs: RPC_TIMEOUT_MS });
  client.connect();
  const result = await client.initialize({
    clientId,
    protocolVersions: ['1.1.0'],
    initialSubscriptions: ['ahp-root://'],
  });
  const snapshot = Array.isArray(result.snapshots)
    ? result.snapshots.find((s) => s.resource === 'ahp-root://')
    : undefined;
  const rootState = snapshot && snapshot.state ? snapshot.state : (result.state ?? {});
  registerSecretsFrom(rootState);
  return { client, transport, rootState, serverSeq: result.serverSeq, clientId };
}

/** Re-establish a dropped connection for an existing turn. */
async function reconnectFresh(entry, clientId, lastSeenServerSeq, subscriptions) {
  registerSecret(entry.connectionToken);
  registerSecretsFrom(entry);
  const transport = new AhpWsTransport(entry.endpoint.path, entry.connectionToken);
  await transport.connect(RPC_TIMEOUT_MS);
  const client = new AhpClient(transport, { requestTimeoutMs: RPC_TIMEOUT_MS });
  client.connect();
  const result = await client.reconnect({
    clientId,
    lastSeenServerSeq: lastSeenServerSeq ?? 0,
    subscriptions,
  });
  return { client, transport, result, clientId };
}

function sleep(n) { return new Promise((r) => setTimeout(r, n)); }

const EXIT_TO_LABEL = { 0: 'done', 3: 'no-final-message', 4: 'timeout', 5: 'error', 6: 'no_pool', 7: 'attach-refused', 8: 'not-allowed' };
function labelForExit(code) { return EXIT_TO_LABEL[code] || 'error'; }

// ── Turn execution: one turn per run/resume, no retry loop ──────────────

async function runTurn(opts) {
  const {
    client, entry, clientId, chatUri, sessionUri, turnId, prompt,
    resolvedModel, role, worktreeDir, allowedCommands, allowLocalCommit,
    allowedModels, instanceId, hostType, token, outPath, timeoutMs, idleMs,
  } = opts;

  const resources = opts.resources ?? {
    client, disposals: [['disposeChat', chatUri], ['disposeSession', sessionUri]],
  };
  const turn = {
    terminal: null, finalizing: false,
    finalText: '', parts: new Map(), partOrder: [],
    usage: null, actualModel: null,
    lastSeq: 0, runningTool: false,
    answers: new Map(), denied: new Set(), toolNames: new Map(), aliases: new Map(),
    bypassed: false, bypassReason: null,
    cancelling: false, cancelReason: null, cancelSignal: null,
    processedSeqs: new Set(),
    // toolCallId → { decision, toolName } for calls seen only via an
    // informational toolCallReady (confirmed reason present). A confirmation
    // ready for the same id removes it (consent path, not a bypass). At
    // toolCallComplete an entry still present whose policy decision was deny
    // means the host ran it without asking → policy-bypassed.
    pendingInfo: new Map(),
    instanceId, channel: chatUri, turnId, token,
    startTime: Date.now(),
    timers: { progress: null, idle: null, deadline: null, cancelConfirm: null },
  };
  let resolveTurn, rejectTurn;
  const turnReady = new Promise((resolve, reject) => {
    resolveTurn = resolve;
    rejectTurn = reject;
  });

  openEventsStream();
  emit({ type: 'session', session: token, role, actualModel: null, host: { type: hostType, instanceId } });
  // Usage defaults to null; a chat/usage event overrides it (§2: never estimated).
  emit({ type: 'usage', usage: null });

  const clearTimers = () => {
    for (const k of Object.keys(turn.timers)) {
      if (turn.timers[k]) { clearTimeout(turn.timers[k]); turn.timers[k] = null; }
    }
  };
  const removeSignalHandlers = () => {
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
      try { process.removeListener(sig, signalHandlers[sig]); } catch {}
    }
  };
  const signalHandlers = {};

  const assembleText = () => turn.partOrder.map((id) => (turn.parts.get(id) || {}).text || '').join('');

  const noteText = (partId, content) => {
    let rec = turn.parts.get(partId);
    if (!rec) { rec = { id: partId, text: '' }; turn.parts.set(partId, rec); turn.partOrder.push(partId); }
    rec.text += content;
    emit({ type: 'text', partId, text: content });
    turn.finalText = assembleText();
  };

  const scheduleProgress = () => {
    clearTimeout(turn.timers.progress);
    turn.timers.progress = setTimeout(() => {
      emit({ type: 'progress', elapsed: Math.floor((Date.now() - turn.startTime) / 1000), lastSeq: turn.lastSeq, runningTool: turn.runningTool });
      scheduleProgress();
    }, ms(PROGRESS_MS));
  };

  const scheduleIdle = () => {
    if (turn.runningTool || turn.terminal) { clearTimeout(turn.timers.idle); turn.timers.idle = null; return; }
    clearTimeout(turn.timers.idle);
    turn.timers.idle = setTimeout(() => dispatchCancel('idle'), ms(idleMs));
  };

  const scheduleDeadline = () => {
    clearTimeout(turn.timers.deadline);
    turn.timers.deadline = setTimeout(() => dispatchCancel('deadline'), ms(timeoutMs));
  };

  const scheduleCancelConfirm = () => {
    clearTimeout(turn.timers.cancelConfirm);
    turn.timers.cancelConfirm = setTimeout(() => {
      if (turn.terminal) return;
      terminalize({ status: 'detached-unknown', exitCode: 5, exitLabel: 'detached-unknown', errorClass: DEFAULT_CLASS, reason: 'cancellation not confirmed' });
    }, ms(CANCEL_CONFIRM_MS));
  };

  const dispatchCancel = async (reason, signal) => {
    if (turn.cancelling) return;
    turn.cancelling = true; turn.cancelReason = reason; turn.cancelSignal = signal;
    clearTimeout(turn.timers.idle);
    try { await resources.client.dispatch(chatUri, { type: 'chat/turnCancelled', turnId: opts.turnId, duration: 0 }); } catch {}
    scheduleCancelConfirm();
  };

  const finalize = async (t) => {
    if (turn.terminal || turn.finalizing) return;
    turn.finalizing = true;
    turn.terminal = t;
    clearTimers();
    const cleanup = await releaseResources(resources, t.status === 'detached-unknown');
    removeSignalHandlers();
    const cancellation = turn.cancelling
      ? { requested: true, confirmed: t.cancelConfirmed === true, reason: turn.cancelReason || null, at: new Date().toISOString() }
      : { requested: false, confirmed: false, reason: null, at: null };
    const fence = t.status === 'detached-unknown'
      ? { reason: t.reason, session: token, at: new Date().toISOString() } : null;
    // Persist the fence independently before any normal output, even if
    // the final text, receipt or event destination is unwritable.
    if (fence) tryOutput('fence', () => writeFence(fence.reason, fence.session, fence.at));
    tryOutput('final text', () => writeFinalText(turn.finalText));
    const receipt = {
      ...cleanup,
      schemaVersion: 1, command: 'run', status: t.status,
      exitLabel: t.exitLabel, exitCode: t.exitCode, session: token, role,
      requestedModel: opts.requestedModel, resolvedModel: resolvedModel, actualModel: turn.actualModel,
      usage: turn.usage,
      timings: { createdAt: new Date(turn.startTime).toISOString(), startedAt: new Date(turn.startTime).toISOString(), endedAt: new Date().toISOString(), elapsedMs: Date.now() - turn.startTime },
      cancellation,
      fence,
      instanceDrift: opts.instanceDrift || null,
      sessionConfig: opts.sessionConfig || null,
      errorClass: t.errorClass || null,
      errorMessage: t.message || null,
    };
    await publishResult(receipt, {
      type: 'result', session: token, actualModel: turn.actualModel,
      finalText: turn.finalText, out: outPath || null,
      cancellation, fence,
    });
    resolveTurn({ exitCode: receipt.exitCode, status: receipt.status });
  };

  const terminalize = (t, completed = false) => {
    // Preserve observed bypasses even on host errors or requested cancellation.
    // Detachment still owns the fence and must retain the snapshot.
    const pendingDeny = (completed || t.exitCode === 0) &&
      [...turn.pendingInfo.values()].some(({ decision }) => !decision.allow);
    if (turn.bypassed || pendingDeny) {
      t.errorClass = ERROR_CLASS.POLICY_BYPASSED;
      t.message = 'host bypassed tool policy';
      if (t.status !== 'detached-unknown') {
        t.status = 'error';
        t.exitCode = 5;
        t.exitLabel = 'error';
      }
    }
    return finalize(t).catch(rejectTurn);
  };

  const onSignal = (signal) => { dispatchCancel('signal', signal); };
  signalHandlers.SIGTERM = () => onSignal('SIGTERM');
  signalHandlers.SIGINT = () => onSignal('SIGINT');
  signalHandlers.SIGHUP = () => onSignal('SIGHUP');
  const processAction = async (env) => {
    const seq = env.serverSeq != null ? Number(env.serverSeq) : turn.lastSeq;
    if (seq > turn.lastSeq) turn.lastSeq = seq;
    const key = `${turn.instanceId}|${env.channel}|${seq}`;
    if (turn.processedSeqs.has(key)) return;
    turn.processedSeqs.add(key);
    // Real AHP envelopes wrap the action under `action`; the test fake spreads
    // action fields directly into `params`. Accept both shapes.
    const action = env.action != null ? env.action : (env.type ? env : null);
    if (!action) return;
    if (action.type === 'chat/toolCallConfirmed' && env.rejectionReason != null) return;
    await handleAction(action, env.origin);
  };

  // Never serialize a host-provided ID, arbitrary label, payload or result.
  const lifecycle = (action, phase, fields = {}) => {
    const id = action.toolCallId;
    if (!turn.aliases.has(id)) turn.aliases.set(id, turn.aliases.size + 1);
    const name = turn.toolNames.get(id) ?? action.toolName;
    emit({
      type: 'tool_lifecycle', call: turn.aliases.get(id),
      tool: TOOL_LABELS.has(name) ? name : 'unknown', phase, ...fields,
    });
  };

  const handleAction = async (action, origin) => {
    if (turn.terminal) return;
    const { type } = action;
    switch (type) {
      case 'chat/turnComplete': {
        // Post-turn model check (§2b): the host chooses the concrete model per turn
        // and advertises it in chat/usage (autoModeResolved.chosenModel / modelCall.model).
        // If the actual model is present and not on the owner allowlist, end the run
        // not-allowed/8 with error class model-not-allowlisted. The text is still
        // written to <out>; the receipt says why.
        const allowed = Array.isArray(allowedModels) ? new Set(allowedModels.map(String)) : new Set();
        if (turn.actualModel != null && !allowed.has(String(turn.actualModel))) {
          terminalize({ status: 'not-allowed', exitCode: 8, exitLabel: 'not-allowed', errorClass: ERROR_CLASS.MODEL_NOT_ALLOWLISTED, reason: 'model-not-allowlisted', message: `actual model ${String(turn.actualModel)} is not allowlisted` }, true);
        } else if (turn.finalText && turn.finalText.length > 0) {
          terminalize({ status: 'done', exitCode: 0, exitLabel: 'done' }, true);
        } else {
          terminalize({ status: 'no-final-message', exitCode: 3, exitLabel: 'no-final-message' }, true);
        }
        break;
      }
      case 'chat/turnCancelled':
        if (turn.cancelling) {
          clearTimeout(turn.timers.cancelConfirm);
          if (turn.cancelReason === 'signal') {
            const code = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }[turn.cancelSignal] || 143;
            terminalize({ status: 'cancelled', exitCode: code, exitLabel: 'cancelled', reason: 'signal', cancelConfirmed: true });
          } else {
            terminalize({ status: 'timeout', exitCode: 4, exitLabel: 'timeout', reason: turn.cancelReason || 'deadline', cancelConfirmed: true });
          }
        } else {
          terminalize({ status: 'cancelled', exitCode: 0, exitLabel: 'cancelled' });
        }
        break;
      case 'chat/error': {
        const errClass = Object.hasOwn(ERROR_TO_EXIT, action.errorClass) ? action.errorClass : DEFAULT_CLASS;
        const [label, code] = ERROR_TO_EXIT[errClass] || DEFAULT_EXIT;
        const detail = action.part?.error?.message ?? action.message;
        const message = role === 'worker' && detail
          ? redact(String(detail.markdown ?? detail))
          : 'host reported a chat error';
        terminalize({ status: label, exitCode: code, exitLabel: label, errorClass: errClass, reason: errClass, message });
        break;
      }
      case 'chat/responsePart': {
        const part = action.part;
        if (part && part.kind === 'markdown' && typeof part.content === 'string' && typeof part.id === 'string') {
          noteText(part.id, part.content);
        }
        break;
      }
      case 'chat/delta': {
        if (typeof action.content === 'string' && typeof action.partId === 'string') {
          noteText(action.partId, action.content);
        }
        break;
      }
      case 'chat/usage': {
        turn.usage = action.usage ?? null;
        const u = action.usage;
        if (u && !turn.actualModel) {
          const chosen = u.autoModeResolved && u.autoModeResolved.chosenModel ? String(u.autoModeResolved.chosenModel) : (u.model ? String(u.model) : null);
          if (chosen) turn.actualModel = chosen;
        }
        emit({ type: 'usage', usage: turn.usage });
        break;
      }
      case 'chat/toolCallStart':
        if (action.toolCallId != null && action.toolName) turn.toolNames.set(action.toolCallId, action.toolName);
        lifecycle(action, 'start');
        turn.runningTool = true;
        clearTimeout(turn.timers.idle);
        break;
      case 'chat/toolCallReady': {
        const { toolCallId, confirmed, toolInput, turnId } = action;
        const toolName = (toolCallId != null && turn.toolNames.has(toolCallId)) ? turn.toolNames.get(toolCallId) : '';
        if (typeof confirmed === 'string' && confirmed.length > 0) {
          lifecycle(action, 'info');
          if (turn.answers.has(toolCallId)) break;
          // Informational: never answered. Do not mark bypassed yet — a
          // confirmation ready for the same id means the host asked for
          // consent (normal mediation). Record the policy decision; a deny
          // becomes bypassed only if the call completes without a consent
          // request (checked at toolCallComplete / turnComplete).
          const decision = evaluateToolCall({ toolName, toolInput, toolCallId }, { worktreeDir, role, allowLocalCommit, allowedCommands });
          if (toolCallId != null) turn.pendingInfo.set(toolCallId, { decision, toolName });
          else if (!decision.allow) { turn.bypassed = true; turn.bypassReason = decision.denial; }
          break;
        }
        // Real confirmation request: consent path — not a bypass. Clear any
        // informational pending entry for this id, then answer exactly once.
        if (toolCallId != null) turn.pendingInfo.delete(toolCallId);
        if (turn.answers.has(toolCallId)) break;
        turn.runningTool = true;
        clearTimeout(turn.timers.idle);
        const decision = evaluateToolCall({ toolName, toolInput, toolCallId }, { worktreeDir, role, allowLocalCommit, allowedCommands });
        const approved = decision.allow;
        turn.answers.set(toolCallId, approved);
        if (!approved) turn.denied.add(toolCallId);
        lifecycle(action, 'decision', { outcome: approved ? 'allow' : 'deny' });
        const eventTool = EDIT_TOOLS.has(toolName) ? normalizeEditTool(toolName, toolInput) : toolName;
        emit({ type: 'tool_use', part: { tool: eventTool, state: { status: 'completed', input: toolEventInput(toolName, toolInput), denial: decision.denial } } });
        try {
          await resources.client.dispatch(chatUri, {
            type: 'chat/toolCallConfirmed', turnId: opts.turnId, toolCallId,
            approved, ...(approved ? { confirmed: 'setting' } : { reason: 'denied' }),
            reasonMessage: approved ? undefined : `denied: ${decision.denial}`,
          });
        } catch {}
        break;
      }
      case 'chat/toolCallConfirmed': {
        const { approved, reason, toolCallId } = action;
        let outcome = 'unknown';
        if (approved === true) outcome = 'approved';
        if (approved === false && (reason === 'denied' || reason === 'skipped')) outcome = reason;
        // Any client origin (including another client) is distinct from
        // host policy. Some hosts also echo our response without origin.
        const fromClient = origin != null ||
          (turn.answers.has(toolCallId) && turn.answers.get(toolCallId) === approved);
        lifecycle(action, 'confirmed', { outcome, source: fromClient ? 'client' : 'host' });
        if (outcome === 'denied') {
          turn.denied.add(toolCallId);
          turn.pendingInfo.delete(toolCallId);
        }
        break;
      }
      case 'chat/toolCallComplete': {
        const success = action.result?.success;
        lifecycle(action, 'complete', {
          outcome: success === true ? 'success' : success === false ? 'failure' : 'unknown',
        });
        const forbiddenEdit = role === 'critic' &&
          (CRITIC_EDITS.has(turn.toolNames.get(action.toolCallId)) || CRITIC_EDITS.has(action.toolName));
        if (success === true && (forbiddenEdit || turn.denied.has(action.toolCallId))) {
          turn.bypassed = true;
        }
        turn.runningTool = false;
        scheduleIdle();
        // A call seen only via an informational ready whose policy decision
        // was deny was run by the host without asking → policy-bypassed.
        if (action.toolCallId != null) {
          const pending = turn.pendingInfo.get(action.toolCallId);
          if (pending && !pending.decision.allow) {
            turn.bypassed = true;
            turn.bypassReason = pending.decision.denial;
          }
          turn.pendingInfo.delete(action.toolCallId);
        }
        break;
      }
      default:
        break;
    }
  };

  const drainLoop = async (subscription) => {
    while (turn.terminal === null) {
      let event;
      try {
        // Cancellation can time out without another host event. Wake the
        // reader on finalization instead of reconnecting a detached turn.
        const result = await Promise.race([subscription.next(), turnReady]);
        if (turn.terminal) return 'terminal';
        event = result.done ? undefined : result.value;
      } catch {
        return turn.terminal ? 'terminal' : 'socket-loss';
      }
      if (!event) return 'socket-loss';
      const env = event.params || {};
      if (env.serverSeq != null && Number(env.serverSeq) > turn.lastSeq) turn.lastSeq = Number(env.serverSeq);
      await processAction(env);
      if (turn.terminal) return 'terminal';
    }
    return 'terminal';
  };

  const subscribeChat = async (cl) => (await cl.subscribe(chatUri)).subscription;

  // Subscribe BEFORE dispatching turnStarted so no host-emitted action is lost
  // (the fake host runs its script immediately on turnStarted).
  let cl = client;
  let subscription = await subscribeChat(cl);
  let reconnectAttempts = 0;
  const backoff = [250, 1000, 3000];

  if (resources.setup) {
    await new Promise(resolve => setImmediate(resolve));
    resources.setup.check();
    resources.setup.close();
    resources.setup = null;
  }
  for (const sig of Object.keys(signalHandlers)) process.on(sig, signalHandlers[sig]);

  scheduleProgress();
  scheduleIdle();
  scheduleDeadline();

  // Dispatch the single turn (user message). One turn per run/resume; no retry loop.
  await client.dispatch(chatUri, {
    type: 'chat/turnStarted', turnId: opts.turnId, startedAt: new Date().toISOString(),
    message: { text: prompt, origin: { kind: 'user' }, model: { id: opts.resolvedModel } },
  });

  try {
    for (;;) {
      const result = await drainLoop(subscription);
      if (result === 'terminal') break;
      // Socket loss: reconnect up to 3 times with backoff, then rediscovery.
      if (reconnectAttempts < 3) {
        await sleep(ms(backoff[reconnectAttempts]));
        reconnectAttempts++;
        try {
          const fresh = await reconnectFresh(entry, clientId, turn.lastSeq, [chatUri]);
          cl = resources.client = fresh.client;
          for (const env of (fresh.result.actions || [])) await processAction(env);
          if (turn.terminal) break;
          subscription = await subscribeChat(cl);
          continue;
        } catch {
          continue; // retry next backoff
        }
      }
      // Rediscovery via host selection, then detached-unknown.
      try {
        const entries = await readRegistry(registryDir());
        const config = await loadOwnerConfig(configPath());
        const found = selectRecordedHost(entries, { type: hostType, instanceId });
        if (found && found.endpoint.path !== entry.endpoint.path) {
          const fresh = await reconnectFresh(found, clientId, turn.lastSeq, [chatUri]);
          cl = resources.client = fresh.client;
          for (const env of (fresh.result.actions || [])) await processAction(env);
          if (turn.terminal) break;
          subscription = await subscribeChat(cl);
          reconnectAttempts = 0;
          continue;
        }
      } catch {}
      terminalize({ status: 'detached-unknown', exitCode: 5, exitLabel: 'detached-unknown', errorClass: DEFAULT_CLASS, reason: 'reconnect failed; host gone' });
      break;
    }
  } finally {
    try { await subscription.close(); } catch {}
  }

  return turnReady;
}

// ── Usage text (≤150 tokens) ────────────────────────────────────────────

const USAGE = `Usage: vscode-ahp-runner.mjs <command> [options]

Commands:
  agents --json
  run --dir <abs ticket-worktree> --prompt <abs mandate.md> --role worker|critic --model <id|auto> --out <abs run.out> [--timeout-s 1800] [--idle-s 1200]
  resume --session vscodechat_<24hex> --prompt <abs revision.md> --out <abs run.out>
  cancel --session vscodechat_<24hex> [--wait-ms 30000]

All paths are absolute. Prompt text is read from a file. No token/URL in argv.
Diagnostics to stderr; NDJSON events to stdout and <out>.events.jsonl.
<out> holds final response text only; <out>.receipt.json holds the terminal result.`;

// ── CLI argument parsing ────────────────────────────────────────────────

function usageError(msg) {
  process.stderr.write(`usage: ${msg}\n\n${USAGE}\n`);
  return 2;
}

function parseArgs(argv) {
  const cmd = argv[0];
  const args = { _: cmd };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') { args.json = true; continue; }
    if (a === '--timeout-s') { args.timeoutS = Number(argv[++i]); continue; }
    if (a === '--idle-s') { args.idleS = Number(argv[++i]); continue; }
    if (a === '--wait-ms') { args.waitMs = Number(argv[++i]); continue; }
    if (a === '--dir') { args.dir = argv[++i]; continue; }
    if (a === '--prompt') { args.prompt = argv[++i]; continue; }
    if (a === '--role') { args.role = argv[++i]; continue; }
    if (a === '--model') { args.model = argv[++i]; continue; }
    if (a === '--out') { args.out = argv[++i]; continue; }
    if (a === '--session') { args.session = argv[++i]; continue; }
    throw new Error(`unknown argument: ${a}`);
  }
  return args;
}

// ── Command: agents --json ──────────────────────────────────────────────

async function cmdAgents(args) {
  if (!args.json) return usageError('agents requires --json');
  const entries = await readRegistry(registryDir());
  const config = await loadOwnerConfig(configPath());
  const { entry } = await selectHost(entries, config);
  const { client, transport, rootState } = await connectFresh(entry, `frood-agents-${crypto.randomBytes(6).toString('hex')}`);
  try {
    const agents = Array.isArray(rootState.agents) ? rootState.agents : [];
    const result = {
      schemaVersion: 1,
      protocolVersion: '1.1.0',
      host: { type: entry.type, instanceId: entry.instanceId },
      agents: agents.map((a) => ({
        provider: a.provider,
        displayName: a.displayName,
        capabilities: a.capabilities ?? {},
        models: (Array.isArray(a.models) ? a.models : []).map((m) => ({
          id: m.id, name: m.name ?? null, policyState: m.policyState ?? null,
          supportsVision: m.supportsVision ?? null, maxContextWindow: m.maxContextWindow ?? null,
        })),
      })),
    };
    process.stdout.write(JSON.stringify(result) + '\n');
    return 0;
  } finally {
    try { await client.shutdown(); } catch {}
    try { await transport.close(); } catch {}
  }
}

// ── Command: run ────────────────────────────────────────────────────────

function failRun(outPath, err, token, cleanup = {}, role = 'worker') {
  const [label, code] = exitFor(err);
  if (outPath) {
    try { openEventsStream(); } catch {}
    try { fs.writeFileSync(outPath, '', 'utf8'); } catch {}
  }
  const receipt = {
    schemaVersion: 1, command: 'run', status: label,
    exitLabel: label, exitCode: code, session: token || null, role: null,
    requestedModel: null, resolvedModel: null, actualModel: null, usage: null,
    timings: { endedAt: new Date().toISOString(), elapsedMs: 0 },
    cancellation: { requested: false, confirmed: false, reason: null, at: null },
    fence: null,
    instanceDrift: null,
    sessionConfig: null,
    errorClass: err instanceof AhpError ? err.errorClass : DEFAULT_CLASS,
    errorMessage: err instanceof AhpError ? err.message :
      role === 'worker' ? redact(String(err)) : 'session setup failed',
    ...cleanup,
  };
  if (outPath) tryOutput('receipt', () => writeReceipt(receipt));
  emit({ type: 'result', status: label, session: token || null, actualModel: null, finalText: '', out: outPath || null, cancellation: receipt.cancellation, fence: null });
  process.exit(code);
}

// Keep signal handlers installed until the subscription is ready or
// partial setup has been disposed. No turn exists to cancel during setup.
function guardCriticSetup() {
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  let interrupted = false;
  const interrupt = () => { interrupted = true; };
  for (const signal of signals) process.on(signal, interrupt);
  return {
    check() {
      if (interrupted) throw new AhpError('critic setup interrupted', DEFAULT_CLASS);
    },
    close() {
      for (const signal of signals) process.removeListener(signal, interrupt);
      return interrupted;
    },
  };
}

async function cmdRun(args) {
  const missing = ['dir', 'prompt', 'role', 'model', 'out'].filter((k) => !args[k]);
  if (missing.length) return usageError(`run requires: --${missing.join(' --')}`);
  if (!args.role || !['worker', 'critic'].includes(args.role)) return usageError('run --role must be worker or critic');
  for (const k of ['dir', 'prompt', 'out']) if (!isAbsolute(args[k])) return usageError(`run --${k} must be an absolute path`);

  outPath = args.out;
  const token = makeSessionToken();
  const turnId = `turn-${crypto.randomBytes(4).toString('hex')}`;
  const resources = { disposals: [] };
  try {
    const prompt = readPrompt(args.prompt, args.role);
    if (args.role === 'critic') openEventsStream();
    if (args.role === 'critic') resources.setup = guardCriticSetup();
    const config = await loadOwnerConfig(configPath());
    const selection = await selectHost(await readRegistry(registryDir()), config);
    if (selection.instanceDrift) {
      process.stderr.write(`ahp-runner: instanceDrift recorded=${selection.instanceDrift.recorded} live=${selection.instanceDrift.live}\n`);
    }
    const connection = await connectFresh(selection.entry, `frood-run-${crypto.randomBytes(6).toString('hex')}`);
    const { client, clientId, rootState } = connection;
    resources.client = client;
    const models = Array.isArray(rootState.agents) ? rootState.agents[0]?.models || [] : [];
    const resolved = resolveModel(models, args.model, config.allowedModels);
    const ticket = path.resolve(args.dir);
    resources.setup?.check();
    const worktreeDir = args.role === 'critic' ? prepareSnapshot(ticket, resources) : ticket;
    if (resources.setup) {
      // Let signals queued during synchronous Git operations run.
      await new Promise(resolve => setImmediate(resolve));
      resources.setup.check();
    }
    const workingDirectory = dirUri(worktreeDir);
    const policy = rolePolicy(args.role);
    const sessionConfig = await client.request('resolveSessionConfig', {
      channel: 'ahp-root://', provider: 'copilotcli', workingDirectory,
      config: args.role === 'critic' ? policy : {},
    });
    resources.setup?.check();
    const props = sessionConfig?.schema?.properties;
    if (!props?.permissions || !Array.isArray(props.isolation?.enum) ||
        !props.isolation.enum.includes(policy.isolation) ||
        (args.role === 'critic' && !matchesCriticPolicy(sessionConfig.values, policy))) {
      throw new AhpError('required permissions or isolation unavailable', ERROR_CLASS.POLICY_UNAVAILABLE);
    }

    const sessionUri = `ahp-session:/${token}`;
    const chatUri = `ahp-chat:/${token}`;
    resources.disposals.unshift(['disposeSession', sessionUri]);
    await client.request('createSession', {
      channel: sessionUri, provider: 'copilotcli', workingDirectories: [workingDirectory],
      activeClient: { clientId, tools: [] }, config: policy,
    });
    resources.setup?.check();
    resources.disposals.unshift(['disposeChat', chatUri]);
    await client.request('createChat', { channel: sessionUri, chat: chatUri });

    resources.setup?.check();
    const host = { type: selection.entry.type, instanceId: selection.entry.instanceId };
    const allowedModels = config.allowedModels.map((m) => String(m && m.id));
    const state = {
      schemaVersion: 1, token, sessionUri, chatUri, host,
      role: args.role, requestedModel: resolved.requested, resolvedModel: resolved.resolved,
      allowedModels, worktree: ticket, worktreeUri: dirUri(ticket),
      reviewedSha: resources.snapshot?.reviewedSha,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      lastTurn: null,
    };
    writeStateFile(token, state);

    const result = await runTurn({
      client, transport: connection.transport, entry: selection.entry, resources,
      clientId, chatUri, sessionUri, turnId, prompt, resolvedModel: resolved.resolved,
      role: args.role, worktreeDir, allowedCommands: parseAllowedCommands(prompt),
      allowLocalCommit: parseAllowLocalCommit(prompt, args.role),
      instanceId: host.instanceId, hostType: host.type, token, outPath,
      timeoutMs: (Number.isFinite(args.timeoutS) && args.timeoutS > 0 ? args.timeoutS : DEFAULT_TIMEOUT_S) * 1000,
      idleMs: (Number.isFinite(args.idleS) && args.idleS > 0 ? args.idleS : DEFAULT_IDLE_S) * 1000,
      requestedModel: resolved.requested, allowedModels, sessionConfig: policy,
      instanceDrift: selection.instanceDrift || null,
    });
    state.updatedAt = new Date().toISOString();
    state.lastTurn = { turnId, status: result.status };
    tryOutput('session state', () => writeStateFile(token, state));
    return result.exitCode;
  } catch (err) {
    const cleanup = await releaseResources(resources, false);
    if (resources.setup?.close()) err = new AhpError('critic setup interrupted', DEFAULT_CLASS);
    return failRun(outPath, err, token, cleanup, args.role);
  }
}

// ── Command: resume ─────────────────────────────────────────────────────

async function cmdResume(args) {
  const missing = ['session', 'prompt', 'out'].filter((k) => !args[k]);
  if (missing.length) return usageError(`resume requires: --${missing.join(' --')}`);
  if (!SESSION_TOKEN_RE.test(args.session)) return usageError('resume --session must be vscodechat_<24hex>');
  if (!isAbsolute(args.prompt)) return usageError('resume --prompt must be an absolute path');
  if (!isAbsolute(args.out)) return usageError('resume --out must be an absolute path');

  outPath = args.out;
  const token = args.session;

  const state = readStateFile(token);
  if (!state) return failRun(outPath, new AhpError(`session ${token} not found`, ERROR_CLASS.SESSION_UNKNOWN), token);
  if (state.role !== 'worker') {
    return failRun(outPath, new AhpError('only worker sessions can resume', ERROR_CLASS.SESSION_MISMATCH), token);
  }
  // --role/--dir are optional on resume; when given they must match the stored session.
  if (args.role && state.role !== args.role) return failRun(outPath, new AhpError(`resume role ${args.role} does not match session role ${state.role}`, ERROR_CLASS.SESSION_MISMATCH), token);
  if (args.dir && state.worktree !== path.resolve(args.dir)) return failRun(outPath, new AhpError(`resume worktree ${args.dir} does not match session worktree ${state.worktree}`, ERROR_CLASS.SESSION_MISMATCH), token);

  let prompt;
  try { prompt = readPrompt(args.prompt, state.role); } catch (err) { failRun(outPath, err, token); return; }

  // Re-select the recorded host; it must be live (never fall back to another editor).
  const entries = await readRegistry(registryDir());
  let entry;
  try { entry = selectRecordedHost(entries, state.host); } catch (err) { failRun(outPath, err, token); return; }

  let connection;
  try { connection = await connectFresh(entry, `frood-resume-${crypto.randomBytes(6).toString('hex')}`); } catch (err) { failRun(outPath, err, token); return; }

  // Re-establish the session + chat with the stored URIs (idempotent on the fake host).
  try {
    await connection.client.request('createSession', {
      channel: state.sessionUri, provider: 'copilotcli',
      workingDirectories: [state.worktreeUri],
      activeClient: { clientId: connection.clientId, tools: [] },
      config: { ...rolePolicy(state.role), permissions: { ...rolePolicy(state.role).permissions } },
    });
    await connection.client.request('createChat', { channel: state.sessionUri, chat: state.chatUri });
  } catch (err) { failRun(outPath, err, token); return; }

  writeStateFile(token, { ...state, updatedAt: new Date().toISOString() });
  openEventsStream();

  const resumeTurnId = `turn-${crypto.randomBytes(4).toString('hex')}`;
  const result = await runTurn({
    client: connection.client, transport: connection.transport, entry,
    clientId: connection.clientId, chatUri: state.chatUri, sessionUri: state.sessionUri,
    turnId: resumeTurnId, prompt, resolvedModel: state.resolvedModel,
    role: state.role, worktreeDir: state.worktree,
    allowedCommands: parseAllowedCommands(prompt),
    allowLocalCommit: parseAllowLocalCommit(prompt, state.role),
    instanceId: state.host.instanceId, hostType: state.host.type, token, outPath,
    timeoutMs: DEFAULT_TIMEOUT_S * 1000,
    idleMs: DEFAULT_IDLE_S * 1000,
    requestedModel: state.requestedModel,
    allowedModels: state.allowedModels || [],
    sessionConfig: { ...rolePolicy(state.role), permissions: { ...rolePolicy(state.role).permissions } },
    instanceDrift: null,
  });

  const s2 = readStateFile(token);
  if (s2) {
    s2.updatedAt = new Date().toISOString();
    s2.lastTurn = { turnId: resumeTurnId, status: result.status };
    tryOutput('session state', () => writeStateFile(token, s2));
  }
  process.exit(result.exitCode);
}

// ── Command: cancel ─────────────────────────────────────────────────────

async function cmdCancel(args) {
  if (!args.session) return usageError('cancel requires --session');
  if (!SESSION_TOKEN_RE.test(args.session)) return usageError('cancel --session must be vscodechat_<24hex>');
  const waitMs = Number.isFinite(args.waitMs) && args.waitMs > 0 ? args.waitMs : 30000;

  const token = args.session;
  const state = readStateFile(token);
  if (!state) {
    process.stdout.write(JSON.stringify({ type: 'result', status: 'session-unknown', session: token, exitCode: 7 }) + '\n');
    process.exit(7);
  }
  // Terminal state already: report it idempotently.
  if (state.lastTurn && state.lastTurn.status) {
    process.stdout.write(JSON.stringify({ type: 'result', status: state.lastTurn.status, session: token, exitCode: 0 }) + '\n');
    process.exit(0);
  }

  const entries = await readRegistry(registryDir());
  let entry;
  try { entry = selectRecordedHost(entries, state.host); } catch (err) {
    process.stdout.write(JSON.stringify({ type: 'result', status: 'session-unknown', session: token, exitCode: 7 }) + '\n');
    process.exit(7);
  }

  let connection;
  try { connection = await connectFresh(entry, `frood-cancel-${crypto.randomBytes(6).toString('hex')}`); } catch (err) {
    process.stdout.write(JSON.stringify({ type: 'result', status: 'session-unknown', session: token, exitCode: 7 }) + '\n');
    process.exit(7);
  }

  const turnId = (state.lastTurn && state.lastTurn.turnId) || `cancel-${crypto.randomBytes(4).toString('hex')}`;
  let confirmed = false;
  try {
    const subscription = (await connection.client.subscribe(state.chatUri)).subscription;
    const pump = async () => {
      for await (const event of subscription) {
        if (event && event.params && event.params.action && event.params.action.type === 'chat/turnCancelled') return true;
      }
      return false;
    };
    const pumpPromise = pump();
    await connection.client.dispatch(state.chatUri, { type: 'chat/turnCancelled', turnId, duration: 0 });
    confirmed = await Promise.race([pumpPromise, sleep(waitMs).then(() => false)]);
    try { await subscription.close(); } catch {}
  } catch { confirmed = false; }
  try { await connection.client.request('disposeChat', { channel: state.chatUri }); } catch {}
  try { await connection.client.request('disposeSession', { channel: state.sessionUri }); } catch {}
  try { await connection.client.shutdown(); } catch {}
  try { await connection.transport.close(); } catch {}

  if (confirmed) {
    process.stdout.write(JSON.stringify({ type: 'result', status: 'cancelled', session: token, exitCode: 0 }) + '\n');
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ type: 'result', status: 'detached-unknown', session: token, exitCode: 5 }) + '\n');
  process.exit(5);
}

// ── Main dispatch ───────────────────────────────────────────────────────

if (IS_MAIN) {
  let worker = false;
  (async () => {
    const argv = process.argv.slice(2);
    if (argv.length === 0) return usageError('no command given');
    let args;
    try { args = parseArgs(argv); } catch (err) { return usageError(err.message); }
    const cmd = args._;
    if (cmd === 'run' || cmd === 'resume') {
      // A closed pipe can report EPIPE asynchronously after write returns.
      process.stdout.on('error', () => outputFailed('stdout'));
    }
    worker = cmd === 'resume' || (cmd === 'run' && args.role === 'worker');
    let code;
    if (cmd === 'agents') code = await cmdAgents(args);
    else if (cmd === 'run') code = await cmdRun(args);
    else if (cmd === 'resume') code = await cmdResume(args);
    else if (cmd === 'cancel') code = await cmdCancel(args);
    else return usageError(`unknown command: ${cmd}`);
    process.exit(code);
  })().catch((err) => {
    const message = worker ? redact(String(err)) : 'command failed';
    process.stderr.write(`ahp-runner: ${message}\n`);
    process.exit(1);
  });
}
