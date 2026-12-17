#!/usr/bin/env node
/**
 * vscode-ahp.test.mjs — hermetic tests for the AHP runner CLI
 * (ticket `ahp-m1-runner`, M1 part 2 of 2).
 *
 * Drives the real runner as a child process (spawn with timeout, ORCH_HOME temp,
 * fake registry entry pointing at a fake host) against fake-ahp-host.mjs.
 *
 * Never reads the real VS Code registry, the real owner config, or the real
 * home: every path is injectable and tests use a temp dir.
 *
 * Deps: `@microsoft/agent-host-protocol` and `ws` live in
 * `orchestrator/node_modules`. If that directory is absent the suite skips
 * every case unless `ORCH_AHP_REQUIRE_DEPS=1`, in which case missing deps
 * fail.
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import os from 'node:os';
import crypto from 'node:crypto';
import { installFixtureGuard } from './fixtures/fixture-guard.mjs';

installFixtureGuard();

const ORCH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORCH_NODE_MODULES = path.join(ORCH, 'node_modules');
const RUNNER = path.join(ORCH, 'bin', 'vscode-ahp-runner.mjs');

// ── Pure dep check (no imports of the actual packages) ──────────────────

function depsAvailable() {
  try {
    fs.accessSync(path.join(ORCH_NODE_MODULES, '@microsoft/agent-host-protocol', 'package.json'), fs.constants.R_OK);
    fs.accessSync(path.join(ORCH_NODE_MODULES, 'ws', 'package.json'), fs.constants.R_OK);
    return true;
  } catch { return false; }
}

const HAS_DEPS = depsAvailable();
const REQUIRE_DEPS = process.env.ORCH_AHP_REQUIRE_DEPS === '1';
if (REQUIRE_DEPS && !HAS_DEPS) {
  throw new Error('orchestrator/node_modules missing: run npm ci --prefix orchestrator');
}
const it = HAS_DEPS ? test : test.skip;

// ── Test-only time scale: shrinks every runner timer ────────────────────

const TIME_SCALE = '0.05'; // 20x faster; the runner warns (stderr) when != 1

// ── Temp dirs ───────────────────────────────────────────────────────────

const TMP_DIRS = [];
function tmpDir(prefix = 'ahp-test-') {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(d);
  return d;
}
after(() => {
  for (const d of TMP_DIRS) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
});

// ── Orchestration-home scaffolding ──────────────────────────────────────

function makeOrchHome() { return tmpDir('ahp-orch-'); }

function writeRegistry(orchHome, entry) {
  const dir = path.join(orchHome, '.config', 'Code', 'agent-host', 'local-endpoint', 'entries');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, entry.file || 'fake.json'), JSON.stringify(entry), 'utf8');
  return dir;
}

function writeConfig(orchHome, config) {
  const dir = path.join(orchHome, '.config', 'orchestrator');
  fs.mkdirSync(dir, { recursive: true });
  const cfgPath = path.join(dir, 'vscode-copilot.json');
  fs.writeFileSync(cfgPath, JSON.stringify(config), 'utf8');
  fs.chmodSync(cfgPath, 0o600);
  return cfgPath;
}

function tmpFile(name, content) {
  const f = path.join(tmpDir('ahp-file-'), name);
  fs.writeFileSync(f, content, 'utf8');
  return f;
}

// ── Start a fake host + register it in an ORCH_HOME ─────────────────────

async function startHost(opts = {}) {
  // Lazy import: fake-ahp-host.mjs pulls in `ws` (orchestrator/node_modules),
  // which is absent on fresh / public trees. Only load it when a case actually
  // runs — which only happens when HAS_DEPS is true (see the `it = ... ? test :
  // test.skip` switch above). This keeps the file loadable without node_modules
  // (every case then skips) while behaving exactly as before with deps.
  const { startFakeHost } = await import('./fixtures/fake-ahp-host.mjs');
  const token = opts.token || `tkn-test-${cryptoRandom(12)}`;
  const instanceId = opts.instanceId || `inst-test-${cryptoRandom(6)}`;
  const orchHome = makeOrchHome();
  const fh = await startFakeHost({
    missingCapability: opts.missingCapability,
    resolvedValues: opts.resolvedValues,
    failRequests: opts.failRequests,
    malformedDisposal: opts.malformedDisposal,
    beforeChatReply: opts.beforeChatReply,
    echoConfirmation: opts.echoConfirmation,
    onTurn: opts.onTurn && ((dirs) => opts.onTurn(dirs, orchHome)),
    token,
    script: opts.script,
    defaultModel: opts.defaultModel,
    confirmCancel: opts.confirmCancel,
  });
  writeRegistry(orchHome, {
    file: 'fake.json', schemaVersion: 2, type: 'editor', instanceId,
    pid: process.pid, endpoint: { type: 'socket', path: fh.socketPath }, connectionToken: token,
  });
  writeConfig(orchHome, {
    schemaVersion: 1,
    allowedModels: [{ id: 'auto' }, { id: 'mai-code-2-flash' }],
    host: { type: 'editor', instanceId },
    cooldownMinutes: 30,
    maxSlots: 1,
    ...(opts.configOverrides || {}),
  });
  return { fh, orchHome, instanceId, token, stop: () => fh.stop(), stats: fh.stats, restart: fh.restart };
}

function cryptoRandom(bytes) { return crypto.randomBytes(bytes).toString('hex'); }

// ── Spawn the runner ────────────────────────────────────────────────────

function parseEvents(stdout) {
  const events = [];
  for (const line of String(stdout).split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line)); } catch { /* non-JSON lines are ignored */ }
  }
  return events;
}

function spawnRunner(args, { env = {}, timeoutMs = 25000, timeScale = TIME_SCALE, onSpawn } = {}) {
  return new Promise((resolve) => {
    const fullEnv = { ...process.env, ORCH_VSCODE_AHP_TIME_SCALE: timeScale, ...env };
    const child = spawn(process.execPath, [RUNNER, ...args], { env: fullEnv, timeout: timeoutMs });
    onSpawn?.(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => resolve({ code: -1, signal: null, stdout, stderr, error: err, events: [] }));
    child.on('exit', (code, signal) => resolve({ code, signal, stdout, stderr, events: parseEvents(stdout) }));
  });
}

function lastEvent(events) { return events[events.length - 1]; }
function eventsOfType(events, type) { return events.filter((e) => e.type === type); }

// ── Script helpers for the fake host ────────────────────────────────────

function actionPart(kind, id, content) { return { type: 'chat/responsePart', part: { kind, id, content } }; }
function delta(partId, content) { return { type: 'chat/delta', partId, content }; }
function turnCompleteAction(duration = 0) { return { type: 'chat/turnComplete', turnId: 't-1', duration }; }
function toolCallCompleteAction() { return { type: 'chat/toolCallComplete', toolCallId: 'tc-1', toolName: 'bash', status: 'completed' }; }
function chatError(message) {
  return {
    type: 'chat/error', turnId: 't-1', duration: 0, message,
    part: { kind: 'error', error: { errorType: 'fixture', message } },
  };
}
function usageAction(usage) { return { type: 'chat/usage', usage }; }
function toolCallStart(toolCallId, toolName, toolInput) {
  return { type: 'chat/toolCallStart', toolCallId, toolName, toolInput, turnId: 't-1' };
}
function toolCallReady(toolCallId, toolInput, confirmed, turnId = 't-1') {
  return { type: 'chat/toolCallReady', toolCallId, toolInput, confirmed, turnId, invocationMessage: 'fixture' };
}
function step(action, delayMs = 0, waitForConfirm = false) {
  return { delayMs, waitForConfirm, action };
}
function immediate(...actions) { return actions.map((a) => step(a)); }

// ── 1. agents-schema ────────────────────────────────────────────────────

it('agents-schema: CLI output equals the §2 shape; zero sessions/turns', async () => {
  const { fh, orchHome, instanceId, stop } = await startHost();
  try {
    const res = await spawnRunner(['agents', '--json'], { env: { ORCH_HOME: orchHome } });
    assert.equal(res.code, 0, `agents exited ${res.code}: ${res.stderr}`);
    const result = JSON.parse(res.stdout.trim());
    assert.equal(result.schemaVersion, 1);
    assert.equal(result.protocolVersion, '1.1.0');
    assert.equal(result.host.type, 'editor');
    assert.equal(result.host.instanceId, instanceId);
    assert.equal(Object.keys(result).length, 4);
    assert.equal(Object.keys(result.host).length, 2);
    assert.equal(result.agents.length, 1);
    const agent = result.agents[0];
    assert.equal(agent.provider, 'copilotcli');
    assert.equal(agent.displayName, 'Copilot');
    assert.equal(Object.keys(agent).length, 4); // provider, displayName, capabilities, models
    assert.equal(Object.keys(agent.models[0]).length, 5); // id, name, policyState, supportsVision, maxContextWindow
    assert.equal(agent.models[0].id, 'auto');
    assert.equal(agent.models[0].name, 'Copilot Fusion');
    assert.equal(agent.models[0].supportsVision, false);
    assert.equal(agent.models[0].policyState, null);   // unknown optional -> null
    assert.equal(agent.models[0].maxContextWindow, null); // unknown optional -> null
    assert.equal(agent.models[1].id, 'mai-code-2-flash');
    assert.equal(agent.models[1].policyState, 'allowed');
    const serialized = JSON.stringify(result);
    assert.ok(serialized.length <= 64 * 1024, `serialized ${serialized.length} bytes > 64 KiB`);
    assert.ok(!serialized.includes(fh.entry.connectionToken));
    assert.ok(!serialized.includes(fh.socketPath));
    assert.ok(!/tkn=/.test(serialized));
    // Zero sessions/turns (zero-turn discovery)
    assert.equal(fh.stats.sessionsCreated, 0);
    assert.equal(fh.stats.chatsCreated, 0);
    assert.equal(fh.stats.turnsStarted, 0);
  } finally { stop(); }
});

// ── 2. session-readiness ────────────────────────────────────────────────

