#!/usr/bin/env node
/**
 * vscode-ahp-host.mjs — registry validation, host selection, owner config
 * loading, zero-turn negotiation and model resolution for the VS Code AHP
 * runner foundation (ticket `ahp-m1-host`).
 *
 * Reads the VS Code agent-host registry (`~/.config/Code/agent-host/...`
 * by default, but every path is injectable — tests use a temp dir), validates
 * entries, picks exactly one live host deterministically, and negotiates AHP
 * 1.1.0 without creating a session or sending a turn.
 *
 * Errors use the shared `AhpError`/`ERROR_CLASS` from vscode-ahp-transport.mjs
 * and the §2 exit mapping (no_pool/6, attach-refused/7, not-allowed/8, error/5).
 */

import { readFile, readdir, stat, access, constants } from 'node:fs/promises';
import { join } from 'node:path';
import {
  connectHost,
  AhpError,
  ERROR_CLASS,
  mapError,
  redact,
  registerSecret,
  registerSecretsFrom,
} from './vscode-ahp-transport.mjs';

const DEFAULT_REGISTRY_DIR = join(
  process.env.HOME || require('node:os').homedir(),
  '.config', 'Code', 'agent-host', 'local-endpoint', 'entries',
);

// ── Registry reading & validation ──────────────────────────────────────

/** Read every `.json` file in an entries dir. Missing dir → `[]`. */
export async function readRegistry(dir) {
  let files = [];
  try { files = await readdir(dir); } catch { return []; }
  const entries = [];
  for (const name of files) {
    if (!name.endsWith('.json')) continue;
    try {
      const raw = JSON.parse(await readFile(join(dir, name), 'utf8'));
      entries.push({ file: name, ...raw });
    } catch {
      entries.push({ file: name, malformed: true });
    }
  }
  return entries;
}

/** Structural validity of an entry (schema 2, typed endpoint, token). */
export function entryShapeValid(entry) {
  if (entry.malformed) return false;
  if (entry.schemaVersion !== 2) return false;
  if (entry.type !== 'editor' && entry.type !== 'standalone') return false;
  if (!entry.instanceId || typeof entry.instanceId !== 'string') return false;
  if (!Number.isInteger(entry.pid) || entry.pid <= 0) return false;
  if (!endpointUsable(entry)) return false;
  if (!entry.connectionToken || typeof entry.connectionToken !== 'string') return false;
  return true;
}

function endpointUsable(entry) {
  const ep = entry.endpoint;
  if (!ep) return false;
  if (ep.type === 'socket') return typeof ep.path === 'string' && ep.path.length > 0 && ep.path.startsWith('/');
  if (ep.type === 'tcp') {
    return typeof ep.host === 'string' && ep.host.length > 0
      && Number.isInteger(ep.port) && ep.port > 0 && ep.port <= 65535;
  }
  return false;
}

/** Is the entry's host process still alive? /proc first, signal-0 fallback. */
async function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    await access(join('/proc', String(pid)), constants.F_OK);
    return true;
  } catch {
    try { process.kill(pid, 0); return true; } catch { return false; }
  }
}

/** Live = structurally valid and the host process is alive. */
export async function entryIsLive(entry) {
  if (!entryShapeValid(entry)) return false;
  return await pidAlive(entry.pid);
}

// ── Owner runtime config ───────────────────────────────────────────────

const CONFIG_SCHEMA_VERSION = 1;

/**
 * Load the owner runtime config (`~/.config/orchestrator/vscode-copilot.json`
 * by default, path injectable).
 *
 * - group/world-accessible (mode & 0o077 != 0) or not owned by the current uid
 *   → `config-insecure` → not-allowed/8 ("mode is owner-only").
 * - missing, unparseable or wrong schemaVersion → `config-invalid` → not-allowed/8.
 * Normalises `allowedModels[].id`; keeps extra keys (e.g. `scope`) untouched;
 * never writes the file.
 */
