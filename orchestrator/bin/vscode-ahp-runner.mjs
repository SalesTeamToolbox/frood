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
// All roles: isolation:"folder", mode:"interactive", autoApprove:"default".
// critic:    deny Edit/WebFetch/Mcp, ask Shell.
// worker:    deny WebFetch/Mcp, ask Edit/Shell.
//
// Critic's allow-local-commit is forced false everywhere else.

export function rolePolicy(role) {
  const base = { isolation: 'folder', mode: 'interactive', autoApprove: 'default' };
  if (role === 'critic') {
    return {
      ...base,
      permissions: { allow: [], deny: ['Edit', 'WebFetch', 'Mcp'], ask: ['Shell'] },
    };
  }
  return {
    ...base,
    permissions: { allow: [], deny: ['WebFetch', 'Mcp'], ask: ['Edit', 'Shell'] },
  };
}

// ── Prompt file parsing (§2 Allowed commands / Git mutation) ────────────

const TIMEOUT_CMD_RE = /^timeout ([1-9]\d*) (.*)$/s;

function readPrompt(promptPath) {
  try { return fs.readFileSync(promptPath, 'utf8'); } catch (err) {
    throw new AhpError(`cannot read prompt file ${promptPath}: ${redact(err.message)}`, DEFAULT_CLASS);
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

function patchPaths(text) {
  const paths = [];
  if (typeof text !== 'string') return paths;
  for (const m of text.matchAll(/\*\*\*\s+(?:Update|Add|Delete) File:\s*(\S+)/g)) paths.push(m[1]);
  for (const m of text.matchAll(/\*\*\*\s+Move to:\s*(\S+)/g)) paths.push(m[1]);
  return paths;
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
    const p = editPaths(toolName, toolInput)[0];
    if (p != null && resolveInsideDir(worktreeDir, p) == null) return denial('outside-worktree');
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

// ── Event emission & output writers ─────────────────────────────────────

/** Writes one NDJSON event to stdout and (when configured) the events file. */
let eventsStream = null;
let outPath = null;

function openEventsStream() {
  if (!outPath || eventsStream) return;
  eventsStream = fs.createWriteStream(outPath + '.events.jsonl', { flags: 'w' });
  try { fs.chmodSync(outPath + '.events.jsonl', 0o600); } catch {}
}

function emit(event) {
  const line = JSON.stringify(event);
  process.stdout.write(line + '\n');
  if (eventsStream) eventsStream.write(line + '\n');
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
    client, transport, entry, clientId, chatUri, sessionUri, turnId, prompt,
    resolvedModel, role, worktreeDir, allowedCommands, allowLocalCommit,
    allowedModels, instanceId, hostType, token, outPath, timeoutMs, idleMs,
  } = opts;

  const turnDeadlineAt = Date.now() + timeoutMs;
  const turn = {
    terminal: null, finalizing: false,
    finalText: '', parts: new Map(), partOrder: [],
    usage: null, actualModel: null,
    lastSeq: 0, runningTool: false,
    answeredIds: new Set(), toolNames: new Map(),
    bypassed: false, bypassReason: null,
    cancelling: false, cancelReason: null, cancelSignal: null,
    processedSeqs: new Set(),
    // toolCallId → { decision, toolName } for calls seen only via an
    // informational toolCallReady (confirmed:"not-needed"). A confirmation
    // ready for the same id removes it (consent path, not a bypass). At
    // toolCallComplete an entry still present whose policy decision was deny
    // means the host ran it without asking → policy-bypassed.
    pendingInfo: new Map(),
    instanceId, channel: chatUri, turnId, token,
    startTime: Date.now(),
    timers: { progress: null, idle: null, deadline: null, cancelConfirm: null },
  };
  let resolveTurn;
  const turnReady = new Promise((res) => { resolveTurn = res; });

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
      finalize({ status: 'detached-unknown', exitCode: 5, exitLabel: 'detached-unknown', errorClass: DEFAULT_CLASS, reason: 'cancellation not confirmed' });
    }, ms(CANCEL_CONFIRM_MS));
  };

  const dispatchCancel = async (reason, signal) => {
    if (turn.cancelling) return;
    turn.cancelling = true; turn.cancelReason = reason; turn.cancelSignal = signal;
    clearTimeout(turn.timers.idle);
    try { await client.dispatch(chatUri, { type: 'chat/turnCancelled', turnId: opts.turnId, duration: 0 }); } catch {}
    scheduleCancelConfirm();
  };

  const finalize = async (t) => {
    if (turn.terminal || turn.finalizing) return;
    turn.finalizing = true;
    turn.terminal = t;
    clearTimers();
    removeSignalHandlers();
    // Dispose chat + session on every exit path except detached-unknown.
    if (t.status !== 'detached-unknown') {
      try { await client.request('disposeChat', { channel: chatUri }); } catch {}
      try { await client.request('disposeSession', { channel: sessionUri }); } catch {}
    }
    const cancellation = turn.cancelling
      ? { requested: true, confirmed: t.status === 'timeout' || t.exitCode === 143 || t.exitCode === 130 || t.exitCode === 129, reason: turn.cancelReason || null, at: new Date().toISOString() }
      : { requested: false, confirmed: false, reason: null, at: null };
    const fence = t.status === 'detached-unknown'
      ? { reason: t.reason, session: token, at: new Date().toISOString() } : null;
    emit({
      type: 'result', status: t.status, session: token, actualModel: turn.actualModel,
      finalText: turn.finalText, out: outPath || null,
      cancellation, fence,
    });
    writeFinalText(turn.finalText);
    writeReceipt({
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
    });
    if (fence) writeFence(fence.reason, fence.session, fence.at);
    resolveTurn({ exitCode: t.exitCode, status: t.status });
  };

  const terminalize = (t) => finalize(t);

  const onSignal = (signal) => { dispatchCancel('signal', signal); };
  signalHandlers.SIGTERM = () => onSignal('SIGTERM');
  signalHandlers.SIGINT = () => onSignal('SIGINT');
  signalHandlers.SIGHUP = () => onSignal('SIGHUP');
  for (const sig of Object.keys(signalHandlers)) process.on(sig, signalHandlers[sig]);

  scheduleProgress();
  scheduleIdle();
  scheduleDeadline();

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
    await handleAction(action);
  };

  const handleAction = async (action) => {
    if (turn.terminal) return;
    const { type } = action;
    switch (type) {
      case 'chat/turnComplete': {
        // Any informational-only call that never got a confirmation request
        // and that our policy would deny is host-bypassed (covers calls with
        // no chat/toolCallComplete event).
        for (const pending of turn.pendingInfo.values()) {
          if (!pending.decision.allow) {
            turn.bypassed = true;
            turn.bypassReason = pending.decision.denial;
            break;
          }
        }
        // Post-turn model check (§2b): the host chooses the concrete model per turn
        // and advertises it in chat/usage (autoModeResolved.chosenModel / modelCall.model).
        // If the actual model is present and not on the owner allowlist, end the run
        // not-allowed/8 with error class model-not-allowlisted. The text is still
        // written to <out>; the receipt says why.
        const allowed = Array.isArray(allowedModels) ? new Set(allowedModels.map(String)) : new Set();
        if (turn.bypassed) {
          terminalize({ status: 'error', exitCode: 5, exitLabel: 'error', errorClass: ERROR_CLASS.POLICY_BYPASSED, reason: 'policy-bypassed', message: 'host auto-approved a call the policy would deny' });
        } else if (turn.actualModel != null && !allowed.has(String(turn.actualModel))) {
          terminalize({ status: 'not-allowed', exitCode: 8, exitLabel: 'not-allowed', errorClass: ERROR_CLASS.MODEL_NOT_ALLOWLISTED, reason: 'model-not-allowlisted', message: `actual model ${String(turn.actualModel)} is not allowlisted` });
        } else if (turn.finalText && turn.finalText.length > 0) {
          terminalize({ status: 'done', exitCode: 0, exitLabel: 'done' });
        } else {
          terminalize({ status: 'no-final-message', exitCode: 3, exitLabel: 'no-final-message' });
        }
        break;
      }
      case 'chat/turnCancelled':
        if (turn.cancelling) {
          clearTimeout(turn.timers.cancelConfirm);
          if (turn.cancelReason === 'signal') {
            const code = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }[turn.cancelSignal] || 143;
            terminalize({ status: 'cancelled', exitCode: code, exitLabel: 'cancelled', reason: 'signal' });
          } else {
            terminalize({ status: 'timeout', exitCode: 4, exitLabel: 'timeout', reason: turn.cancelReason || 'deadline' });
          }
        } else {
          terminalize({ status: 'cancelled', exitCode: 0, exitLabel: 'cancelled' });
        }
        break;
      case 'chat/error': {
        const errClass = (action && action.errorClass) || DEFAULT_CLASS;
        const [label, code] = ERROR_TO_EXIT[errClass] || DEFAULT_EXIT;
        terminalize({ status: label, exitCode: code, exitLabel: label, errorClass: errClass, reason: errClass, message: redact(String(action && (action.message || action))) });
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
        turn.runningTool = true;
        clearTimeout(turn.timers.idle);
        break;
      case 'chat/toolCallReady': {
        const { toolCallId, confirmed, toolInput, turnId } = action;
        const toolName = (toolCallId != null && turn.toolNames.has(toolCallId)) ? turn.toolNames.get(toolCallId) : '';
        if (confirmed === 'not-needed') {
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
        if (toolCallId != null && turn.answeredIds.has(toolCallId)) break;
        if (toolCallId != null) turn.answeredIds.add(toolCallId);
        turn.runningTool = true;
        clearTimeout(turn.timers.idle);
        const decision = evaluateToolCall({ toolName, toolInput, toolCallId }, { worktreeDir, role, allowLocalCommit, allowedCommands });
        const approved = decision.allow;
        const eventTool = EDIT_TOOLS.has(toolName) ? normalizeEditTool(toolName, toolInput) : toolName;
        emit({ type: 'tool_use', part: { tool: eventTool, state: { status: 'completed', input: toolEventInput(toolName, toolInput), denial: decision.denial } } });
        try {
          await client.dispatch(chatUri, {
            type: 'chat/toolCallConfirmed', turnId: opts.turnId, toolCallId,
            approved, confirmed: approved ? 'user-consent' : 'denied-by-policy',
            reasonMessage: approved ? undefined : `denied: ${decision.denial}`,
          });
        } catch {}
        break;
      }
      case 'chat/toolCallComplete':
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
      default:
        break;
    }
  };

  const drainLoop = async (subscription) => {
    while (turn.terminal === null) {
      const remaining = Math.max(1, turnDeadlineAt - Date.now());
      let event;
      try {
        const nextPromise = subscription.next();
        const timer = new Promise((_, rej) => setTimeout(() => rej(new Error('turn-deadline')), remaining));
        const result = await Promise.race([nextPromise, timer]);
        event = result.done ? undefined : result.value;
      } catch {
        return 'socket-loss';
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
  let tp = transport;
  let subscription = await subscribeChat(cl);
  let reconnectAttempts = 0;
  const backoff = [250, 1000, 3000];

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
          cl = fresh.client; tp = fresh.transport;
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
          cl = fresh.client; tp = fresh.transport;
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

function failRun(outPath, err, token) {
  const [label, code] = exitFor(err);
  if (outPath) { openEventsStream(); fs.writeFileSync(outPath, '', 'utf8'); }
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
    errorMessage: err instanceof AhpError ? err.message : redact(String(err)),
  };
  if (outPath) writeReceipt(receipt);
  emit({ type: 'result', status: label, session: token || null, actualModel: null, finalText: '', out: outPath || null, cancellation: receipt.cancellation, fence: null });
  process.exit(code);
}

async function cmdRun(args) {
  const missing = ['dir', 'prompt', 'role', 'model', 'out'].filter((k) => !args[k]);
  if (missing.length) return usageError(`run requires: --${missing.join(' --')}`);
  if (!args.role || !['worker', 'critic'].includes(args.role)) return usageError('run --role must be worker or critic');
  for (const k of ['dir', 'prompt', 'out']) if (!isAbsolute(args[k])) return usageError(`run --${k} must be an absolute path`);

  outPath = args.out;
  const token = makeSessionToken();
  const turnId = `turn-${crypto.randomBytes(4).toString('hex')}`;
  let terminalStatus = null;

  // Admission: owner config.
  let config;
  try { config = await loadOwnerConfig(configPath()); } catch (err) { failRun(outPath, err, token); return; }
  // Admission: host selection.
  const entries = await readRegistry(registryDir());
  let selection;
  try { selection = await selectHost(entries, config); } catch (err) { failRun(outPath, err, token); return; }
  if (selection.instanceDrift) {
    process.stderr.write(`ahp-runner: instanceDrift recorded=${selection.instanceDrift.recorded} live=${selection.instanceDrift.live}\n`);
  }
  // Connect + negotiate (initialize).
  let connection;
  try { connection = await connectFresh(selection.entry, `frood-run-${crypto.randomBytes(6).toString('hex')}`); } catch (err) { failRun(outPath, err, token); return; }
  // Model resolution: requested + pre-turn resolved. Zero sessions on failure.
  let resolved;
  try { resolved = resolveModel(Array.isArray(connection.rootState.agents) ? (connection.rootState.agents[0] && connection.rootState.agents[0].models || []) : [], args.model, config.allowedModels); } catch (err) { failRun(outPath, err, token); return; }
  // Session config (root channel, zero-turn): require permissions + isolation folder.
  let sessionConfig;
  try {
    sessionConfig = await connection.client.request('resolveSessionConfig', {
      provider: 'copilotcli', workingDirectory: dirUri(args.dir), config: {},
    });
  } catch (err) { failRun(outPath, err, token); return; }
  const schema = sessionConfig && sessionConfig.schema ? sessionConfig.schema : {};
  const props = schema && schema.properties ? schema.properties : {};
  if (!props.permissions) {
    failRun(outPath, new AhpError('session config schema lacks permissions', ERROR_CLASS.POLICY_UNAVAILABLE), token); return;
  }
  const isolationProp = props.isolation;
  const isolationOk = isolationProp && Array.isArray(isolationProp.enum) && isolationProp.enum.includes('folder');
  if (!isolationOk) {
    failRun(outPath, new AhpError('session config schema lacks isolation:folder', ERROR_CLASS.POLICY_UNAVAILABLE), token); return;
  }

  // Create session + chat.
  ensureStateDir();
  const worktreeDir = path.resolve(args.dir);
  const activeClient = { clientId: connection.clientId, tools: [] };
  const sessionConfigValue = { ...rolePolicy(args.role), permissions: { ...rolePolicy(args.role).permissions } };
  let sessionUri, chatUri;
  try {
    await connection.client.request('createSession', {
      channel: `ahp-session:/${token}`, provider: 'copilotcli',
      workingDirectories: [dirUri(args.dir)],
      activeClient,
      config: sessionConfigValue,
    });
    await connection.client.request('createChat', { channel: `ahp-session:/${token}`, chat: `ahp-chat:/${token}` });
    sessionUri = `ahp-session:/${token}`;
    chatUri = `ahp-chat:/${token}`;
  } catch (err) { failRun(outPath, err, token); return; }

  // State file: token, session/chat URIs, host identity, role, resolved model, worktree.
  const state = {
    schemaVersion: 1, token, sessionUri, chatUri,
    host: { type: selection.entry.type, instanceId: selection.entry.instanceId },
    role: args.role, requestedModel: resolved.requested, resolvedModel: resolved.resolved,
    allowedModels: config.allowedModels.map((m) => String(m && m.id)),
    worktree: worktreeDir, worktreeUri: dirUri(args.dir),
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    lastTurn: null,
  };
  writeStateFile(token, state);

  // Prompt text from file.
  let prompt;
  try { prompt = readPrompt(args.prompt); } catch (err) { failRun(outPath, err, token); return; }

  openEventsStream();

  const result = await runTurn({
    client: connection.client, transport: connection.transport, entry: selection.entry,
    clientId: connection.clientId, chatUri, sessionUri,
    turnId, prompt, resolvedModel: resolved.resolved,
    role: args.role, worktreeDir, allowedCommands: parseAllowedCommands(prompt),
    allowLocalCommit: parseAllowLocalCommit(prompt, args.role),
    instanceId: selection.entry.instanceId, hostType: selection.entry.type, token, outPath,
    timeoutMs: (Number.isFinite(args.timeoutS) && args.timeoutS > 0 ? args.timeoutS : DEFAULT_TIMEOUT_S) * 1000,
    idleMs: (Number.isFinite(args.idleS) && args.idleS > 0 ? args.idleS : DEFAULT_IDLE_S) * 1000,
    requestedModel: resolved.requested,
    allowedModels: config.allowedModels.map((m) => String(m && m.id)),
    sessionConfig: sessionConfigValue,
    instanceDrift: selection.instanceDrift || null,
  });
  terminalStatus = result.status;

  // Update state file with last turn state.
  const s2 = readStateFile(token);
  if (s2) { s2.updatedAt = new Date().toISOString(); s2.lastTurn = { turnId, status: terminalStatus }; writeStateFile(token, s2); }
  process.exit(result.exitCode);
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
  // --role/--dir are optional on resume; when given they must match the stored session.
  if (args.role && state.role !== args.role) return failRun(outPath, new AhpError(`resume role ${args.role} does not match session role ${state.role}`, ERROR_CLASS.SESSION_MISMATCH), token);
  if (args.dir && state.worktree !== path.resolve(args.dir)) return failRun(outPath, new AhpError(`resume worktree ${args.dir} does not match session worktree ${state.worktree}`, ERROR_CLASS.SESSION_MISMATCH), token);

  let prompt;
  try { prompt = readPrompt(args.prompt); } catch (err) { failRun(outPath, err, token); return; }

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
  if (s2) { s2.updatedAt = new Date().toISOString(); s2.lastTurn = { turnId: resumeTurnId, status: result.status }; writeStateFile(token, s2); }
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
  (async () => {
    const argv = process.argv.slice(2);
    if (argv.length === 0) return usageError('no command given');
    let args;
    try { args = parseArgs(argv); } catch (err) { return usageError(err.message); }
    const cmd = args._;
    let code;
    if (cmd === 'agents') code = await cmdAgents(args);
    else if (cmd === 'run') code = await cmdRun(args);
    else if (cmd === 'resume') code = await cmdResume(args);
    else if (cmd === 'cancel') code = await cmdCancel(args);
    else return usageError(`unknown command: ${cmd}`);
    process.exit(code);
  })().catch((err) => {
    process.stderr.write(`ahp-runner: ${err && err.stack ? err.stack : err}\n`);
    process.exit(1);
  });
}