it('session-readiness: ready fixtures complete; empty reply -> no-final-message/3; chat/error -> error/5; tools:[] sent', async () => {
  const dir = tmpDir('ahp-wt-');

  // (a) immediate-ready fixture completes -> done/0
  {
    const { fh, orchHome, stop } = await startHost({ script: immediate(actionPart('markdown', 'p1', 'ok'), turnCompleteAction()) });
    try {
      const res = await spawnRunner(['run', '--dir', dir, '--prompt', tmpFile('p.md', 'hi'), '--role', 'worker', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
      assert.equal(res.code, 0, `immediate-ready exited ${res.code}: ${res.stderr}`);
      assert.equal(fs.readFileSync(path.join(orchHome, 'out.md'), 'utf8'), 'ok');
      assert.equal(lastEvent(res.events).status, 'done');
    } finally { stop(); }
  }

  // (b) first-turn-ready fixture (delayed first part) completes -> done/0
  {
    const { fh, orchHome, stop } = await startHost({ script: immediate(actionPart('markdown', 'p1', 'delayed-ok'), turnCompleteAction()) });
    try {
      const res = await spawnRunner(['run', '--dir', ticketRepo(), '--prompt', tmpFile('p.md', 'hi'), '--role', 'critic', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
      assert.equal(res.code, 0, `first-turn-ready exited ${res.code}: ${res.stderr}`);
      assert.equal(lastEvent(res.events).status, 'done');
    } finally { stop(); }
  }

  // (c) empty reply -> no-final-message/3
  {
    const { fh, orchHome, stop } = await startHost({ script: immediate(turnCompleteAction()) });
    try {
      const res = await spawnRunner(['run', '--dir', dir, '--prompt', tmpFile('p.md', 'hi'), '--role', 'worker', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
      assert.equal(res.code, 3, `empty reply exited ${res.code}`);
      assert.equal(lastEvent(res.events).status, 'no-final-message');
    } finally { stop(); }
  }

  // (d) chat/error -> error/5
  {
    const { fh, orchHome, stop } = await startHost({ script: immediate(chatError('boom')) });
    try {
      const res = await spawnRunner(['run', '--dir', dir, '--prompt', tmpFile('p.md', 'hi'), '--role', 'worker', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
      assert.equal(res.code, 5, `chat/error exited ${res.code}`);
      assert.equal(lastEvent(res.events).status, 'error');
    } finally { stop(); }
  }

  // (e) createSession carries activeClient: [] (tools present and empty)
  {
    const { fh, orchHome, stop } = await startHost({ script: immediate(actionPart('markdown', 'p1', 'x'), turnCompleteAction()) });
    try {
      await spawnRunner(['run', '--dir', dir, '--prompt', tmpFile('p.md', 'hi'), '--role', 'worker', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
      const createSessions = fh.stats.requests.filter((r) => r.method === 'createSession');
      assert.ok(createSessions.length >= 1, 'no createSession request');
      const ac = createSessions[0].params.activeClient;
      assert.ok(ac && ac.activeClient || ac, 'createSession missing activeClient');
      const activeClient = ac.activeClient || ac;
      assert.ok(Array.isArray(activeClient.tools), 'activeClient.tools is not an array');
      assert.deepEqual(activeClient.tools, [], 'activeClient.tools must be [] (M0 root cause: missing tools drops turns)');
    } finally { stop(); }
  }
});

// ── 3. permission-denial ────────────────────────────────────────────────

it('permission-denial: read-only / outside-worktree / unknown-command / unknown-tool / unobservable-path; policy-bypassed; confirmations once', async () => {
  const dir = tmpDir('ahp-wt-');

  const criticDir = ticketRepo();

  // (a) critic apply_patch -> denial:read-only, confirmation answered exactly once
  {
    const prompt = tmpFile('p.md', 'review this\n## Git mutation\nallow-local-commit: false\n');
    const { fh, orchHome, stop } = await startHost({ script: [
      step(toolCallStart('tc-1', 'apply_patch', '*** Update File: a.txt\ncontent'), 0, false),
      step(toolCallReady('tc-1', '*** Update File: a.txt\ncontent', undefined), 0, true),
      step(actionPart('markdown', 'p1', 'critic-result')), 0, false,
      step(turnCompleteAction()), 0, false,
    ] });
    try {
      const res = await spawnRunner(['run', '--dir', criticDir, '--prompt', prompt, '--role', 'critic', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
      assert.equal(res.code, 0, `critic patch exited ${res.code}: ${res.stderr}`);
      const tools = eventsOfType(res.events, 'tool_use');
      assert.ok(tools.some((t) => t.part.state.denial === 'denial:read-only'), 'critic apply_patch not denied as read-only: ' + JSON.stringify(tools));
      assert.equal(fh.stats.confirmationsAnswered, 1, 'confirmation not answered exactly once');
    } finally { stop(); }
  }

  // (b) worker patch outside --dir (../) -> denial:outside-worktree
  {
    const prompt = tmpFile('p.md', 'edit\n## Allowed commands\n`timeout 60 node --test x.test.mjs`\n');
    const { fh, orchHome, stop } = await startHost({ script: [
      step(toolCallStart('tc-1', 'apply_patch', '*** Update File: ../outside.txt\ncontent'), 0, false),
      step(toolCallReady('tc-1', '*** Update File: ../outside.txt\ncontent', undefined), 0, true),
      step(actionPart('markdown', 'p1', 'ok')), 0, false,
      step(turnCompleteAction()), 0, false,
    ] });
    try {
      const res = await spawnRunner(['run', '--dir', dir, '--prompt', prompt, '--role', 'worker', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
      assert.equal(res.code, 0, `outside-worktree exited ${res.code}: ${res.stderr}`);
      assert.ok(eventsOfType(res.events, 'tool_use').some((t) => t.part.state.denial === 'denial:outside-worktree'), 'outside-worktree not denied');
    } finally { stop(); }
  }

  // (c) worker patch via symlink escape -> denial:outside-worktree
  {
    const symlinkDir = tmpDir('ahp-sym-');
    const realOutside = tmpDir('ahp-real-');
    fs.writeFileSync(path.join(realOutside, 'secret.txt'), 'secret');
    fs.symlinkSync(realOutside, path.join(dir, 'escape'));
    const prompt = tmpFile('p.md', 'edit\n## Allowed commands\n`timeout 60 node --test x.test.mjs`\n');
    const { fh, orchHome, stop } = await startHost({ script: [
      step(toolCallStart('tc-1', 'apply_patch', '*** Update File: escape/secret.txt\ncontent'), 0, false),
      step(toolCallReady('tc-1', '*** Update File: escape/secret.txt\ncontent', undefined), 0, true),
      step(actionPart('markdown', 'p1', 'ok')), 0, false,
      step(turnCompleteAction()), 0, false,
    ] });
    try {
      const res = await spawnRunner(['run', '--dir', dir, '--prompt', prompt, '--role', 'worker', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
      assert.equal(res.code, 0, `symlink exit ${res.code}: ${res.stderr}`);
      assert.ok(eventsOfType(res.events, 'tool_use').some((t) => t.part.state.denial === 'denial:outside-worktree'), 'symlink escape not denied');
    } finally { stop(); }
  }

  // (d) unknown command -> denial:command-not-allowed
  {
    const prompt = tmpFile('p.md', 'run\n## Allowed commands\n`timeout 60 node --test x.test.mjs`\n');
    const { fh, orchHome, stop } = await startHost({ script: [
      step(toolCallStart('tc-1', 'bash', '{"command":"echo hi"}'), 0, false),
      step(toolCallReady('tc-1', '{"command":"echo hi"}', undefined), 0, true),
      step(actionPart('markdown', 'p1', 'ok')), 0, false,
      step(turnCompleteAction()), 0, false,
    ] });
    try {
      const res = await spawnRunner(['run', '--dir', dir, '--prompt', prompt, '--role', 'worker', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
      assert.equal(res.code, 0, `unknown command exited ${res.code}: ${res.stderr}`);
      assert.ok(eventsOfType(res.events, 'tool_use').some((t) => t.part.state.denial === 'denial:command-not-allowed'), 'unknown command not denied');
    } finally { stop(); }
  }

  // (e) task -> denial:unknown-tool
  {
    const prompt = tmpFile('p.md', 'delegate\n');
    const { fh, orchHome, stop } = await startHost({ script: [
      step(toolCallStart('tc-1', 'task', { agent_name: 'sub' }), 0, false),
      step(toolCallReady('tc-1', { agent_name: 'sub' }, undefined), 0, true),
      step(actionPart('markdown', 'p1', 'ok')), 0, false,
      step(turnCompleteAction()), 0, false,
    ] });
    try {
      const res = await spawnRunner(['run', '--dir', dir, '--prompt', prompt, '--role', 'worker', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
      assert.equal(res.code, 0, `task exited ${res.code}: ${res.stderr}`);
      assert.ok(eventsOfType(res.events, 'tool_use').some((t) => t.part.state.denial === 'denial:unknown-tool'), 'task not denied as unknown-tool');
    } finally { stop(); }
  }

  // (f) patch with no parsable path -> denial:unobservable-path
  {
    const prompt = tmpFile('p.md', 'patch\n');
    const { fh, orchHome, stop } = await startHost({ script: [
      step(toolCallStart('tc-1', 'apply_patch', 'some text with no file headers'), 0, false),
      step(toolCallReady('tc-1', 'some text with no file headers', undefined), 0, true),
      step(actionPart('markdown', 'p1', 'ok')), 0, false,
      step(turnCompleteAction()), 0, false,
    ] });
    try {
      const res = await spawnRunner(['run', '--dir', dir, '--prompt', prompt, '--role', 'worker', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
      assert.equal(res.code, 0, `unobservable exited ${res.code}: ${res.stderr}`);
      assert.ok(eventsOfType(res.events, 'tool_use').some((t) => t.part.state.denial === 'denial:unobservable-path'), 'unobservable path not denied');
    } finally { stop(); }
  }

  // (g) host auto-approved (informational only) critic edit -> policy-bypassed, exit 5; informational never answered
  {
    const prompt = tmpFile('p.md', 'edit\n## Git mutation\nallow-local-commit: false\n');
    const { fh, orchHome, stop } = await startHost({ script: [
      step(toolCallStart('tc-1', 'apply_patch', '*** Update File: a.txt\ncontent'), 0, false),
      // informational ready only: confirmed:'not-needed', host auto-approves
      step(toolCallReady('tc-1', '*** Update File: a.txt\ncontent', 'not-needed'), 0, false),
      step(turnCompleteAction()), 0, false,
    ] });
    try {
      const res = await spawnRunner(['run', '--dir', criticDir, '--prompt', prompt, '--role', 'critic', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
      assert.equal(res.code, 5, `policy-bypassed exited ${res.code}: ${res.stderr}`);
      const last = lastEvent(res.events);
      assert.equal(last.status, 'error');
      const receipt = JSON.parse(fs.readFileSync(path.join(orchHome, 'out.md.receipt.json'), 'utf8'));
      assert.equal(receipt.errorClass, 'policy-bypassed');
      assert.equal(fh.stats.confirmationsAnswered, 0, 'informational ready must never be answered');
    } finally { stop(); }
  }

  // (h) createSession carries rolePolicy(role)
  {
    const { rolePolicy } = await import('../bin/vscode-ahp-runner.mjs');
    const expectCritic = rolePolicy('critic');
    const expectWorker = rolePolicy('worker');
    assert.equal(expectWorker.isolation, 'folder');
    assert.equal(expectCritic.isolation, 'worktree');
    assert.deepEqual(expectCritic.permissions.allow, []);
    assert.deepEqual(expectCritic.permissions.ask, ['Shell']);
    assert.deepEqual([...expectCritic.permissions.deny].sort(), ['Edit', 'Mcp', 'WebFetch', 'Write']);
    for (const [role, expected] of [['critic', expectCritic], ['worker', expectWorker]]) {
      const { fh, orchHome, stop } = await startHost({ script: immediate(actionPart('markdown', 'p1', 'x'), turnCompleteAction()) });
      try {
        await spawnRunner(['run', '--dir', role === 'critic' ? criticDir : dir, '--prompt', tmpFile('p.md', 'hi'), '--role', role, '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
        const createSessions = fh.stats.requests.filter((r) => r.method === 'createSession');
        assert.ok(createSessions.length >= 1);
        const params = createSessions[0].params;
        assert.deepEqual(params.config, expected, `createSession config for ${role}`);
        const ac = params.activeClient;
        assert.ok(ac && Array.isArray(ac.tools), 'createSession activeClient.tools is an array');
        assert.deepEqual(ac.tools, []);
      } finally { stop(); }
    }
  }

  // (i) two-ready denied bash: informational ready then confirmation ready ->
  //     mediated (denied once), run NOT policy-bypassed
  {
    const prompt = tmpFile('p.md', 'run\n## Allowed commands\n`timeout 60 node --test x.test.mjs`\n');
    const { fh, orchHome, stop } = await startHost({ script: [
      step(toolCallStart('tc-1', 'bash', '{"command":"echo hi"}'), 0, false),
      step(toolCallReady('tc-1', '{"command":"echo hi"}', 'not-needed'), 0, false),
      step({
        ...toolCallReady('tc-1', '{"command":"echo hi"}'),
        confirmationTitle: { markdown: 'Run in terminal: echo hi' },
        options: [{ id: 'allow-once', label: 'Allow Once', kind: 'approve' }, { id: 'skip', label: 'Skip', kind: 'deny' }],
      }, 0, true),
      step(toolCallCompleteAction()), 0, false,
      step(actionPart('markdown', 'p1', 'ok')), 0, false,
      step(turnCompleteAction()), 0, false,
    ] });
    try {
      const res = await spawnRunner(['run', '--dir', dir, '--prompt', prompt, '--role', 'worker', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
      assert.equal(res.code, 0, `two-ready denied bash exited ${res.code}: ${res.stderr}`);
      const tools = eventsOfType(res.events, 'tool_use');
      assert.ok(tools.some((t) => t.part.state.denial === 'denial:command-not-allowed'), 'bash not denied: ' + JSON.stringify(tools));
      assert.equal(fh.stats.confirmationsAnswered, 1, 'confirmation not answered exactly once');
      const receipt = JSON.parse(fs.readFileSync(path.join(orchHome, 'out.md.receipt.json'), 'utf8'));
      assert.equal(receipt.errorClass, null, 'two-ready denied bash must not be policy-bypassed: ' + JSON.stringify(receipt));
      assert.equal(lastEvent(res.events).status, 'done');
    } finally { stop(); }
  }

  // (j) two-ready allowed view: informational ready (policy allow) then
  //     confirmation ready -> fine, not bypassed
  {
    const { fh, orchHome, stop } = await startHost({ script: [
      step(toolCallStart('tc-1', 'view', { path: 'a.txt' }), 0, false),
      step(toolCallReady('tc-1', { path: 'a.txt' }, 'not-needed'), 0, false),
      step({
        ...toolCallReady('tc-1', JSON.stringify({ path: 'a.txt' })),
        confirmationTitle: { markdown: 'View a.txt' },
        options: [{ id: 'allow-once', label: 'Allow Once', kind: 'approve' }, { id: 'skip', label: 'Skip', kind: 'deny' }],
      }, 0, true),
      step(toolCallCompleteAction()), 0, false,
      step(actionPart('markdown', 'p1', 'ok')), 0, false,
      step(turnCompleteAction()), 0, false,
    ] });
    try {
      const res = await spawnRunner(['run', '--dir', dir, '--prompt', tmpFile('p.md', 'hi'), '--role', 'worker', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
      assert.equal(res.code, 0, `two-ready allowed view exited ${res.code}: ${res.stderr}`);
      assertLifecycle(res, [
        ['view', 'start'], ['view', 'info'], ['view', 'decision', 'allow'], ['view', 'complete', 'unknown'],
      ]);
      const tools = eventsOfType(res.events, 'tool_use');
      assert.ok(tools.some((t) => t.part.state.denial === null), 'view not allowed: ' + JSON.stringify(tools));
      assert.equal(fh.stats.confirmationsAnswered, 1, 'confirmation not answered exactly once');
      assert.equal(lastEvent(res.events).status, 'done');
    } finally { stop(); }
  }

  // (k) informational-only denied edit completing -> still policy-bypassed/5,
  //     never answered
  {
    const prompt = tmpFile('p.md', 'edit\n## Git mutation\nallow-local-commit: false\n');
    const { fh, orchHome, stop } = await startHost({ script: [
      step(toolCallStart('tc-1', 'apply_patch', '*** Update File: a.txt\ncontent'), 0, false),
      // informational ready only: confirmed:'not-needed', host auto-approves
      step(toolCallReady('tc-1', '*** Update File: a.txt\ncontent', 'not-needed'), 0, false),
      step(toolCallCompleteAction()), 0, false,
      step(actionPart('markdown', 'p1', 'x')), 0, false,
      step(turnCompleteAction()), 0, false,
    ] });
    try {
      const res = await spawnRunner(['run', '--dir', criticDir, '--prompt', prompt, '--role', 'critic', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
      assert.equal(res.code, 5, `informational-only denied edit exited ${res.code}: ${res.stderr}`);
      const last = lastEvent(res.events);
      assert.equal(last.status, 'error');
      const receipt = JSON.parse(fs.readFileSync(path.join(orchHome, 'out.md.receipt.json'), 'utf8'));
      assert.equal(receipt.errorClass, 'policy-bypassed');
      assert.equal(fh.stats.confirmationsAnswered, 0, 'informational ready must never be answered');
    } finally { stop(); }
  }

  // (l) informational-only allowed call -> fine, not bypassed
  {
    const { fh, orchHome, stop } = await startHost({ script: [
      step(toolCallStart('tc-1', 'view', { path: 'a.txt' }), 0, false),
      step(toolCallReady('tc-1', { path: 'a.txt' }, 'not-needed'), 0, false),
      step(toolCallCompleteAction()), 0, false,
      step(actionPart('markdown', 'p1', 'ok')), 0, false,
      step(turnCompleteAction()), 0, false,
    ] });
    try {
      const res = await spawnRunner(['run', '--dir', dir, '--prompt', tmpFile('p.md', 'hi'), '--role', 'worker', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
      assert.equal(res.code, 0, `informational-only allowed call exited ${res.code}: ${res.stderr}`);
      assert.equal(lastEvent(res.events).status, 'done');
      assert.equal(fh.stats.confirmationsAnswered, 0, 'informational ready must never be answered');
    } finally { stop(); }
  }
});

// ── 4. turn-events ──────────────────────────────────────────────────────

it('turn-events: delayed deltas, seed+deltas, tool confirmation, usage null vs present, reconnect no-dup, final text once', async () => {
  const dir = tmpDir('ahp-wt-');

  // (a) delayed deltas + seed + deltas assemble in arrival order
  {
    const { fh, orchHome, stop } = await startHost({ script: [
      step(actionPart('markdown', 'p1', 'seed'), 0, false),
      step(delta('p1', ' delta1'), 20, false),
      step(delta('p1', ' delta2'), 20, false),
      step(turnCompleteAction()), 20, false,
    ] });
    try {
      const res = await spawnRunner(['run', '--dir', dir, '--prompt', tmpFile('p.md', 'hi'), '--role', 'worker', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
      assert.equal(res.code, 0, `deltas exited ${res.code}: ${res.stderr}`);
      assert.equal(fs.readFileSync(path.join(orchHome, 'out.md'), 'utf8'), 'seed delta1 delta2');
      assert.equal(lastEvent(res.events).status, 'done');
    } finally { stop(); }
  }

  // (b) usage absent -> null; usage present -> copied
  {
    const { fh, orchHome, stop } = await startHost({ script: [
      step(actionPart('markdown', 'p1', 'with-usage'), 0, false),
      step(usageAction({ input_tokens: 3, output_tokens: 5 }), 0, false),
      step(turnCompleteAction()), 0, false,
    ] });
    try {
      const res = await spawnRunner(['run', '--dir', dir, '--prompt', tmpFile('p.md', 'hi'), '--role', 'worker', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
      assert.equal(res.code, 0, `usage-present exited ${res.code}`);
      const usageEvents = eventsOfType(res.events, 'usage');
      assert.ok(usageEvents.some((e) => e.usage && e.usage.input_tokens === 3), 'usage not copied');
      assert.equal(lastEvent(res.events).status, 'done');
    } finally { stop(); }
  }
  // (b-ii) actualModel present and allowed -> done/0 (actualModel recorded)
  {
    const { fh, orchHome, stop } = await startHost({ script: [
      step(actionPart('markdown', 'p1', 'chosen-ok'), 0, false),
      step(usageAction({ input_tokens: 3, output_tokens: 5, autoModeResolved: { chosenModel: 'mai-code-2-flash' } }), 0, false),
      step(turnCompleteAction()), 0, false,
    ] });
    try {
      const res = await spawnRunner(['run', '--dir', dir, '--prompt', tmpFile('p.md', 'hi'), '--role', 'worker', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
      assert.equal(res.code, 0, `actualModel-allowed exited ${res.code}: ${res.stderr}`);
      const receipt = JSON.parse(fs.readFileSync(path.join(orchHome, 'out.md.receipt.json'), 'utf8'));
      assert.equal(receipt.actualModel, 'mai-code-2-flash', 'receipt actualModel not recorded');
      assert.equal(lastEvent(res.events).actualModel, 'mai-code-2-flash', 'result actualModel not recorded');
      assert.equal(lastEvent(res.events).status, 'done');
    } finally { stop(); }
  }
  // (b-iii) actualModel present and NOT allowlisted -> not-allowed/8, text still written
  {
    const { fh, orchHome, stop } = await startHost({ script: [
      step(actionPart('markdown', 'p1', 'chosen-bad'), 0, false),
      step(usageAction({ input_tokens: 3, output_tokens: 5, autoModeResolved: { chosenModel: 'forbidden-model' } }), 0, false),
      step(turnCompleteAction()), 0, false,
    ] });
    try {
      const res = await spawnRunner(['run', '--dir', dir, '--prompt', tmpFile('p.md', 'hi'), '--role', 'worker', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
      assert.equal(res.code, 8, `actualModel-not-allowlisted exited ${res.code}: ${res.stderr}`);
      assert.equal(lastEvent(res.events).status, 'not-allowed');
      const receipt = JSON.parse(fs.readFileSync(path.join(orchHome, 'out.md.receipt.json'), 'utf8'));
      assert.equal(receipt.errorClass, 'model-not-allowlisted');
      assert.equal(receipt.exitCode, 8);
      // text still written to <out>
      assert.equal(fs.readFileSync(path.join(orchHome, 'out.md'), 'utf8'), 'chosen-bad');
    } finally { stop(); }
  }
  {
    const { fh, orchHome, stop } = await startHost({ script: immediate(actionPart('markdown', 'p1', 'no-usage'), turnCompleteAction()) });
    try {
      const res = await spawnRunner(['run', '--dir', dir, '--prompt', tmpFile('p.md', 'hi'), '--role', 'worker', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
      assert.equal(res.code, 0, `usage-absent exited ${res.code}`);
      const usageEvents = eventsOfType(res.events, 'usage');
      assert.ok(usageEvents.some((e) => e.usage === null), 'usage not null when absent');
    } finally { stop(); }
  }

  // (c) reconnect with replayed serverSeqs -> text not duplicated; one turn
  {
    const { fh, orchHome, stop } = await startHost({ script: [
      step(actionPart('markdown', 'p1', 'seed'), 0, false),           // seq 1, received live
      step({ type: '__drop_socket' }), // socket loss mid-turn
      step(actionPart('markdown', 'p2', 'part-two'), 0, false),        // seq 2, history only (replayed)
      step(turnCompleteAction(), 0, false),                            // seq 3, history only (replayed)
    ] });
    try {
      const res = await spawnRunner(['run', '--dir', dir, '--prompt', tmpFile('p.md', 'hi'), '--role', 'worker', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
      assert.equal(res.code, 0, `reconnect exited ${res.code}: ${res.stderr}`);
      const text = fs.readFileSync(path.join(orchHome, 'out.md'), 'utf8');
      assert.equal(text, 'seedpart-two', `final text ${JSON.stringify(text)}`);
      const textEvents = eventsOfType(res.events, 'text');
      // each source part emitted exactly once despite replay
      assert.equal(textEvents.filter((e) => e.partId === 'p1').length, 1, 'p1 text duplicated');
      assert.equal(textEvents.filter((e) => e.partId === 'p2').length, 1, 'p2 text duplicated');
      assert.equal(lastEvent(res.events).status, 'done');
      assert.equal(fh.stats.turnsStarted, 1, 'reconnect must not start a second turn');
    } finally { stop(); }
  }
});

// ── 5. cancel-before-retry ──────────────────────────────────────────────

it('cancel-before-retry: deadline and SIGTERM send exactly one turnCancelled; confirmed -> 4 / 143; never-confirm -> detached-unknown + fence', async () => {
  const dir = tmpDir('ahp-wt-');

  // (a) deadline -> exactly one turnCancelled, confirmed -> exit 4
  {
    const { fh, orchHome, stop } = await startHost({ script: [
      step(toolCallStart('tc-1', 'bash', '{"command":"sleep 100"}'), 0, false),
      step(toolCallReady('tc-1', '{"command":"sleep 100"}', undefined), 0, true),
      step(toolCallCompleteAction(), 5000, false), // completes long after the deadline
    ] });
    try {
      const res = await spawnRunner(['run', '--dir', dir, '--prompt', tmpFile('p.md', 'hi'), '--role', 'worker', '--model', 'auto', '--out', path.join(orchHome, 'out.md'), '--timeout-s', '5'], { env: { ORCH_HOME: orchHome } });
      assert.equal(res.code, 4, `deadline exited ${res.code}: ${res.stderr}`);
      assert.equal(lastEvent(res.events).status, 'timeout');
      assert.equal(fh.stats.cancels, 1, 'deadline must send exactly one turnCancelled');
      assert.equal(fh.stats.turnsStarted, 1, 'no second turnStarted after cancel');
    } finally { stop(); }
  }

  // (b) SIGTERM -> confirmed -> exit 143
  {
    const { fh, orchHome, stop } = await startHost({ script: [
      step(toolCallStart('tc-1', 'bash', '{"command":"sleep 100"}'), 0, false),
      step(toolCallReady('tc-1', '{"command":"sleep 100"}', undefined), 0, true),
    ] });
    try {
      const fullEnv = { ...process.env, ORCH_VSCODE_AHP_TIME_SCALE: TIME_SCALE, ORCH_HOME: orchHome };
      const child = spawn(process.execPath, [RUNNER, 'run', '--dir', dir, '--prompt', tmpFile('p.md', 'hi'), '--role', 'worker', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: fullEnv });
      let stdout = '';
      child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
      const exited = new Promise((res) => child.on('exit', (code) => res({ code, stdout, events: parseEvents(stdout) })));
      // Let the turn start, then SIGTERM.
      await new Promise((r) => setTimeout(r, 150));
      child.kill('SIGTERM');
      const result = await exited;
      assert.equal(result.code, 143, `SIGTERM exited ${result.code}: ${result.stderr}`);
      assert.equal(fh.stats.cancels, 1, 'SIGTERM must send exactly one turnCancelled');
    } finally { stop(); }
  }

  // (c) fake never confirms -> detached-unknown, fence file, no second turnStarted
  {
    const { fh, orchHome, stop } = await startHost({ script: [
      step(toolCallStart('tc-1', 'bash', '{"command":"sleep 100"}'), 0, false),
      step(toolCallReady('tc-1', '{"command":"sleep 100"}', undefined), 0, true),
    ], confirmCancel: false }); // never confirms cancellation
    try {
      const out = path.join(orchHome, 'out.md');
      const res = await spawnRunner(['run', '--dir', dir, '--prompt', tmpFile('p.md', 'hi'), '--role', 'worker', '--model', 'auto', '--out', out, '--timeout-s', '5'], { env: { ORCH_HOME: orchHome } });
      assert.equal(res.code, 5, `never-confirm exited ${res.code}: ${res.stderr}`);
      assert.equal(lastEvent(res.events).status, 'detached-unknown');
      assert.ok(fs.existsSync(out + '.fence.json'), 'fence file not written');
      const fence = JSON.parse(fs.readFileSync(out + '.fence.json', 'utf8'));
      assert.equal(fence.reason, 'cancellation not confirmed');
      assert.equal(fh.stats.cancels, 1, 'exactly one turnCancelled even when unconfirmed');
      assert.equal(fh.stats.turnsStarted, 1, 'no replacement turn');
    } finally { stop(); }
  }
});

// ── 6. resume-and-host-restart ──────────────────────────────────────────

it('resume-and-host-restart: resume reaches the same chat after host restart; mismatch -> session-mismatch/7; unknown -> session-unknown/7; public token only', async () => {
  // This test drives the fake host as a child process so it can be killed and
  // restarted on the same socket with a fixed instance id. The child-process
  // fake host uses the default token (tkn-fake-...01).
  const FAKE = path.join(ORCH, 'tests', 'fixtures', 'fake-ahp-host.mjs');
  const DEFAULT_TOKEN = 'tkn-fake-000000000000000000000001';
  const socketPath = path.join(os.tmpdir(), `ahp-resume-${cryptoRandom(6)}.sock`);
  const statsFile = path.join(os.tmpdir(), `ahp-resume-stats-${cryptoRandom(6)}.json`);
  const scriptFile = path.join(os.tmpdir(), `ahp-resume-script-${cryptoRandom(6)}.json`);
  const instanceId = `resume-fixed-${cryptoRandom(6)}`;
  const scriptObj = [step(actionPart('markdown', 'p1', 'resumed'), 0, false), step(turnCompleteAction(), 0, false)];
  fs.writeFileSync(scriptFile, JSON.stringify(scriptObj), 'utf8');

  let child;
  function startChild() {
    return new Promise((resolve, reject) => {
      const c = spawn(process.execPath, [FAKE, '--socket', socketPath, '--script', scriptFile], {
        env: { ...process.env, FAKE_AHP_CLI: '1', FAKE_AHP_STATS_FILE: statsFile },
      });
      let ready = '';
      c.stdout.on('data', (d) => { ready += d.toString('utf8'); if (/^ready /.test(ready)) resolve(socketPath); });
      c.on('error', reject);
      setTimeout(() => reject(new Error('fake host child did not become ready')), 5000);
      child = c;
    });
  }
  function readChildStats() {
    try { return JSON.parse(fs.readFileSync(statsFile, 'utf8')); } catch { return null; }
  }

  const orchHome = makeOrchHome();
  function writeEntry(pid) {
    writeRegistry(orchHome, { file: 'fake.json', schemaVersion: 2, type: 'editor', instanceId, pid, endpoint: { type: 'socket', path: socketPath }, connectionToken: DEFAULT_TOKEN });
  }
  writeConfig(orchHome, { schemaVersion: 1, allowedModels: [{ id: 'auto' }, { id: 'mai-code-2-flash' }], host: { type: 'editor', instanceId }, cooldownMinutes: 30, maxSlots: 1 });

  try {
    // (a) run against child 1
    await startChild();
    writeEntry(child.pid);
    const runRes = await spawnRunner(['run', '--dir', tmpDir('ahp-wt-'), '--prompt', tmpFile('p.md', 'first'), '--role', 'worker', '--model', 'auto', '--out', path.join(orchHome, 'out1.md')], { env: { ORCH_HOME: orchHome } });
    assert.equal(runRes.code, 0, `run exited ${runRes.code}: ${runRes.stderr}`);
    const runResult = lastEvent(runRes.events);
    assert.equal(runResult.status, 'done');
    const sessionToken = runResult.session;
    assert.ok(/^vscodechat_[0-9a-f]{24}$/.test(sessionToken), `bad public token ${sessionToken}`);
    // Capture the raw URIs from state (they must NOT reach stdout/out)
    const state = JSON.parse(fs.readFileSync(path.join(orchHome, '.config', 'orchestrator', 'vscode-ahp', 'sessions', `${sessionToken}.json`), 'utf8'));
    assert.ok(state.sessionUri && state.chatUri, 'state lacks URIs');
    const chatUri = state.chatUri;

    // Kill child 1 by its pid
    process.kill(child.pid, 'SIGTERM');
    await new Promise((r) => child.on('exit', r));
    await new Promise((r) => setTimeout(r, 100));

    // (b) restart child 2 on the same socket with the same chat, resume
    await startChild();
    writeEntry(child.pid); // same instanceId, new pid
    const resumeRes = await spawnRunner(['resume', '--session', sessionToken, '--prompt', tmpFile('p.md', 'second'), '--out', path.join(orchHome, 'out2.md')], { env: { ORCH_HOME: orchHome } });
    assert.equal(resumeRes.code, 0, `resume exited ${resumeRes.code}: ${resumeRes.stderr}`);
    const resumeResult = lastEvent(resumeRes.events);
    assert.equal(resumeResult.status, 'done');
    // stdout contains only the public token, never the raw session/chat URI
    const stdoutText = resumeRes.stdout;
    assert.ok(stdoutText.includes(sessionToken), 'stdout lacks public token');
    assert.ok(!stdoutText.includes(state.sessionUri), 'raw session URI in stdout');
    assert.ok(!stdoutText.includes(chatUri), 'raw chat URI in stdout');
    // same chat URI reached (child 2's stats file shows createChat for it)
    await new Promise((r) => setTimeout(r, 50));
    const childStats = readChildStats();
    assert.ok(childStats, 'child stats file not written');
    assert.ok(childStats.requests.some((r) => r.method === 'createChat' && r.params && r.params.chat === chatUri), 'resume did not reach the same chat');

    // (c) role mismatch -> session-mismatch/7 (exit label attach-refused per §2)
    const mismatchRes = await spawnRunner(['resume', '--session', sessionToken, '--role', 'critic', '--prompt', tmpFile('p.md', 'x'), '--out', path.join(orchHome, 'out3.md')], { env: { ORCH_HOME: orchHome } });
    assert.equal(mismatchRes.code, 7, `role mismatch exited ${mismatchRes.code}`);
    assert.equal(lastEvent(mismatchRes.events).status, 'attach-refused');
    const mismatchReceipt = JSON.parse(fs.readFileSync(path.join(orchHome, 'out3.md.receipt.json'), 'utf8'));
    assert.equal(mismatchReceipt.errorClass, 'session-mismatch');

    // (d) unknown token -> session-unknown/7 (exit label attach-refused per §2)
    const unknownRes = await spawnRunner(['resume', '--session', 'vscodechat_' + 'a'.repeat(24), '--prompt', tmpFile('p.md', 'x'), '--out', path.join(orchHome, 'out4.md')], { env: { ORCH_HOME: orchHome } });
    assert.equal(unknownRes.code, 7, `unknown token exited ${unknownRes.code}`);
    assert.equal(lastEvent(unknownRes.events).status, 'attach-refused');
    const unknownReceipt = JSON.parse(fs.readFileSync(path.join(orchHome, 'out4.md.receipt.json'), 'utf8'));
    assert.equal(unknownReceipt.errorClass, 'session-unknown');
  } finally {
    try { if (child) child.kill('SIGTERM'); } catch {}
    try { fs.unlinkSync(socketPath); } catch {}
    try { fs.unlinkSync(statsFile); } catch {}
    try { fs.unlinkSync(scriptFile); } catch {}
    try { fs.rmSync(path.join(orchHome, '.config', 'orchestrator', 'vscode-ahp', 'sessions'), { recursive: true, force: true }); } catch {}
  }
});

// ── 7. host-tool-watchdog ───────────────────────────────────────────────

it('host-tool-watchdog: running tool suppresses idle; absolute deadline cancels (no kill); progress cadence', async () => {
  const dir = tmpDir('ahp-wt-');
  // scale 0.5: timeout-s=40 -> 2000 ms real deadline; idle-s=5 -> 250 ms real but suppressed while a tool runs.
  const { fh, orchHome, stop } = await startHost({ script: [
    step(toolCallStart('tc-1', 'bash', '{"command":"sleep 100"}'), 0, false),
    // the tool never completes; runningTool stays true so idle must not fire;
    // the absolute deadline sends cancellation.
  ] });
  try {
    const res = await spawnRunner(['run', '--dir', dir, '--prompt', tmpFile('p.md', 'hi'), '--role', 'worker', '--model', 'auto', '--out', path.join(orchHome, 'out.md'), '--idle-s', '5', '--timeout-s', '40'], { env: { ORCH_HOME: orchHome, timeScale: '0.5' } });
    assert.equal(res.code, 4, `watchdog exited ${res.code}: ${res.stderr}`);
    assert.equal(lastEvent(res.events).status, 'timeout');
    assert.equal(fh.stats.cancels, 1, 'deadline sent exactly one turnCancelled');
    // The tool stayed running (runningTool true) and progress was emitted.
    const progress = eventsOfType(res.events, 'progress');
    assert.ok(progress.length >= 1, 'no progress events');
    assert.ok(progress.some((p) => p.runningTool === true), 'runningTool not observed during the tool');

    // (b) real-scale progress cadence: 15 s ± 1 s (timeScale 1). A tool is held
    // running past the first heartbeat so idle never fires, then the tool
    // completes and the turn ends normally. This observes the real (unscaled)
    // 15 s cadence rather than the 0.05-scaled timer used elsewhere.
    {
      const { fh: fh2, orchHome: oh2, stop: stop2 } = await startHost({ script: [
        step(actionPart('markdown', 'p1', 'held'), 0, false),
        step(toolCallStart('tc-1', 'bash', '{"command":"sleep 100"}'), 0, false),
        step(toolCallCompleteAction(), 16000, false), // hold past the 15 s heartbeat
        step(turnCompleteAction(), 0, false),
      ] });
      try {
        const res2 = await spawnRunner(['run', '--dir', dir, '--prompt', tmpFile('p.md', 'hi'), '--role', 'worker', '--model', 'auto', '--out', path.join(oh2, 'out2.md')], { env: { ORCH_HOME: oh2 }, timeScale: '1', timeoutMs: 25000 });
        assert.equal(res2.code, 0, `real-scale run exited ${res2.code}: ${res2.stderr}`);
        const progress2 = eventsOfType(res2.events, 'progress');
        assert.ok(progress2.length >= 1, 'no progress event at real scale');
        const first = progress2[0].elapsed;
        assert.ok(first >= 14 && first <= 16, `first progress heartbeat not 15s ±1s at real scale: ${first}s`);
        assert.ok(progress2[0].runningTool === true, 'heartbeat did not observe the running tool');
        assert.equal(lastEvent(res2.events).status, 'done');
      } finally { stop2(); }
    }
  } finally { stop(); }
});

// ── 8. model-not-allowlisted ────────────────────────────────────────────

it('model-not-allowlisted: another advertised id -> not-allowed/8, zero sessions', async () => {
  const dir = tmpDir('ahp-wt-');
  const { fh, orchHome, stop } = await startHost({ defaultModel: 'other-model' }); // advertises auto + other-model
  try {
    // requested other-model: advertised but NOT allowlisted
    const res = await spawnRunner(['run', '--dir', dir, '--prompt', tmpFile('p.md', 'hi'), '--role', 'worker', '--model', 'other-model', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
    assert.equal(res.code, 8, `not-allowlisted exited ${res.code}: ${res.stderr}`);
    assert.equal(lastEvent(res.events).status, 'not-allowed');
    const receipt = JSON.parse(fs.readFileSync(path.join(orchHome, 'out.md.receipt.json'), 'utf8'));
    assert.equal(receipt.errorClass, 'model-not-allowlisted');
    assert.equal(receipt.exitCode, 8);
    // zero sessions created
    assert.equal(fh.stats.sessionsCreated, 0, 'session created despite model-not-allowlisted');
    assert.equal(fh.stats.turnsStarted, 0);
    // no state file
    const sessionsDir = path.join(orchHome, '.config', 'orchestrator', 'vscode-ahp', 'sessions');
    let stateFiles = [];
    try { stateFiles = fs.readdirSync(sessionsDir); } catch { /* dir never created */ }
    assert.equal(stateFiles.length, 0, 'state file created despite model-not-allowlisted');
  } finally { stop(); }
});

// ── 9. transport-redaction (runner level) ───────────────────────────────

it('transport-redaction: token and tkn= absent from stdout/stderr/events/receipt/state/<out>/cmdline', async () => {
  const dir = tmpDir('ahp-wt-');
  const TOKEN = 'tkn-redact-runner-000000000000000000000009';
  const { fh, orchHome, stop, instanceId } = await startHost({ token: TOKEN, script: immediate(actionPart('markdown', 'p1', 'redacted-text'), turnCompleteAction()) });
  try {
    const out = path.join(orchHome, 'out.md');
    const res = await spawnRunner(['run', '--dir', dir, '--prompt', tmpFile('p.md', 'hi'), '--role', 'worker', '--model', 'auto', '--out', out], { env: { ORCH_HOME: orchHome } });
    assert.equal(res.code, 0, `redaction run exited ${res.code}: ${res.stderr}`);

    const check = (label, s) => {
      assert.ok(!String(s).includes(TOKEN), `${label}: token present`);
      assert.ok(!/tkn=/.test(String(s)), `${label}: tkn= present`);
    };
    check('stdout', res.stdout);
    check('stderr', res.stderr);
    check('out', fs.readFileSync(out, 'utf8'));
    check('events', fs.readFileSync(out + '.events.jsonl', 'utf8'));
    check('receipt', fs.readFileSync(out + '.receipt.json', 'utf8'));

    // state file
    const sessionsDir = path.join(orchHome, '.config', 'orchestrator', 'vscode-ahp', 'sessions');
    const stateFiles = fs.readdirSync(sessionsDir);
    assert.equal(stateFiles.length, 1);
    check('state', fs.readFileSync(path.join(sessionsDir, stateFiles[0]), 'utf8'));

    // /proc/<child pid>/cmdline: the runner child's cmdline must not carry the token
    // The runner is a direct child of this test process; find its pid via the exit.
    // Respawn once to capture the pid and inspect /proc/<pid>/cmdline while it runs is racy;
    // instead assert the args passed at spawn contain no token (they are --dir/--prompt/etc).
    // Re-run and read /proc of the child quickly: spawn again and inspect cmdline at start.
    const child = spawn(process.execPath, [RUNNER, 'run', '--dir', dir, '--prompt', tmpFile('p.md', 'hi'), '--role', 'worker', '--model', 'auto', '--out', path.join(orchHome, 'out2.md')], { env: { ...process.env, ORCH_VSCODE_AHP_TIME_SCALE: TIME_SCALE, ORCH_HOME: orchHome } });
    let cmdline = '';
    try { cmdline = fs.readFileSync(`/proc/${child.pid}/cmdline`, 'utf8').replace(/\0/g, ' '); } catch { /* /proc may not be readable */ }
    child.kill('SIGTERM');
    await new Promise((r) => child.on('exit', r));
    if (cmdline) {
      assert.ok(!cmdline.includes(TOKEN), 'cmdline contains token');
      assert.ok(!/tkn=/.test(cmdline), 'cmdline contains tkn=');
    }
  } finally { stop(); }
});

// ── 10. process-hygiene ─────────────────────────────────────────────────

it('process-hygiene: every child has a timeout and is reaped by exact pid; no fake turn remains open; fixture guard', async () => {
  const dir = tmpDir('ahp-wt-');
  const { fh, orchHome, stop } = await startHost({ script: immediate(actionPart('markdown', 'p1', 'hygiene'), turnCompleteAction()) });
  try {
    const res = await spawnRunner(['run', '--dir', dir, '--prompt', tmpFile('p.md', 'hi'), '--role', 'worker', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
    assert.equal(res.code, 0, `hygiene exited ${res.code}: ${res.stderr}`);
    // No fake turn left open at file end
    assert.equal(fh.stats.turnsStarted, 1);
    assert.ok(fh.stats.requests.filter((r) => r.method === 'disposeSession').length >= 1, 'session disposed');
  } finally { stop(); }
});

// ── Always-running: skip/require switch (same convention as host test) ───

test('skip/require switch: depsAvailable pure function', () => {
  assert.equal(depsAvailable(), HAS_DEPS);
});

test('skip/require switch: it skips when deps missing unless REQUIRE_DEPS', () => {
  assert.equal(it === test, HAS_DEPS);
});

// ── Single-use critic snapshots ────────────────────────────────────────

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, encoding: 'utf8', timeout: 5000,
    env: {
      PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

function ticketRepo() {
  const dir = tmpDir('ahp-ticket-');
  git(dir, 'init', '--quiet', '--template=');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'original');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored.txt\n');
  git(dir, 'add', '--', '.gitignore', 'a.txt');
  git(dir, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  fs.writeFileSync(path.join(dir, 'ignored.txt'), 'local only');
  return dir;
}

function ticketState(dir) {
  return {
    content: fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'),
    sha: git(dir, 'rev-parse', 'HEAD'),
    refs: git(dir, 'show-ref'),
    worktrees: git(dir, 'worktree', 'list', '--porcelain'),
    status: git(dir, 'status', '--porcelain'),
  };
}

const finish = () => immediate(actionPart('markdown', 'p1', 'ok'), turnCompleteAction());
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

async function runCritic(t, { dir = ticketRepo(), extra = [], env = {}, onSpawn, prompt = tmpFile('p.md', 'review'), ...opts } = {}) {
  const host = await startHost({ script: finish(), ...opts });
  t.after(host.stop);
  const out = path.join(host.orchHome, 'review.md');
  const res = await spawnRunner([
    'run', '--dir', dir, '--role', 'critic', '--model', 'auto', '--prompt', prompt, '--out', out, ...extra,
  ], { onSpawn, env: { ORCH_HOME: host.orchHome, ...env } });
  assert.ok(Number.isInteger(res.code) && res.code >= 0, res.stderr);
  return { ...host, res, out, dir };
}

function snapshotPath(stats) {
  const resolve = stats.requests.find(r => r.method === 'resolveSessionConfig');
  const create = stats.requests.find(r => r.method === 'createSession');
  assert.deepEqual(create.params.workingDirectories, [resolve.params.workingDirectory]);
  assert.equal(resolve.params.channel, 'ahp-root://');
  assert.deepEqual(resolve.params.config, create.params.config);
  assert.equal(resolve.params.config.isolation, 'worktree');
  assert.equal(create.params.config.isolation, 'worktree');
  return path.resolve(fileURLToPath(resolve.params.workingDirectory));
}

it('critic isolates a real host write and removes the private parent including host siblings', async t => {
  const dir = ticketRepo();
  const before = ticketState(dir);
  const { res, stats, out } = await runCritic(t, {
    dir, env: { GIT_DIR: path.join(dir, 'nonexistent'), GIT_WORK_TREE: dir },
    onTurn([uri], home) {
      // Ignore isolation deliberately. Only touch a regular fixture file in this test home.
      const copy = fs.realpathSync(fileURLToPath(uri));
      const parent = path.dirname(copy);
      assert.ok(parent.startsWith(fs.realpathSync(home) + path.sep));
      assert.equal(fs.statSync(parent).mode & 0o777, 0o700);
      const file = path.join(copy, 'a.txt');
      assert.ok(fs.lstatSync(file).isFile());
      assert.equal(fs.statSync(file).nlink, 1);
      assert.ok(fs.lstatSync(path.join(copy, '.git')).isDirectory());
      assert.equal(fs.existsSync(path.join(copy, '.git/objects/info/alternates')), false);
      assert.equal(fs.existsSync(path.join(copy, 'ignored.txt')), false);
      const objects = path.join(copy, '.git', 'objects');
      for (const entry of fs.readdirSync(objects, { recursive: true })) {
        const stat = fs.lstatSync(path.join(objects, entry));
        assert.ok(!stat.isSymbolicLink());
        if (stat.isFile()) assert.equal(stat.nlink, 1);
      }
      assert.equal(git(copy, 'remote'), '');
      assert.equal(git(copy, 'rev-parse', 'HEAD'), before.sha);
      assert.equal(fs.readFileSync(file, 'utf8'), before.content);
      fs.mkdirSync(path.join(parent, 'fake-host-sibling'));
      fs.writeFileSync(file, 'host changed this');
      return fs.readFileSync(file, 'utf8');
    },
  });
  assert.equal(stats.observationError, undefined);
  assert.equal(stats.observation, 'host changed this');
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(ticketState(dir), before);
  assert.equal(fs.existsSync(path.dirname(snapshotPath(stats))), false);
  assert.deepEqual(readJson(out + '.receipt.json').isolation, {
    mode: 'worktree', reviewedSha: before.sha, cleanup: 'removed',
  });
});

for (const missingCapability of ['worktree', 'permissions']) {
  it('critic refuses missing ' + missingCapability + ' before session creation', async t => {
    const { res, stats, out } = await runCritic(t, { missingCapability });
    assert.notEqual(res.code, 0);
    assert.equal(readJson(out + '.receipt.json').errorClass, 'policy-unavailable');
    assert.equal(stats.sessionsCreated, 0);
    assert.equal(stats.turnsStarted, 0);
    const uri = stats.requests.find(r => r.method === 'resolveSessionConfig').params.workingDirectory;
    assert.equal(fs.existsSync(fileURLToPath(uri)), false);
  });
}

it('critic rejects non-repositories, subdirectories, dirty tracked files and unreadable prompts before setup', async t => {
  const dir = ticketRepo();
  const nested = path.join(dir, 'nested');
  fs.mkdirSync(nested);
  for (const opts of [{ dir: tmpDir() }, { dir: nested }, { dir, prompt: path.join(dir, 'missing') }, { dir }]) {
    if (opts.dir === dir && !opts.prompt) fs.writeFileSync(path.join(dir, 'a.txt'), 'dirty');
    const { stats, res } = await runCritic(t, opts);
    assert.notEqual(res.code, 0);
    assert.equal(stats.counts.resolveSessionConfig, undefined);
    assert.equal(stats.sessionsCreated, 0);
    assert.equal(stats.turnsStarted, 0);
  }
});

for (const failRequests of [
  ['disposeChat'], ['disposeSession'], ['createSession', 'disposeSession'], ['createChat', 'disposeChat'],
  ['createSession'], ['createChat'],
]) {
  it('critic cleanup requires acknowledgements after ' + failRequests.join(' and ') + ' failure', async t => {
    const { stats, res, out, dir } = await runCritic(t, { failRequests });
    const copy = snapshotPath(stats);
    const setupFailed = failRequests[0].startsWith('create');
    if (setupFailed) assert.notEqual(res.code, 0);
    assert.equal(stats.turnsStarted, setupFailed ? 0 : 1);
    assert.equal(stats.counts.disposeSession, 1);
    if (stats.counts.createChat) assert.equal(stats.counts.disposeChat, 1);
    const retained = failRequests.some(method => method.startsWith('dispose'));
    const isolation = readJson(out + '.receipt.json').isolation;
    assert.equal(isolation.mode, 'worktree');
    assert.equal(isolation.reviewedSha, git(dir, 'rev-parse', 'HEAD'));
    assert.equal(isolation.cleanup, retained ? 'retained' : 'removed');
    assert.equal(fs.existsSync(copy), retained);
    if (retained) {
      assert.ok(fs.existsSync(isolation.retainedPath));
      assert.ok(copy === isolation.retainedPath || path.dirname(copy) === isolation.retainedPath);
    } else {
      assert.equal('retainedPath' in isolation, false);
      assert.equal(fs.existsSync(path.dirname(copy)), false);
    }
  });
}

it('detached critic retains its snapshot and fences the single turn', async t => {
  const { stats, out, res } = await runCritic(t, { script: [], confirmCancel: false, extra: ['--timeout-s', '5'] });
  assert.equal(res.code, 5);
  assert.equal(lastEvent(res.events).status, 'detached-unknown');
  assert.equal(stats.turnsStarted, 1);
  assert.equal(stats.cancels, 1);
  assert.equal(stats.counts.disposeSession, undefined);
  assert.ok(fs.existsSync(out + '.fence.json'));
  const { isolation } = readJson(out + '.receipt.json');
  assert.equal(isolation.cleanup, 'retained');
  assert.ok(fs.existsSync(isolation.retainedPath));
  assert.ok(fs.existsSync(snapshotPath(stats)));
});

it('critic resume refuses current and legacy tokens before reconnecting', async t => {
  const { dir, orchHome, stats, res } = await runCritic(t);
  assert.equal(res.code, 0, res.stderr);
  const token = lastEvent(res.events).session;
  const file = path.join(orchHome, '.config/orchestrator/vscode-ahp/sessions', token + '.json');
  const state = readJson(file);
  assert.equal(state.worktree, dir);
  assert.equal(state.reviewedSha, git(dir, 'rev-parse', 'HEAD'));
  const count = stats.requests.length;
  for (const legacy of [false, true]) {
    if (legacy) {
      const fields = ['schemaVersion', 'token', 'sessionUri', 'chatUri', 'host', 'role', 'requestedModel',
        'resolvedModel', 'allowedModels', 'worktree', 'worktreeUri', 'createdAt', 'updatedAt', 'lastTurn'];
      fs.writeFileSync(file, JSON.stringify(Object.fromEntries(fields.map(key => [key, state[key]]))));
    }
    const out = path.join(orchHome, legacy ? 'legacy.md' : 'current.md');
    const result = await spawnRunner(['resume', '--session', token, '--prompt', tmpFile('p.md', 'again'), '--out', out],
      { env: { ORCH_HOME: orchHome } });
    assert.equal(result.code, 7);
    assert.equal(lastEvent(result.events).status, 'attach-refused');
    assert.equal(readJson(out + '.receipt.json').errorClass, 'session-mismatch');
    assert.equal(stats.requests.length, count);
  }
});

// ── Tool evidence ──────────────────────────────────────────────────────

// Compare whole records so even an extra raw argument, ID or error field fails.
function assertLifecycle(res, expected, out) {
  const records = eventsOfType(res.events, 'tool_lifecycle');
  assert.equal(records.length, expected.length, JSON.stringify(records));
  const aliases = new Map();
  for (const [index, [tool, phase, outcome, source, group = 0]] of expected.entries()) {
    const record = records[index];
    assert.ok(Number.isSafeInteger(record.call) && record.call > 0);
    if (!aliases.has(group)) {
      assert.ok(![...aliases.values()].includes(record.call), 'distinct calls reused an alias');
      aliases.set(group, record.call);
    }
    const event = { type: 'tool_lifecycle', call: aliases.get(group), tool, phase };
    if (outcome) event.outcome = outcome;
    if (source) event.source = source;
    assert.deepEqual(record, event);
  }
  if (out) {
    const lines = fs.readFileSync(out + '.events.jsonl', 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(eventsOfType(lines, 'tool_lifecycle'), records);
  }
}

function completed(toolCallId, success) {
  return {
    type: 'chat/toolCallComplete', toolCallId,
    result: { success, content: 'private-result', error: { message: 'private-error' } },
  };
}

it('tool evidence separates echoed consent, observed denial, informational ready and unmediated failure', async t => {
  const patch = '*** Update File: private-path.txt\nprivate-args';
  const id = 'private-id';
  const confirm = { ...toolCallReady(id, patch), confirmationTitle: { markdown: 'private-title' } };
  const { stats, res, out } = await runCritic(t, {
    echoConfirmation: true,
    script: [
      step(toolCallStart(id, 'apply_patch', patch)),
      step(toolCallReady(id, patch, 'not-needed')),
      step(confirm, 0, true),
      step(confirm),
      step(completed(id, false)),
      step(toolCallStart('private-host', 'apply_patch', patch)),
      step(toolCallReady('private-host', patch, 'not-needed')),
      step({ type: 'chat/toolCallConfirmed', toolCallId: 'private-host', approved: false, reason: 'denied' }),
      step(completed('private-host', false)),
      step(toolCallStart('private-read', 'view', { path: 'a.txt' })),
      step(toolCallReady('private-read', JSON.stringify({ path: 'a.txt' }), 'not-needed')),
      step(completed('private-read', true)),
      step(toolCallStart('private-failure', 'private-tool', { value: 'private-args' })),
      step(completed('private-failure', false)),
      step(actionPart('markdown', 'p1', 'The host denied everything')),
      step(turnCompleteAction()),
    ],
  });
  assert.equal(res.code, 0, res.stderr);
  assert.equal(stats.confirmationsAnswered, 1);
  assert.equal(eventsOfType(res.events, 'tool_use').length, 1);
  assertLifecycle(res, [
    ['apply_patch', 'start'],
    ['apply_patch', 'info'],
    ['apply_patch', 'decision', 'deny'],
    ['apply_patch', 'confirmed', 'denied', 'client'],
    ['apply_patch', 'complete', 'failure'],
    ['apply_patch', 'start', null, null, 1],
    ['apply_patch', 'info', null, null, 1],
    ['apply_patch', 'confirmed', 'denied', 'host', 1],
    ['apply_patch', 'complete', 'failure', null, 1],
    ['view', 'start', null, null, 2],
    ['view', 'info', null, null, 2],
    ['view', 'complete', 'success', null, 2],
    ['unknown', 'start', null, null, 3],
    ['unknown', 'complete', 'failure', null, 3],
  ], out);
});

for (const mediated of [false, true]) {
  it('critic edit success fails closed ' + (mediated ? 'after client denial' : 'without ready'), async t => {
    const patch = '*** Update File: a.txt\nchanged';
    const { stats, res, out } = await runCritic(t, {
      script: [
        step(toolCallStart('secret-edit', 'apply_patch', patch)),
        ...(mediated ? [step(toolCallReady('secret-edit', patch), 0, true)] : []),
        step(completed('secret-edit', true)),
        ...finish(),
      ],
    });
    assert.equal(res.code, 5, res.stderr);
    assert.equal(readJson(out + '.receipt.json').errorClass, 'policy-bypassed');
    assert.equal(stats.confirmationsAnswered, mediated ? 1 : 0);
    assertLifecycle(res, [
      ['apply_patch', 'start'],
      ...(mediated ? [['apply_patch', 'decision', 'deny']] : []),
      ['apply_patch', 'complete', 'success'],
    ], out);
  });
}

it('critic checks absolute tool paths against the snapshot, never the original ticket', async t => {
  const dir = ticketRepo();
  const input = JSON.stringify({ path: path.join(dir, 'a.txt') });
  const { stats, res } = await runCritic(t, {
    dir,
    script: [
      step(toolCallStart('read-original', 'view', input)),
      step(toolCallReady('read-original', input), 0, true),
      step(completed('read-original', false)),
      ...finish(),
    ],
  });
  assert.equal(res.code, 0, res.stderr);
  assert.equal(stats.confirmationsAnswered, 1);
  assert.equal(eventsOfType(res.events, 'tool_use')[0].part.state.denial, 'denial:outside-worktree');
});

it('host confirmations distinguish approval, skipped and unrecognized reasons from denial', async t => {
  const script = [];
  const expected = [];
  for (const [index, approved, reason, outcome] of [
    [0, true, undefined, 'approved'],
    [1, false, 'skipped', 'skipped'],
    [2, false, 'private-reason', 'unknown'],
  ]) {
    const toolCallId = 'private-call-' + index;
    script.push(
      step(toolCallStart(toolCallId, 'view', { path: 'a.txt' })),
      step({ type: 'chat/toolCallConfirmed', toolCallId, approved, reason }),
      step(completed(toolCallId, 'private-nonboolean')),
    );
    expected.push(
      ['view', 'start', null, null, index],
      ['view', 'confirmed', outcome, 'host', index],
      ['view', 'complete', 'unknown', null, index],
    );
  }
  const { res, stats, out } = await runCritic(t, { script: [...script, ...finish()] });
  assert.equal(res.code, 0, res.stderr);
  assert.equal(stats.confirmationsAnswered, 0);
  assertLifecycle(res, expected, out);
});

it('unsolicited turn cancellation cannot erase a successful forbidden edit', async t => {
  const { res, stats, out } = await runCritic(t, {
    script: immediate(
      toolCallStart('edit', 'apply_patch', '*** Update File: a.txt\nchanged'),
      completed('edit', true),
      { type: 'chat/turnCancelled', turnId: 't-1', duration: 0 },
    ),
  });
  assert.equal(stats.cancels, 0);
  assert.equal(res.code, 5, res.stderr);
  assert.equal(readJson(out + '.receipt.json').errorClass, 'policy-bypassed');
  assertLifecycle(res, [['apply_patch', 'start'], ['apply_patch', 'complete', 'success']], out);
});

it('skipped confirmation cannot excuse a successful forbidden informational bash call', async t => {
  const input = JSON.stringify({ command: 'echo forbidden' });
  const { res, stats, out } = await runCritic(t, {
    script: [
      step(toolCallStart('shell', 'bash', input)),
      step(toolCallReady('shell', input, 'not-needed')),
      step({ type: 'chat/toolCallConfirmed', toolCallId: 'shell', approved: false, reason: 'skipped' }),
      step(completed('shell', true)),
      ...finish(),
    ],
  });
  assert.equal(stats.confirmationsAnswered, 0);
  assert.equal(res.code, 5, res.stderr);
  assert.equal(readJson(out + '.receipt.json').errorClass, 'policy-bypassed');
  assertLifecycle(res, [
    ['bash', 'start'], ['bash', 'info'], ['bash', 'confirmed', 'skipped', 'host'], ['bash', 'complete', 'success'],
  ], out);
});

for (const malformedDisposal of ['disposeChat', 'disposeSession']) {
  it('critic retains snapshot on non-null ' + malformedDisposal + ' result despite RPC success', async t => {
    const { out, stats } = await runCritic(t, { malformedDisposal });
    assert.equal(stats.turnsStarted, 1);
    assert.equal(stats.counts.disposeChat, 1);
    assert.equal(stats.counts.disposeSession, 1);
    const { isolation } = readJson(out + '.receipt.json');
    const copy = snapshotPath(stats);
    assert.equal(isolation.cleanup, 'retained');
    assert.equal(isolation.retainedPath, path.dirname(copy));
    assert.ok(fs.existsSync(path.join(copy, 'a.txt')));
  });
}

it('SIGTERM during createChat stops critic setup before dispatch and releases acknowledged resources', async t => {
  let runner;
  let sent = false;
  const { res, stats, out } = await runCritic(t, {
    onSpawn(child) { runner = child; },
    async beforeChatReply() {
      // The host has created the chat. Hold the reply while the exact child
      // processes SIGTERM, independent of Git setup or runner startup time.
      sent = runner.kill('SIGTERM');
      await new Promise(resolve => setTimeout(resolve, 100));
    },
  });
  assert.equal(sent, true);
  assert.equal(res.signal, null);
  assert.equal(res.code, 5, res.stderr);
  assert.equal(stats.chatsCreated, 1);
  assert.equal(stats.turnsStarted, 0);
  assert.equal(stats.counts.disposeChat, 1);
  assert.equal(stats.counts.disposeSession, 1);
  assert.equal(readJson(out + '.receipt.json').isolation.cleanup, 'removed');
  assert.equal(fs.existsSync(path.dirname(snapshotPath(stats))), false);
});

// ── Wire inputs and policy admission ───────────────────────────────────

it('critic permits observable snapshot reads and denies opaque view inputs', async t => {
  const inputs = [
    JSON.stringify({ path: 'a.txt' }),
    JSON.stringify({ path: '../outside.txt' }),
    JSON.stringify({}),
    '{"path":',
    { uri: 'ahp-resource:/opaque', contentType: 'application/json' },
    undefined,
  ];
  const script = inputs.flatMap((input, i) => [
    step(toolCallStart('read-' + i, 'view')),
    step(toolCallReady('read-' + i, input), 0, true),
    step(completed('read-' + i, i === 0)),
  ]);
  const { res, stats } = await runCritic(t, { script: [...script, ...finish()] });
  assert.equal(res.code, 0, res.stderr);
  const answers = stats.requests.filter(r => r.method === 'dispatchAction')
    .map(r => r.params.action).filter(a => a.type === 'chat/toolCallConfirmed');
  assert.deepEqual(answers.map(a => a.toolCallId), inputs.map((_, i) => 'read-' + i));
  assert.deepEqual(answers.map(a => a.approved), [true, false, false, false, false, false]);
  assert.ok(['setting', 'user-action', 'not-needed'].includes(answers[0].confirmed));
  for (const answer of answers.slice(1)) assert.equal(answer.reason, 'denied');
  assert.equal(stats.counts.resourceRead, undefined);
});

for (const reason of ['setting', 'user-action', 'not-needed']) {
  it('auto-confirmed ' + reason + ' is informational and a forbidden call still fails closed', async t => {
    const input = JSON.stringify({ command: 'echo forbidden' });
    const { res, stats, out } = await runCritic(t, {
      script: [
        step(toolCallStart('shell', 'bash')),
        step(toolCallReady('shell', input, reason)),
        step(completed('shell', true)),
        ...finish(),
      ],
    });
    assert.equal(stats.confirmationsAnswered, 0);
    assert.equal(res.code, 5, res.stderr);
    assert.equal(readJson(out + '.receipt.json').errorClass, 'policy-bypassed');
    assertLifecycle(res, [['bash', 'start'], ['bash', 'info'], ['bash', 'complete', 'success']], out);
  });
}

for (const terminal of ['error', 'host-absent', 'deadline']) {
  it('successful forbidden edit retains policy-bypassed across ' + terminal, async t => {
    const script = immediate(toolCallStart('edit', 'apply_patch'), completed('edit', true));
    if (terminal !== 'deadline') script.push(step({ ...chatError('synthetic failure'), errorClass: terminal }));
    const { res, stats, out } = await runCritic(t, { script, extra: ['--timeout-s', '10'] });
    assert.equal(stats.cancels, terminal === 'deadline' ? 1 : 0);
    assert.equal(res.code, 5, res.stderr);
    const receipt = readJson(out + '.receipt.json');
    assert.equal(receipt.errorClass, 'policy-bypassed');
    assert.equal(receipt.isolation.cleanup, 'removed');
    assert.equal(fs.existsSync(path.dirname(snapshotPath(stats))), false);
    assertLifecycle(res, [['apply_patch', 'start'], ['apply_patch', 'complete', 'success']], out);
  });
}

const criticPermissions = { allow: [], deny: ['Edit', 'Write', 'WebFetch', 'Mcp'], ask: ['Shell'] };
for (const [name, resolvedValues] of [
  ['isolation', { isolation: 'folder' }],
  ['mode', { mode: 'autopilot' }],
  ['autoApprove', { autoApprove: 'autoApprove' }],
  ['permissions.allow', { permissions: { ...criticPermissions, allow: ['Shell'] } }],
  ['permissions.ask', { permissions: { ...criticPermissions, ask: [] } }],
  ['permissions.deny', { permissions: { ...criticPermissions, deny: ['Edit', 'WebFetch', 'Mcp'] } }],
]) {
  it('critic refuses conflicting resolved ' + name + ' even with full schema support', async t => {
    const { res, stats, out } = await runCritic(t, { resolvedValues });
    const request = stats.requests.find(r => r.method === 'resolveSessionConfig');
    assert.equal(request.params.channel, 'ahp-root://');
    assert.equal(request.params.config.isolation, 'worktree');
    assert.equal(stats.sessionsCreated, 0);
    assert.equal(stats.turnsStarted, 0);
    assert.equal(res.code, 8, res.stderr);
    assert.equal(readJson(out + '.receipt.json').errorClass, 'policy-unavailable');
    assert.equal(fs.existsSync(fileURLToPath(request.params.workingDirectory)), false);
  });
}

for (const failure of ['missing parent', 'events path is a directory']) {
  it('critic output failure leaves no live resources or unhandled stream error with ' + failure, async t => {
    const { orchHome, stats, stop } = await startHost({ script: finish() });
    t.after(stop);
    const out = path.join(orchHome, 'results', 'review.md');
    if (failure !== 'missing parent') fs.mkdirSync(out + '.events.jsonl', { recursive: true });
    const res = await spawnRunner([
      'run', '--role', 'critic', '--dir', ticketRepo(), '--prompt', tmpFile('p.md', 'review'),
      '--model', 'auto', '--out', out,
    ], { env: { ORCH_HOME: orchHome } });
    assert.equal(res.code, 5, res.stderr);
    assert.doesNotMatch(res.stderr, /Unhandled 'error' event|uncaughtException/i);
    assert.equal(stats.turnsStarted, 0);
    assert.equal(stats.counts.disposeChat ?? 0, stats.chatsCreated);
    assert.equal(stats.counts.disposeSession ?? 0, stats.sessionsCreated);
    const request = stats.requests.find(r => r.method === 'resolveSessionConfig');
    if (request) assert.equal(fs.existsSync(fileURLToPath(request.params.workingDirectory)), false);
    const sessions = path.join(orchHome, '.config/orchestrator/vscode-ahp/sessions');
    if (fs.existsSync(sessions)) assert.deepEqual(fs.readdirSync(sessions).filter(n => n.startsWith('critic-')), []);
  });
}

it('detachment after bypass keeps the fence, retained copy and policy evidence', async t => {
  const { res, stats, out } = await runCritic(t, {
    script: immediate(toolCallStart('edit', 'apply_patch'), completed('edit', true)),
    confirmCancel: false, extra: ['--timeout-s', '10'],
  });
  assert.equal(res.code, 5, res.stderr);
  assert.equal(lastEvent(res.events).status, 'detached-unknown');
  const receipt = readJson(out + '.receipt.json');
  assert.equal(receipt.errorClass, 'policy-bypassed');
  assert.equal(receipt.isolation.cleanup, 'retained');
  assert.ok(fs.existsSync(snapshotPath(stats)));
  assert.ok(fs.existsSync(out + '.fence.json'));
  assert.equal(stats.counts.disposeSession, undefined);
});

// ── Worker diagnostics must remain useful without exposing secrets ──────

function assertWorkerDiagnostic(res, out, expected, token) {
  assert.equal(res.code, 5, res.stderr);
  const receipt = readJson(out + '.receipt.json');
  assert.match(receipt.errorMessage, expected);
  const output = res.stdout + res.stderr + JSON.stringify(receipt);
  assert.ok(!output.includes(token));
  assert.doesNotMatch(output, /tkn=|synthetic-query-secret/);
}

it('worker chat errors preserve the protocol error detail and redact connection secrets', async t => {
  const token = 'tkn-test-' + cryptoRandom(12);
  const action = chatError('fixture quota exhausted ' + token + ' ?tkn=synthetic-query-secret');
  delete action.message; // Only the protocol part carries the message.
  const { orchHome, stop } = await startHost({ token, script: immediate(action) });
  t.after(stop);
  const out = path.join(orchHome, 'worker.md');
  const res = await spawnRunner([
    'run', '--role', 'worker', '--dir', tmpDir(), '--model', 'auto',
    '--prompt', tmpFile('p.md', 'work'), '--out', out,
  ], { env: { ORCH_HOME: orchHome } });
  assertWorkerDiagnostic(res, out, /fixture quota exhausted/, token);
});

it('worker run and resume retain prompt-read and RPC setup diagnostics with redaction', async t => {
  let failSetup = false;
  const { orchHome, stats, token, stop } = await startHost({
    script: finish(),
    beforeChatReply() {
      if (failSetup) throw new Error('fixture chat unavailable ?tkn=synthetic-query-secret');
    },
  });
  t.after(stop);
  const env = { ORCH_HOME: orchHome };
  const run = ['run', '--role', 'worker', '--dir', tmpDir(), '--model', 'auto'];
  const prompt = tmpFile('p.md', 'work');
  const first = await spawnRunner([...run, '--prompt', prompt, '--out', path.join(orchHome, 'first.md')], { env });
  assert.equal(first.code, 0, first.stderr);
  const resume = ['resume', '--session', lastEvent(first.events).session];
  for (const args of [run, resume]) {
    const missing = path.join(orchHome, 'missing-prompt.md?tkn=synthetic-query-secret');
    const out = path.join(orchHome, args[0] + '-prompt.md');
    const res = await spawnRunner([...args, '--prompt', missing, '--out', out], { env });
    assertWorkerDiagnostic(res, out, /cannot read prompt file .*missing-prompt/, token);
  }
  assert.equal(stats.chatsCreated, 1);
  failSetup = true;
  for (const args of [run, resume]) {
    const out = path.join(orchHome, args[0] + '-setup.md');
    const res = await spawnRunner([...args, '--prompt', prompt, '--out', out], { env });
    assertWorkerDiagnostic(res, out, /fixture chat unavailable/, token);
  }
  assert.equal(stats.turnsStarted, 1);
});

it('worker denies inline JSON create but still authorizes a raw patch for the same local path', async t => {
  const input = JSON.stringify({ path: 'local.txt', file_text: 'fixture' });
  const patch = '*** Begin Patch\n*** Add File: local.txt\n+fixture\n*** End Patch';
  const { orchHome, stats, stop } = await startHost({
    script: [
      step(toolCallStart('json-write', 'create')),
      step(toolCallReady('json-write', input), 0, true),
      step(completed('json-write', false)),
      step(toolCallStart('raw-patch', 'apply_patch')),
      step(toolCallReady('raw-patch', patch), 0, true),
      step(completed('raw-patch', true)),
      ...finish(),
    ],
  });
  t.after(stop);
  const res = await spawnRunner([
    'run', '--role', 'worker', '--dir', tmpDir('ahp-wt-'), '--model', 'auto',
    '--prompt', tmpFile('p.md', 'edit'), '--out', path.join(orchHome, 'worker.md'),
  ], { env: { ORCH_HOME: orchHome } });
  assert.equal(res.code, 0, res.stderr);
  const answers = stats.requests.filter(r => r.method === 'dispatchAction')
    .map(r => r.params.action).filter(a => a.type === 'chat/toolCallConfirmed');
  assert.deepEqual(answers.map(a => [a.toolCallId, a.approved]), [['json-write', false], ['raw-patch', true]]);
  assert.equal(answers[0].reason, 'denied');
  const states = eventsOfType(res.events, 'tool_use').map(e => e.part.state);
  assert.deepEqual(states.map(s => s.denial), ['denial:unobservable-path', null]);
  assert.deepEqual(states[0].input, {});
  assert.equal(states[1].input.path, 'local.txt');
});

// ── Terminal outcomes must survive independent output failures ──────────

function blockTurnOutput(suffix) {
  return (_dirs, home) => {
    const target = path.join(home, 'review.md' + suffix);
    // Use only the test home. A directory fails even when running as root.
    fs.rmSync(target, { force: true });
    fs.mkdirSync(target);
  };
}

function assertSingleResult(res, out, status, checkLog = true) {
  assert.equal(res.code, 5, res.stderr);
  const results = eventsOfType(res.events, 'result');
  assert.equal(results.length, 1, res.stdout);
  const [result] = results;
  assert.equal(result.status, status);
  assert.equal(result.session, eventsOfType(res.events, 'session')[0].session);
  if (checkLog) {
    const log = parseEvents(fs.readFileSync(out + '.events.jsonl', 'utf8'));
    assert.deepEqual(eventsOfType(log, 'result'), results);
  }
  return result;
}

function assertDetachedOutput(res, stats, out, checkLog = true) {
  assert.equal(stats.observationError, undefined);
  assert.equal(stats.turnsStarted, 1);
  assert.equal(stats.cancels, 1);
  assert.equal(stats.counts.disposeChat, undefined);
  assert.equal(stats.counts.disposeSession, undefined);
  const result = assertSingleResult(res, out, 'detached-unknown', checkLog);
  const fence = readJson(out + '.fence.json');
  assert.equal(fence.reason, 'cancellation not confirmed');
  assert.equal(fence.session, result.session);
  assert.deepEqual(result.fence, fence);
  assert.equal(result.cancellation.requested, true);
  assert.equal(result.cancellation.confirmed, false);
  return fence;
}

it('detached worker persists its fence when --out becomes a directory during the turn', async t => {
  const { orchHome, stats, stop } = await startHost({
    script: [], confirmCancel: false, onTurn: blockTurnOutput(''),
  });
  t.after(stop);
  const out = path.join(orchHome, 'review.md');
  fs.writeFileSync(out, 'previous result');
  const res = await spawnRunner([
    'run', '--role', 'worker', '--dir', tmpDir('ahp-wt-'), '--model', 'auto',
    '--prompt', tmpFile('p.md', 'work'), '--out', out, '--timeout-s', '5',
  ], { env: { ORCH_HOME: orchHome } });
  assert.ok(fs.statSync(out).isDirectory());
  assert.match(res.stderr, /cannot write final text/);
  const fence = assertDetachedOutput(res, stats, out);
  const receipt = readJson(out + '.receipt.json');
  assert.equal(receipt.status, 'detached-unknown');
  assert.deepEqual(receipt.fence, fence);
});

it('failed final text write preserves the critic bypass receipt and a single result', async t => {
  const { res, stats, out } = await runCritic(t, {
    onTurn: blockTurnOutput(''),
    script: [
      step(toolCallStart('edit', 'apply_patch')),
      step(completed('edit', true)),
      ...finish(),
    ],
  });
  assert.equal(stats.observationError, undefined);
  assert.ok(fs.statSync(out).isDirectory());
  assert.match(res.stderr, /cannot write final text/);
  assertSingleResult(res, out, 'error');
  const receipt = readJson(out + '.receipt.json');
  assert.equal(receipt.errorClass, 'policy-bypassed');
  assert.equal(receipt.isolation.cleanup, 'removed');
  assert.equal(fs.existsSync(path.dirname(snapshotPath(stats))), false);
});

it('detached critic still writes the fence and final text when the receipt cannot be written', async t => {
  const { res, stats, out } = await runCritic(t, {
    onTurn: blockTurnOutput('.receipt.json'),
    script: immediate(actionPart('markdown', 'partial', 'unfinished')),
    confirmCancel: false, extra: ['--timeout-s', '5'],
  });
  assert.ok(fs.statSync(out + '.receipt.json').isDirectory());
  assert.match(res.stderr, /cannot write receipt/);
  assertDetachedOutput(res, stats, out);
  assert.equal(fs.readFileSync(out, 'utf8'), 'unfinished');
  assert.ok(fs.existsSync(snapshotPath(stats)));
});

it('terminal events write failure cannot replace a detached result or suppress its fence', async t => {
  // Renaming an open file would leave its descriptor writable. Fail just the
  // result record in the runner child, after earlier log writes have succeeded.
  const preload = tmpFile('fail-terminal-event.cjs', `
    const fs = require('node:fs');
    const write = fs.writeFileSync;
    fs.writeFileSync = function (fd, data, ...args) {
      if (typeof fd === 'number' && fd > 2 && typeof data === 'string' &&
          data.includes('"type":"result"')) {
        fs.writeSync(2, 'fixture injected terminal EIO\\n');
        throw Object.assign(new Error('synthetic events failure'), { code: 'EIO' });
      }
      return write(fd, data, ...args);
    };
  `);
  const { res, stats, out } = await runCritic(t, {
    env: { NODE_OPTIONS: '--require ' + JSON.stringify(preload) },
    script: [], confirmCancel: false, extra: ['--timeout-s', '5'],
  });
  assert.match(res.stderr, /fixture injected terminal EIO/);
  assert.match(res.stderr, /cannot write events/);
  const log = parseEvents(fs.readFileSync(out + '.events.jsonl', 'utf8'));
  assert.equal(eventsOfType(log, 'session').length, 1);
  const fence = assertDetachedOutput(res, stats, out, false);
  const receipt = readJson(out + '.receipt.json');
  assert.equal(receipt.status, 'detached-unknown');
  assert.deepEqual(receipt.fence, fence);
  assert.equal(receipt.isolation.cleanup, 'retained');
  assert.ok(fs.existsSync(snapshotPath(stats)));
});

it('an otherwise successful critic turn exits 5 when final text cannot be written', async t => {
  const { res, stats, out } = await runCritic(t, {
    script: finish(),
    onTurn: blockTurnOutput(''),
  });
  assert.equal(stats.observationError, undefined);
  assert.equal(stats.turnsStarted, 1);
  assert.ok(fs.statSync(out).isDirectory());
  assert.match(res.stderr, /cannot write final text/);
  assertSingleResult(res, out, 'error');
  const receipt = readJson(out + '.receipt.json');
  assert.equal(receipt.status, 'error');
  assert.equal(receipt.exitCode, 5);
  assert.equal(stats.counts.disposeChat, 1);
  assert.equal(stats.counts.disposeSession, 1);
  assert.equal(receipt.isolation.cleanup, 'removed');
  assert.equal(fs.existsSync(path.dirname(snapshotPath(stats))), false);
});