export async function loadOwnerConfig(path) {
  let fsStat;
  try { fsStat = await stat(path); } catch {
    throw new AhpError('owner config missing', ERROR_CLASS.CONFIG_INVALID);
  }
  if ((fsStat.mode & 0o077) !== 0) {
    throw new AhpError('owner config is not owner-only: mode is not owner-only', ERROR_CLASS.CONFIG_INSECURE);
  }
  if (fsStat.uid !== process.getuid()) {
    throw new AhpError('owner config is not owned by the current user', ERROR_CLASS.CONFIG_INSECURE);
  }
  let raw;
  try { raw = await readFile(path, 'utf8'); } catch {
    throw new AhpError('owner config unparseable', ERROR_CLASS.CONFIG_INVALID);
  }
  let config;
  try { config = JSON.parse(raw); } catch {
    throw new AhpError('owner config unparseable', ERROR_CLASS.CONFIG_INVALID);
  }
  if (config.schemaVersion !== CONFIG_SCHEMA_VERSION) {
    throw new AhpError(`owner config wrong schemaVersion: ${redact(String(config.schemaVersion))}`, ERROR_CLASS.CONFIG_INVALID);
  }
  if (Array.isArray(config.allowedModels)) {
    config.allowedModels = config.allowedModels.map((m) => ({
      ...(typeof m === 'object' && m !== null ? m : {}),
      id: m && typeof m.id !== 'undefined' ? String(m.id) : '',
    }));
  } else {
    config.allowedModels = [];
  }
  return config;
}

// ── Deterministic host selection ───────────────────────────────────────

/**
 * Select exactly one live host from the registry entries.
 *
 * 1. candidates = live entries whose `type === config.host.type`;
 * 2. 0 candidates → `host-absent` (no wait, no retry);
 * 3. a candidate whose `instanceId === config.host.instanceId` → select it,
 *    `selection: "recorded"`;
 * 4. else exactly 1 candidate → select it, `selection: "single-live"`,
 *    plus `instanceDrift: {recorded, live}`;
 * 5. else (≥2, none recorded) → `host-ambiguous`.
 *
 * Never picks by order, mtime or pid. Entries of the other type are never
 * selected. Returns `{entry, selection[, instanceDrift]}`.
 */
export async function selectHost(entries, config) {
  const hostType = config.host && config.host.type;
  const recordedId = config.host && config.host.instanceId;
  const live = [];
  for (const e of entries) {
    if (!entryShapeValid(e)) continue;
    if (e.type !== hostType) continue;
    if (await entryIsLive(e)) live.push(e);
  }
  if (live.length === 0) {
    throw new AhpError(
      `no live ${hostType || 'unknown'} agent host endpoint in registry`,
      ERROR_CLASS.HOST_ABSENT,
    );
  }
  const recorded = live.find((e) => e.instanceId === recordedId);
  if (recorded) return { entry: recorded, selection: 'recorded' };
  if (live.length === 1) {
    return {
      entry: live[0],
      selection: 'single-live',
      instanceDrift: { recorded: recordedId || null, live: live[0].instanceId },
    };
  }
  throw new AhpError(
    `multiple unassigned live ${hostType} endpoints (${live.length}); refusing arbitrary attachment`,
    ERROR_CLASS.HOST_AMBIGUOUS,
  );
}

// ── Zero-turn negotiation ──────────────────────────────────────────────

const PROTOCOL_VERSION = '1.1.0';

/**
 * Zero-turn discovery: select host, connect, initialize with
 * `protocolVersions: ['1.1.0']`, `initialSubscriptions: ['ahp-root://']`,
 * read the root state, close. Returns the §2 `agents --json` shape with
 * unknown optional fields `null` and no endpoint, socket path, token or URL
 * anywhere. Never creates a session or chat and never sends a turn.
 *
 * @param {object} opts — `{registryDir, configPath, provider?}`
 * @returns {Promise<{schemaVersion, protocolVersion, host, agents}>}
 */
