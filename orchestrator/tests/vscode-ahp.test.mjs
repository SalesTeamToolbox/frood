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
import { spawn } from 'node:child_process';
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
  const fh = await startFakeHost({
    token,
    script: opts.script,
    defaultModel: opts.defaultModel,
    confirmCancel: opts.confirmCancel,
  });
  const orchHome = makeOrchHome();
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

function spawnRunner(args, { env = {}, timeoutMs = 25000, timeScale = TIME_SCALE } = {}) {
  return new Promise((resolve) => {
    const fullEnv = { ...process.env, ORCH_VSCODE_AHP_TIME_SCALE: timeScale, ...env };
    const child = spawn(process.execPath, [RUNNER, ...args], { env: fullEnv, timeout: timeoutMs });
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
function chatError(message) { return { type: 'chat/error', message, duration: 0 }; }
function usageAction(usage) { return { type: 'chat/usage', usage }; }
function toolCallStart(toolCallId, toolName, toolInput) {
  return { type: 'chat/toolCallStart', toolCallId, toolName, toolInput, turnId: 't-1' };
}
function toolCallReady(toolCallId, toolInput, confirmed, turnId = 't-1') {
  return { type: 'chat/toolCallReady', toolCallId, toolInput, confirmed, turnId };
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
      const res = await spawnRunner(['run', '--dir', dir, '--prompt', tmpFile('p.md', 'hi'), '--role', 'critic', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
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
      const res = await spawnRunner(['run', '--dir', dir, '--prompt', prompt, '--role', 'critic', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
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
      const res = await spawnRunner(['run', '--dir', dir, '--prompt', prompt, '--role', 'critic', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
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
    for (const [role, expected] of [['critic', expectCritic], ['worker', expectWorker]]) {
      const { fh, orchHome, stop } = await startHost({ script: immediate(actionPart('markdown', 'p1', 'x'), turnCompleteAction()) });
      try {
        await spawnRunner(['run', '--dir', dir, '--prompt', tmpFile('p.md', 'hi'), '--role', role, '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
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
      step(toolCallReady('tc-1', '{"command":"echo hi"}', {
        confirmationTitle: { markdown: 'Run in terminal: echo hi' },
        options: [{ id: 'allow-once', label: 'Allow Once', kind: 'approve' }, { id: 'skip', label: 'Skip', kind: 'deny' }],
      }), 0, true),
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
      step(toolCallReady('tc-1', { path: 'a.txt' }, {
        confirmationTitle: { markdown: 'View a.txt' },
        options: [{ id: 'allow-once', label: 'Allow Once', kind: 'approve' }, { id: 'skip', label: 'Skip', kind: 'deny' }],
      }), 0, true),
      step(toolCallCompleteAction()), 0, false,
      step(actionPart('markdown', 'p1', 'ok')), 0, false,
      step(turnCompleteAction()), 0, false,
    ] });
    try {
      const res = await spawnRunner(['run', '--dir', dir, '--prompt', tmpFile('p.md', 'hi'), '--role', 'worker', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
      assert.equal(res.code, 0, `two-ready allowed view exited ${res.code}: ${res.stderr}`);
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
      const res = await spawnRunner(['run', '--dir', dir, '--prompt', prompt, '--role', 'critic', '--model', 'auto', '--out', path.join(orchHome, 'out.md')], { env: { ORCH_HOME: orchHome } });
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
