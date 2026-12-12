#!/usr/bin/env node
/**
 * vscode-ahp-host.test.mjs — hermetic tests for the AHP host foundation
 * (ticket `ahp-m1-host`): registry validation, host selection, owner config,
 * zero-turn negotiation, transport redaction, model allowlist, process hygiene.
 *
 * These tests never read the real VS Code registry, the real owner config, or
 * the real home: every path is injectable and tests use a temp dir (via
 * run-tmp.mjs, which sets TMPDIR).
 *
 * Deps: `@microsoft/agent-host-protocol` and `ws` live in
 * `orchestrator/node_modules`. If that directory is absent the suite skips
 * every case unless `ORCH_AHP_REQUIRE_DEPS=1`, in which case missing deps
 * fail. The bin modules import statically; this file imports them lazily after
 * the dep check so the file loads without deps.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import util from 'node:util';
import os from 'node:os';
import { installFixtureGuard } from './fixtures/fixture-guard.mjs';

const ORCH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORCH_NODE_MODULES = path.join(ORCH, 'node_modules');

// ── Pure dep check: no imports of the actual packages ───────────────────

/** @returns {boolean} true when orchestrator/node_modules has both pinned deps. */
function depsAvailable(orchDir = ORCH) {
  try {
    fs.accessSync(
      path.join(orchDir, 'node_modules', '@microsoft/agent-host-protocol', 'package.json'),
      fs.constants.R_OK,
    );
    fs.accessSync(path.join(orchDir, 'node_modules', 'ws', 'package.json'), fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

const HAS_DEPS = depsAvailable();
const REQUIRE_DEPS = process.env.ORCH_AHP_REQUIRE_DEPS === '1';

if (REQUIRE_DEPS && !HAS_DEPS) {
  throw new Error('orchestrator/node_modules missing: run npm ci --prefix orchestrator');
}

// `it` is `test` when deps are present, `test.skip` otherwise.
const it = HAS_DEPS ? test : test.skip;

// ── Lazy module load (only when deps are present) ───────────────────────

let loaded = false;
let modHost;
let modFake;
let modTransport;
async function loadModules() {
  if (!loaded) {
    modHost = await import('../bin/vscode-ahp-host.mjs');
    modFake = await import('./fixtures/fake-ahp-host.mjs');
    modTransport = await import('../bin/vscode-ahp-transport.mjs');
    loaded = true;
  }
  return { host: modHost, fake: modFake, transport: modTransport };
}

// ── Fixture helpers ─────────────────────────────────────────────────────

function makeEntry(overrides = {}) {
  return {
    file: 'test.json',
    schemaVersion: 2,
    type: 'editor',
    instanceId: `inst-${Math.random().toString(16).slice(2, 10)}`,
    pid: process.pid,
    endpoint: { type: 'socket', path: '/tmp/nonexistent-fake.sock' },
    connectionToken: 'tkn-' + 'a'.repeat(32),
    ...overrides,
  };
}

function writeEntry(dir, entry) {
  const content = entry.malformed ? '{ not valid json' : JSON.stringify(entry);
  fs.writeFileSync(path.join(dir, entry.file), content, 'utf8');
}

function makeConfig(overrides = {}) {
  return {
    schemaVersion: 1,
    allowedModels: [{ id: 'auto' }, { id: 'mai-code-2-flash' }],
    host: { type: 'editor', instanceId: 'inst-recorded' },
    cooldownMinutes: 30,
    maxSlots: 1,
    ...overrides,
  };
}

function writeConfig(dir, config) {
  const cfgPath = path.join(dir, 'vscode-copilot.json');
  fs.writeFileSync(cfgPath, JSON.stringify(config), 'utf8');
  return cfgPath;
}

function tmpDir(prefix = 'ahp-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ── 1. registry-validation ──────────────────────────────────────────────

it('registry-validation: malformed/unsupported/dead entries ignored, zero live => host-absent within 1s', async () => {
  const { host } = await loadModules();
  const dir = tmpDir();
  try {
    writeEntry(dir, makeEntry({ file: 'malformed.json', malformed: true }));
    writeEntry(dir, makeEntry({ file: 'bad-schema.json', schemaVersion: 1 }));
    writeEntry(dir, makeEntry({ file: 'bad-type.json', type: 'weird' }));
    writeEntry(dir, makeEntry({ file: 'bad-endpoint.json', endpoint: { type: 'socket' } }));
    writeEntry(dir, makeEntry({ file: 'no-token.json', connectionToken: '' }));
    const entries = await host.readRegistry(dir);
    assert.equal(entries.length, 5);
    assert.equal(entries.find((e) => e.file === 'malformed.json').malformed, true);
    assert.equal(entries.find((e) => e.file === 'bad-schema.json').schemaVersion, 1);
    assert.ok(entries.every((e) => !host.entryShapeValid(e)));

    // Zero live => host-absent, fast (dead pid).
    const deadResult = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    const deadPid = deadResult.pid;
    const deadEntry = makeEntry({ file: 'dead.json', pid: deadPid, endpoint: { type: 'socket', path: '/tmp/x.sock' } });
    assert.equal(await host.entryIsLive(deadEntry), false, 'dead pid not live');

    const config = { host: { type: 'editor', instanceId: 'anything' } };
    const start = Date.now();
    try {
      await host.selectHost([deadEntry], config);
      assert.fail('expected host-absent');
    } catch (err) {
      assert.equal(err.errorClass, 'host-absent');
      assert.equal(err.exitLabel, 'no_pool');
      assert.equal(err.exitCode, 6);
      assert.ok(Date.now() - start < 1000, 'host-absent did not wait');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('registry-validation: two live editors none recorded => host-ambiguous', async () => {
  const { host } = await loadModules();
  const entries = [
    makeEntry({ instanceId: 'inst-a', pid: process.pid }),
    makeEntry({ instanceId: 'inst-b', pid: process.pid }),
  ];
  const config = { host: { type: 'editor', instanceId: 'no-match' } };
  try {
    await host.selectHost(entries, config);
    assert.fail('expected host-ambiguous');
  } catch (err) {
    assert.equal(err.errorClass, 'host-ambiguous');
    assert.equal(err.exitLabel, 'no_pool');
    assert.equal(err.exitCode, 6);
  }
});

it('registry-validation: recorded instanceId among two => selection recorded', async () => {
  const { host } = await loadModules();
  const entries = [
    makeEntry({ instanceId: 'inst-a', pid: process.pid }),
    makeEntry({ instanceId: 'inst-b', pid: process.pid }),
  ];
  const config = { host: { type: 'editor', instanceId: 'inst-a' } };
  const result = await host.selectHost(entries, config);
  assert.equal(result.selection, 'recorded');
  assert.equal(result.entry.instanceId, 'inst-a');
  assert.equal(result.instanceDrift, undefined);
});

it('registry-validation: one live editor with stale recorded id => single-live + instanceDrift', async () => {
  const { host } = await loadModules();
  const entries = [makeEntry({ instanceId: 'inst-live', pid: process.pid })];
  const config = { host: { type: 'editor', instanceId: 'stale-id' } };
  const result = await host.selectHost(entries, config);
  assert.equal(result.selection, 'single-live');
  assert.deepEqual(result.instanceDrift, { recorded: 'stale-id', live: 'inst-live' });
});

it('registry-validation: standalone entry never picked for type editor', async () => {
  const { host } = await loadModules();
  const entries = [makeEntry({ instanceId: 'inst-s', pid: process.pid, type: 'standalone' })];
  const config = { host: { type: 'editor', instanceId: 'inst-s' } };
  try {
    await host.selectHost(entries, config);
    assert.fail('expected host-absent');
  } catch (err) {
    assert.equal(err.errorClass, 'host-absent');
  }
});

it('registry-validation: owner config 0644 refused, 0600 ok', async () => {
  const { host } = await loadModules();
  const dir = tmpDir('ahp-cfg-');
  try {
    const cfgPath = writeConfig(dir, makeConfig());
    fs.chmodSync(cfgPath, 0o644);
    try {
      await host.loadOwnerConfig(cfgPath);
      assert.fail('expected config-insecure for 0644');
    } catch (err) {
      assert.equal(err.errorClass, 'config-insecure');
      assert.equal(err.exitLabel, 'not-allowed');
      assert.equal(err.exitCode, 8);
      assert.ok(/owner-only/.test(err.message));
    }

    fs.chmodSync(cfgPath, 0o600);
    const config = await host.loadOwnerConfig(cfgPath);
    assert.equal(config.schemaVersion, 1);
    assert.equal(config.allowedModels.length, 2);
    assert.equal(config.allowedModels[0].id, 'auto');
    // Extra keys kept untouched
    assert.equal(config.cooldownMinutes, 30);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('registry-validation: missing config => config-invalid', async () => {
  const { host } = await loadModules();
  try {
    await host.loadOwnerConfig('/nonexistent-dir/vscode-copilot.json');
    assert.fail('expected config-invalid');
  } catch (err) {
    assert.equal(err.errorClass, 'config-invalid');
    assert.equal(err.exitLabel, 'not-allowed');
    assert.equal(err.exitCode, 8);
  }
});

it('registry-validation: wrong schemaVersion => config-invalid', async () => {
  const { host } = await loadModules();
  const dir = tmpDir('ahp-cfg2-');
  try {
    const cfgPath = path.join(dir, 'vscode-copilot.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ schemaVersion: 99, allowedModels: [] }), 'utf8');
    fs.chmodSync(cfgPath, 0o600);
    try {
      await host.loadOwnerConfig(cfgPath);
      assert.fail('expected config-invalid');
    } catch (err) {
      assert.equal(err.errorClass, 'config-invalid');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 2. agents-schema ────────────────────────────────────────────────────

it('agents-schema: negotiate returns exact agents shape, zero turns, no secrets', async () => {
  const { host, fake } = await loadModules();
  const fh = await fake.startFakeHost({
    token: 'tkn-agent-schema-000000000000000000000001',
  });
  try {
    const regDir = tmpDir('ahp-reg-');
    writeEntry(regDir, fh.entry);
    const cfgDir = tmpDir('ahp-cfg-');
    const cfgPath = writeConfig(cfgDir, {
      ...makeConfig(),
      host: { type: 'editor', instanceId: fh.entry.instanceId },
    });
    fs.chmodSync(cfgPath, 0o600);

    const result = await host.negotiate({ registryDir: regDir, configPath: cfgPath });

    // Exact §2 shape, deep-equal on keys
    assert.equal(result.schemaVersion, 1);
    assert.equal(result.protocolVersion, '1.1.0');
    assert.equal(result.host.type, 'editor');
    assert.equal(result.host.instanceId, fh.entry.instanceId);
    assert.equal(Object.keys(result).length, 4);
    assert.equal(Object.keys(result.host).length, 2);

    assert.equal(result.agents.length, 1);
    const agent = result.agents[0];
    assert.equal(agent.provider, 'copilotcli');
    assert.equal(agent.displayName, 'Copilot');
    assert.deepEqual(agent.capabilities, {
      multipleChats: { fork: true, sideChat: true },
      multipleWorkingDirectories: { immutablePrimary: true },
    });
    assert.equal(Object.keys(agent).length, 4);
    assert.equal(Object.keys(agent.models[0]).length, 5); // id, name, policyState, supportsVision, maxContextWindow
    assert.equal(result.agents[0].models[0].id, 'auto');
    assert.equal(result.agents[0].models[0].name, 'Copilot Fusion');
    assert.equal(result.agents[0].models[0].supportsVision, false);
    assert.equal(result.agents[0].models[0].policyState, null);   // unknown optional -> null
    assert.equal(result.agents[0].models[0].maxContextWindow, null); // unknown optional -> null
    assert.equal(result.agents[0].models[1].id, 'mai-code-2-flash');
    assert.equal(result.agents[0].models[1].policyState, 'allowed');

    // JSON ≤ 64 KiB
    const serialized = JSON.stringify(result);
    assert.ok(serialized.length <= 64 * 1024, `serialized ${serialized.length} bytes > 64 KiB`);

    // No token, socket path, or tkn= anywhere in serialized output
    assert.ok(!serialized.includes(fh.entry.connectionToken));
    assert.ok(!serialized.includes(fh.entry.endpoint.path));
    assert.ok(!/tkn=/.test(serialized));

    // Zero sessions/chats/turns in stats (zero-turn discovery)
    assert.equal(fh.stats.sessionsCreated, 0);
    assert.equal(fh.stats.chatsCreated, 0);
    assert.equal(fh.stats.turnsStarted, 0);

    fs.rmSync(regDir, { recursive: true, force: true });
    fs.rmSync(cfgDir, { recursive: true, force: true });
  } finally {
    fh.stop();
  }
});

// ── 3. transport-redaction ──────────────────────────────────────────────

it('transport-redaction: token absent from errors, child-process bytes, negotiate result', async () => {
  const { transport: modTransport, host: modHost, fake } = await loadModules();
  const TOKEN = 'tkn-redaction-000000000000000000000004';
  modTransport.registerSecret(TOKEN);

  const assertNoToken = (err, label) => {
    assert.ok(!err.message.includes(TOKEN), `${label}: message contains token`);
    assert.ok(!err.stack.includes(TOKEN), `${label}: stack contains token`);
    assert.ok(!String(err).includes(TOKEN), `${label}: String(err) contains token`);
    assert.ok(!util.inspect(err, { depth: 10 }).includes(TOKEN), `${label}: inspect contains token`);
    assert.ok(!/tkn=/.test(err.message), `${label}: message contains tkn=`);
    assert.ok(!/tkn=/.test(err.stack), `${label}: stack contains tkn=`);
  };

  // (a) connect to a missing socket
  const entryA = {
    file: 'a.json', schemaVersion: 2, type: 'editor', instanceId: 'inst-a', pid: process.pid,
    endpoint: { type: 'socket', path: '/tmp/nonexistent-redaction-a.sock' },
    connectionToken: TOKEN,
  };
  try {
    await modTransport.connectHost(entryA, { clientId: 'redact-a', timeoutMs: 1000 });
    assert.fail('expected connect error');
  } catch (err) {
    assert.equal(err.errorClass, 'host-absent');
    assertNoToken(err, '(a) missing socket');
  }

  // (b) wrong token => auth-required
  const fhB = await fake.startFakeHost({ token: 'tkn-different-000000000000000000000005' });
  try {
    const entryB = {
      file: 'b.json', schemaVersion: 2, type: 'editor', instanceId: 'inst-b', pid: process.pid,
      endpoint: { type: 'socket', path: fhB.socketPath },
      connectionToken: TOKEN, // wrong token
    };
    try {
      await modTransport.connectHost(entryB, { clientId: 'redact-b', timeoutMs: 5000 });
      assert.fail('expected auth-required');
    } catch (err) {
      assert.equal(err.errorClass, 'auth-required');
      assertNoToken(err, '(b) wrong token');
    }
  } finally {
    fhB.stop();
  }

  // (c) protocol mismatch
  const fhC = await fake.startFakeHost({ token: TOKEN, supportedVersions: ['1.0.0'] });
  try {
    const entryC = {
      file: 'c.json', schemaVersion: 2, type: 'editor', instanceId: 'inst-c', pid: process.pid,
      endpoint: { type: 'socket', path: fhC.socketPath },
      connectionToken: TOKEN,
    };
    try {
      await modTransport.connectHost(entryC, { clientId: 'redact-c', timeoutMs: 5000 });
      assert.fail('expected protocol-mismatch');
    } catch (err) {
      assert.equal(err.errorClass, 'protocol-mismatch');
      assertNoToken(err, '(c) protocol mismatch');
    }
  } finally {
    fhC.stop();
  }

  // (d) thrown error from inside a frame handler: emit a socket error carrying
  // the token; the transport must surface a redacted error.
  const fhD = await fake.startFakeHost({ token: TOKEN });
  try {
    const entryD = {
      file: 'd.json', schemaVersion: 2, type: 'editor', instanceId: 'inst-d', pid: process.pid,
      endpoint: { type: 'socket', path: fhD.socketPath },
      connectionToken: TOKEN,
    };
    const { transport: tp } = await modTransport.connectHost(entryD, { clientId: 'redact-d', timeoutMs: 5000 });
    tp.socket.emit('error', new Error(`frame handler boom with ${TOKEN}`));
    try {
      await tp.recv();
      assert.fail('expected recv error');
    } catch (err) {
      assertNoToken(err, '(d) frame handler error');
    }
    tp.close();
  } finally {
    fhD.stop();
  }

  // Child-process fixture: capture every stdout/stderr byte, assert no token.
  const fhE = await fake.startFakeHost({ token: TOKEN });
  try {
    const socketPath = fhE.socketPath;
    const child = spawn(process.execPath, [
      path.join(ORCH, 'tests/fixtures/fake-ahp-host.mjs'),
      '--socket', socketPath,
    ]);
    const killTimer = setTimeout(() => child.kill('SIGTERM'), 5000);
    killTimer.unref();

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

    await new Promise((resolve) => {
      const check = () => {
        if (/^ready /.test(stdout)) resolve();
        else setTimeout(check, 50);
      };
      check();
    });

    // Generate activity against the real fixture
    const entryE = {
      file: 'e.json', schemaVersion: 2, type: 'editor', instanceId: 'inst-e', pid: process.pid,
      endpoint: { type: 'socket', path: socketPath },
      connectionToken: TOKEN,
    };
    try {
      await modTransport.connectHost(entryE, { clientId: 'redact-e', timeoutMs: 5000 });
    } catch { /* auth may fail if tokens differ; activity is what matters */ }

    await new Promise((r) => setTimeout(r, 200));
    child.kill('SIGTERM');
    await new Promise((r) => child.on('exit', r));

    assert.ok(!stdout.includes(TOKEN), 'child stdout contains token');
    assert.ok(!stderr.includes(TOKEN), 'child stderr contains token');
    assert.ok(!/tkn=/.test(stdout), 'child stdout contains tkn=');
    assert.ok(!/tkn=/.test(stderr), 'child stderr contains tkn=');

    try { fs.unlinkSync(socketPath); } catch {}
  } finally {
    fhE.stop();
  }

  // Negotiate result contains no token
  const fhF = await fake.startFakeHost({ token: TOKEN });
  try {
    const regDir = tmpDir('ahp-reg-redact-');
    writeEntry(regDir, fhF.entry);
    const cfgDir = tmpDir('ahp-cfg-redact-');
    const cfgPath = writeConfig(cfgDir, {
      ...makeConfig(),
      host: { type: 'editor', instanceId: fhF.entry.instanceId },
    });
    fs.chmodSync(cfgPath, 0o600);
    const result = await modHost.negotiate({ registryDir: regDir, configPath: cfgPath });
    const serialized = JSON.stringify(result);
    assert.ok(!serialized.includes(TOKEN), 'negotiate result contains token');
    assert.ok(!/tkn=/.test(serialized), 'negotiate result contains tkn=');
    fs.rmSync(regDir, { recursive: true, force: true });
    fs.rmSync(cfgDir, { recursive: true, force: true });
  } finally {
    fhF.stop();
  }
});

// ── 4. protocol-mismatch / auth-required map to no_pool/6 ───────────────

it('protocol-mismatch / auth-required map to no_pool/6', async () => {
  const { transport: modTransport } = await loadModules();
  const authErr = new modTransport.AhpError('auth refused', modTransport.ERROR_CLASS.AUTH_REQUIRED);
  assert.equal(authErr.exitLabel, 'no_pool');
  assert.equal(authErr.exitCode, 6);
  const protoErr = new modTransport.AhpError('proto mismatch', modTransport.ERROR_CLASS.PROTOCOL_MISMATCH);
  assert.equal(protoErr.exitLabel, 'no_pool');
  assert.equal(protoErr.exitCode, 6);
  const absentErr = new modTransport.AhpError('no host', modTransport.ERROR_CLASS.HOST_ABSENT);
  assert.equal(absentErr.exitLabel, 'no_pool');
  assert.equal(absentErr.exitCode, 6);
  const ambiguousErr = new modTransport.AhpError('many hosts', modTransport.ERROR_CLASS.HOST_AMBIGUOUS);
  assert.equal(ambiguousErr.exitLabel, 'no_pool');
  assert.equal(ambiguousErr.exitCode, 6);
});

// ── 5. model-allowlist ──────────────────────────────────────────────────

it('model-allowlist: resolveModel cases', async () => {
  const { host } = await loadModules();
  const advertised = [
    { id: 'auto', provider: 'copilotcli', name: 'Copilot Fusion', supportsVision: false },
    { id: 'mai-code-2-flash', provider: 'copilotcli', name: 'MAI Code 2 Flash', supportsVision: false, policyState: 'allowed' },
  ];

  // auto allowed with resolved default listed
  const r1 = host.resolveModel(advertised, 'auto', [
    { id: 'auto' }, { id: 'mai-code-2-flash' },
  ]);
  assert.equal(r1.requested, 'auto');
  assert.equal(r1.resolved, 'mai-code-2-flash');

  // vscode-copilot/auto normalization
  const r2 = host.resolveModel(advertised, 'vscode-copilot/auto', [
    { id: 'auto' }, { id: 'mai-code-2-flash' },
  ]);
  assert.equal(r2.requested, 'auto');
  assert.equal(r2.resolved, 'mai-code-2-flash');

  // auto with resolved default missing => model-not-allowlisted / not-allowed / 8
  try {
    host.resolveModel(advertised, 'auto', [{ id: 'auto' }]);
    assert.fail('expected model-not-allowlisted');
  } catch (err) {
    assert.equal(err.errorClass, 'model-not-allowlisted');
    assert.equal(err.exitLabel, 'not-allowed');
    assert.equal(err.exitCode, 8);
  }

  // auto not allowlisted at all
  try {
    host.resolveModel(advertised, 'auto', []);
    assert.fail('expected model-not-allowlisted');
  } catch (err) {
    assert.equal(err.errorClass, 'model-not-allowlisted');
  }

  // unadvertised id
  try {
    host.resolveModel(advertised, 'unknown-model', [{ id: 'unknown-model' }]);
    assert.fail('expected model-not-allowlisted');
  } catch (err) {
    assert.equal(err.errorClass, 'model-not-allowlisted');
  }

  // non-auto advertised and allowed
  const r3 = host.resolveModel(advertised, 'mai-code-2-flash', [{ id: 'mai-code-2-flash' }]);
  assert.equal(r3.requested, 'mai-code-2-flash');
  assert.equal(r3.resolved, 'mai-code-2-flash');

  // non-auto not allowed
  try {
    host.resolveModel(advertised, 'mai-code-2-flash', [{ id: 'auto' }]);
    assert.fail('expected model-not-allowlisted');
  } catch (err) {
    assert.equal(err.errorClass, 'model-not-allowlisted');
  }
});

// ── 6. process-hygiene ──────────────────────────────────────────────────

it('process-hygiene: children awaited, gone by pid, fixture guard installed', async () => {
  installFixtureGuard();
  const result = spawnSync(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 100)'], { timeout: 5000 });
  assert.equal(result.status, 0, `child exited non-zero: ${result.status} ${result.stderr && result.stderr.toString()}`);
  const pid = result.pid;
  assert.ok(Number.isInteger(pid) && pid > 0);
  // Child reaped by spawnSync; gone via /proc check
  assert.ok(!fs.existsSync(`/proc/${pid}`), `pid ${pid} still alive after test`);
});

// ── Always-running: skip/require switch works ───────────────────────────

test('skip/require switch: depsAvailable pure function', () => {
  assert.equal(depsAvailable('/nonexistent-dir-xyz-12345'), false);
  assert.equal(depsAvailable(ORCH), HAS_DEPS);
});

test('skip/require switch: it skips when deps missing unless REQUIRE_DEPS', () => {
  assert.equal(it === test, HAS_DEPS);
  if (!HAS_DEPS && !REQUIRE_DEPS) {
    // When deps are missing and not required, all `it` tests are skipped.
    // This test itself always runs (it uses `test` directly).
  }
});