export async function negotiate({ registryDir, configPath, provider = 'copilotcli' } = {}) {
  const entries = await readRegistry(registryDir);
  const config = await loadOwnerConfig(configPath);
  const { entry } = await selectHost(entries, config);

  let client;
  let transport;
  let rootState;
  try {
    ({ client, transport, rootState } = await connectHost(entry, { timeoutMs: 10000 }));
  } catch (err) {
    throw mapError(err);
  }

  try {
    const agents = Array.isArray(rootState.agents) ? rootState.agents : [];
    return {
      schemaVersion: 1,
      protocolVersion: PROTOCOL_VERSION,
      host: { type: entry.type, instanceId: entry.instanceId },
      agents: agents.map((a) => ({
        provider: a.provider,
        displayName: a.displayName,
        capabilities: a.capabilities ?? {},
        models: (Array.isArray(a.models) ? a.models : []).map((m) => ({
          id: m.id,
          name: m.name ?? null,
          policyState: m.policyState ?? null,
          supportsVision: m.supportsVision ?? null,
          maxContextWindow: m.maxContextWindow ?? null,
        })),
      })),
    }
  } finally {
    try { await client.shutdown(); } catch {}
    try { await transport.close(); } catch {}
  }
}

// ── Model resolution ───────────────────────────────────────────────────

const AUTO_SENTINEL = 'auto';

/**
 * Resolve a requested model id against the host-advertised models and the
 * owner allowlist.
 *
 * - `auto` and `vscode-copilot/auto` normalise to `auto`.
 * - `auto` requires an explicit `{id: "auto"}` entry in `allowedModels` AND
 *   the host-advertised default model (the first advertised concrete model,
 *   or the `auto` entry itself when none is advertised) must be its own
 *   allowed entry; otherwise `model-not-allowlisted`.
 * - A non-`auto` id must be advertised and allowed.
 *
 * Returns `{requested, resolved}` — `resolved` is the actual model id, never
 * only `auto` when a concrete default exists.
 */
export function resolveModel(advertisedModels, requested, allowedModels) {
  let req = requested;
  if (req === 'auto' || req === 'vscode-copilot/auto') req = AUTO_SENTINEL;

  const advertised = Array.isArray(advertisedModels) ? advertisedModels : [];
  const allowed = Array.isArray(allowedModels) ? allowedModels : [];
  const allowedIds = new Set(allowed.map((m) => (m && typeof m.id !== 'undefined' ? String(m.id) : '')));
  const advertisedIds = new Set(advertised.map((m) => (m && typeof m.id !== 'undefined' ? String(m.id) : '')));

  if (req === AUTO_SENTINEL) {
    if (!allowedIds.has(AUTO_SENTINEL)) {
      throw new AhpError('auto is not allowlisted', ERROR_CLASS.MODEL_NOT_ALLOWLISTED);
    }
    // Host-advertised default model: first concrete (non-auto) advertised model,
    // or the `auto` entry itself when nothing concrete is advertised.
    const defaultModel = advertised.find((m) => String(m.id) !== AUTO_SENTINEL) || advertised[0];
    if (!defaultModel) {
      throw new AhpError('no default model advertised', ERROR_CLASS.MODEL_NOT_ALLOWLISTED);
    }
    const resolved = String(defaultModel.id);
    if (!allowedIds.has(resolved)) {
      throw new AhpError(`default model ${redact(resolved)} is not allowlisted`, ERROR_CLASS.MODEL_NOT_ALLOWLISTED);
    }
    return { requested: AUTO_SENTINEL, resolved };
  }

  if (!advertisedIds.has(req)) {
    throw new AhpError(`model ${redact(String(req))} is not advertised`, ERROR_CLASS.MODEL_NOT_ALLOWLISTED);
  }
  if (!allowedIds.has(req)) {
    throw new AhpError(`model ${redact(String(req))} is not allowlisted`, ERROR_CLASS.MODEL_NOT_ALLOWLISTED);
  }
  return { requested: req, resolved: req };
}
