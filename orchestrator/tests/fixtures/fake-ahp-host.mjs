#!/usr/bin/env node
/**
 * fake-ahp-host.mjs — hermetic fake AHP 1.1.0 host over a Unix socket.
 *
 * In-process (used by this ticket's tests):
 *   import { startFakeHost } from './fixtures/fake-ahp-host.mjs';
 *   const { socketPath, entry, stop, stats } = await startFakeHost(opts);
 *
 * Child-process mode (for later restart tests):
 *   node fake-ahp-host.mjs --socket <path> --script <json>
 *   prints one `ready <socketPath>` line, serves until SIGTERM/SIGINT.
 *
 * Speaks AHP 1.1.0 JSON-RPC over `ws` framing on a `net`/`http` Unix socket:
 *   initialize   — rejects unsupported protocol versions (-32005) and a wrong
 *                  connection token (-32007); returns the ahp-root:// snapshot
 *                  with a synthetic Copilot agent (provider copilotcli, models
 *                  `auto` + one concrete default).
 *   resolveSessionConfig — returns the config schema keys (permissions,
 *                  autoApprove, mode, sandboxEnabled, isolation).
 *   createSession/createChat/session/activeClientSet/disposeChat/disposeSession
 *                  — recorded in stats, succeed by default.
 *   dispatchAction — client-driven actions (chat/turnStarted starts a scripted
 *                    turn; chat/toolCallConfirmed answers a pending
 *                    confirmation; chat/turnCancelled cancels it).
 *
 * Scriptable via `opts.script` (or --script): a list of per-turn action
 * descriptors emitted with delays, including informational
 * toolCallReady confirmed:"not-needed", confirmation toolCallReady with
 * confirmationTitle/options, waiting for chat/toolCallConfirmed, turnComplete,
 * turnCancelled, chat/error, usage.
 *
 * Rejects createSession whose activeClient lacks `tools` (array): the session
 * is marked broken and turns dispatched on it never complete (silent drop —
 * the M0 root cause).
 *
 * Every client request is recorded in `stats` (method, params minus secrets).
 * Every timer is unref'd; stop() closes all sockets and removes the socket file.
 */

import { createServer } from 'node:http';
import { existsSync, unlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join as pathJoin } from 'node:path';
import { tmpdir as osTmpdir } from 'node:os';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { redact, registerSecret } from '../../bin/vscode-ahp-transport.mjs';

const PROTOCOL_VERSION = '1.1.0';
const DEFAULT_TOKEN = 'tkn-fake-000000000000000000000001';
const DEFAULT_PROVIDER = 'copilotcli';
const DEFAULT_MODEL = 'mai-code-2-flash';
const SELF = fileURLToPath(import.meta.url);

// ────────────────────────── protocol helpers ──────────────────────────

function nextSeq() {
  // Monotonic server sequence, stamped on every action the host emits.
  if (!nextSeq.seq) nextSeq.seq = 0;
  return ++nextSeq.seq;
}

function parseTkn(url) {
  try {
    const m = /[?&]tkn=([^&#\s]*)/.exec(url || '');
    return m ? m[1] : null;
  } catch { return null; }
}

// Strip secrets from recorded params so the token never lands in stats.
function sanitizeParams(params) {
  if (typeof params !== 'object' || params === null) return params;
  return JSON.parse(redact(JSON.stringify(params)));
}

// ────────────────────────── fake host ────────────────────────────────

export class FakeAhpHost {
  /**
   * @param {object} opts
   *   { socketPath?, token, provider, defaultModel, script, supportedVersions? }
   */
  constructor(opts = {}) {
    this.token = opts.token || DEFAULT_TOKEN;
    registerSecret(this.token);
    this.provider = opts.provider || DEFAULT_PROVIDER;
    this.defaultModel = opts.defaultModel || DEFAULT_MODEL;
    this.script = Array.isArray(opts.script) ? opts.script : [];
    this.supportedVersions = opts.supportedVersions || [PROTOCOL_VERSION];
    this.socketPath = opts.socketPath;
    this._server = null;
    this._wss = null;
    this._clients = new Set();
    this._timers = [];
    this._sessions = new Map();  // sessionUri → {activeClient, toolsMissing}
    this._chats = new Map();     // chatUri → {sessionUri, turnState}
    this._serverSeq = 0;
    this.stats = {
      requests: [],
      counts: {},
      sessionsCreated: 0,
      chatsCreated: 0,
      turnsStarted: 0,
      confirmationsAnswered: 0,
      cancels: 0,
      errors: 0,
    };
    this._pendingConfirm = null; // {chatUri, turnId, resolve}
    this._activeTurn = null;     // {chatUri, turnId, scriptIndex}
    this._actionHistory = [];    // {channel, action, serverSeq} — for reconnect replay
    this.confirmCancel = opts.confirmCancel !== false; // when false, turnCancelled is not confirmed back
    this.missingCapability = opts.missingCapability;
    this.resolvedValues = opts.resolvedValues;
    this.failRequests = new Set(opts.failRequests);
    this.malformedDisposal = opts.malformedDisposal;
    this.beforeChatReply = opts.beforeChatReply;
    this.echoConfirmation = opts.echoConfirmation;
    this.onTurn = opts.onTurn; // In-process only. Script JSON cannot request filesystem operations.
    this.stopped = false;
  }

  // ── lifecycle ──────────────────────────────────────────────────────

  async start() {
    if (this.stopped) throw new Error('fake host already stopped');
    this.socketPath = this.socketPath || this._tempSocketPath();
    if (existsSync(this.socketPath)) {
      try { unlinkSync(this.socketPath); } catch {}
    }
    await this._open();
    // Single ready line for child-process mode.
    if (process.env.FAKE_AHP_CLI) {
      process.stdout.write(`ready ${this.socketPath}\n`);
    }
    return {
      socketPath: this.socketPath,
      entry: this.entry(),
      stop: () => this.stop(),
      stats: this.stats,
      restart: () => this.restart(),
    };
  }

  /** (Re)open the Unix-socket listener, preserving sessions/chats/history. */
  async _open() {
    const httpServer = createServer();
    const wss = new WebSocketServer({ server: httpServer });
    this._server = httpServer;
    this._wss = wss;
    wss.on('connection', (ws, request) => {
      this._clients.add(ws);
      const provided = parseTkn(request.url);
      ws._tokenProvided = provided;
      ws._closed = false;
      ws.on('message', (data) => this._onMessage(ws, data));
      ws.on('error', () => this._dropClient(ws));
      ws.on('close', () => this._dropClient(ws));
    });
    wss.on('error', () => { /* WebSocket server errors are non-fatal */ });
    await new Promise((resolve, reject) => {
      httpServer.listen(this.socketPath, (err) => { if (err) reject(err); else resolve(); });
    });
  }

  /** Close the listener and all client connections, then re-listen on the same
   *  socket path. Session/chat state and action history are preserved, so a
   *  reconnecting client can replay missed actions. */
  async restart() {
    for (const ws of this._clients) { try { ws.close(); } catch {} }
    try { this._wss.close(); } catch {}
    try { await new Promise((resolve) => this._server.close(resolve)); } catch {}
    await this._open();
  }

  _tempSocketPath() {
    const dir = osTmpdir();
    return pathJoin(dir, `fake-ahp-${crypto.randomBytes(6).toString('hex')}.sock`);
  }

  entry() {
    // Registry entry this host publishes. pid = this process (alive on /proc).
    return {
      file: 'fake-ahp-host.json',
      schemaVersion: 2,
      type: 'editor',
      instanceId: `fake-${process.pid}`,
      pid: process.pid,
      endpoint: { type: 'socket', path: this.socketPath },
      connectionToken: this.token,
    };
  }

  /** Record a client request in stats (method + params minus secrets). */
  _record(method, params) {
    const stats = this.stats;
    stats.requests.push({ method, params: sanitizeParams(params), timeMs: Date.now() });
    stats.counts[method] = (stats.counts[method] || 0) + 1;
    if (process.env.FAKE_AHP_STATS_FILE) {
      try { writeFileSync(process.env.FAKE_AHP_STATS_FILE, JSON.stringify(stats), 'utf8'); } catch {}
    }
    return stats.requests.length;
  }

  /** Send a JSON-RPC response to a client. */
  _reply(ws, id, result) {
    if (ws._closed) return;
    try { ws.send(JSON.stringify({ jsonrpc: '2.0', id, result })); } catch {}
  }

  /** Send a JSON-RPC error response to a client. */
  _replyError(ws, id, code, message, data) {
    if (ws._closed) return;
    try { ws.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message, data } })); } catch {}
  }

  /** Send an AHP action notification to all connected clients. */
  _emit(action) {
    // Special script action: drop every client connection mid-turn so the
    // runner exercises reconnect with lastSeenServerSeq replay.
    if (action.type === '__drop_socket') {
      for (const ws of this._clients) {
        ws._closed = true;
        // Hard-close the TCP connection. A graceful `ws.close()` waits for the
        // peer's close frame (which the runner's minimal transport never sends),
        // so the loss would not surface until the close handshake times out.
        try { if (typeof ws.terminate === 'function') ws.terminate(); else ws.close(); } catch {}
      }
      this._clients.clear();
      return;
    }
    const envelope = {
      jsonrpc: '2.0',
      method: 'action',
      params: { channel: action.channel || 'ahp-root://', serverSeq: nextSeq(), ...action },
    };
    const text = JSON.stringify(envelope);
    // Keep a bounded history so `reconnect` can replay missed actions. The
    // stored `action` is the notification payload itself (type/part/...), which
    // is what a reconnecting client re-processes.
    this._actionHistory.push({ channel: envelope.params.channel, action, serverSeq: envelope.params.serverSeq });
    if (this._actionHistory.length > 1000) this._actionHistory.shift();
    for (const ws of this._clients) {
      if (ws._closed) continue;
      try { ws.send(text); } catch {}
    }
  }

  /** Send an action only to clients subscribed to a channel — here we broadcast
   *  to all clients (the client-side subscription filter decides visibility). */
  _emitTo(channel, action) {
    this._emit({ ...action, channel });
  }

  _dropClient(ws) {
    ws._closed = true;
    this._clients.delete(ws);
  }

  // ── JSON-RPC dispatch ──────────────────────────────────────────────

  async _onMessage(ws, data) {
    let message;
    try { message = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8')); }
    catch { return; } // malformed frames are ignored (matches SDK behaviour)

    const id = message.id;
    const method = message.method;
    const params = message.params || {};

    this._record(method, params);

    // Requests have an id; notifications do not.
    if (id === undefined) {
      await this._handleNotification(ws, method, params);
      return;
    }
    try {
      const result = await this._handleRequest(ws, method, params);
      // Fail after applying the request to simulate an uncertain acknowledgement.
      if (this.failRequests.has(method)) throw new Error('synthetic failure');
      if (method === 'createChat' && this.beforeChatReply) await this.beforeChatReply();
      this._reply(ws, id, result);
    } catch (err) {
      const code = err && typeof err.code === 'number' ? err.code : -32603;
      this._replyError(ws, id, code, err && err.message ? String(err.message) : String(err), undefined);
    }
  }

  async _handleRequest(ws, method, params) {
    switch (method) {
      case 'initialize': return this._handleInitialize(ws, params);
      case 'resolveSessionConfig': return this._handleResolveSessionConfig(params);
      case 'createSession': return this._handleCreateSession(params);
      case 'createChat': return this._handleCreateChat(params);
      case 'session/activeClientSet': return this._handleActiveClientSet(params);
      case 'disposeChat': return this._handleDisposeChat(params);
      case 'disposeSession': return this._handleDisposeSession(params);
      case 'subscribe': return {}; // subscribe is acknowledged; the client drives the subscription
      case 'reconnect': return this._handleReconnect(params);
      default:
        throw Object.assign(new Error(`method not found: ${method}`), { code: -32601 });
    }
  }

  async _handleNotification(ws, method, params) {
    switch (method) {
      case 'dispatchAction': return this._handleDispatchAction(ws, params);
      default:
        // Unknown notifications are ignored (SDK responds MethodNotFound only
        // for server-initiated requests, not client notifications).
        return;
    }
  }

  // ── initialize ─────────────────────────────────────────────────────

  _handleInitialize(ws, params) {
    const clientId = params.clientId;
    const protocolVersions = Array.isArray(params.protocolVersions) ? params.protocolVersions : [];
    // Protocol negotiation: reject if we share no version with the client.
    const agreed = protocolVersions.find((v) => this.supportedVersions.includes(v));
    if (!agreed) {
      throw Object.assign(
        new Error(`unsupported protocol version; supported: ${this.supportedVersions.join(',')}`),
        { code: -32005, data: { supportedVersions: this.supportedVersions } },
      );
    }
    // Auth: the connection token was sent in the WebSocket handshake query.
    const provided = ws && ws._tokenProvided;
    if (provided !== this.token) {
      throw Object.assign(new Error('authentication required: invalid connection token'), { code: -32007 });
    }

    const rootState = {
      agents: [
        {
          provider: this.provider,
          displayName: 'Copilot',
          description: 'Synthetic Copilot agent on the fake AHP host',
          capabilities: {
            multipleChats: { fork: true, sideChat: true },
            multipleWorkingDirectories: { immutablePrimary: true },
          },
          models: [
            { id: 'auto', provider: this.provider, name: 'Copilot Fusion', supportsVision: false },
            { id: this.defaultModel, provider: this.provider, name: this.defaultModel, supportsVision: false, policyState: 'allowed' },
          ],
        },
      ],
      config: {
        schema: {
          type: 'object',
          properties: {
            permissions: { type: 'object', sessionMutable: true, chatMutable: true },
            autoApprove: { type: 'string', enum: ['default', 'assisted', 'autoApprove'] },
            mode: { type: 'string', enum: ['interactive', 'plan', 'autopilot'] },
            sandboxEnabled: { type: 'string', enum: ['default', 'on', 'off'] },
            isolation: { type: 'string', enum: ['folder', 'worktree'] },
          },
        },
        values: {},
      },
    };
    registerSecret(this.token);
    this._serverSeq = 0;
    return {
      protocolVersion: PROTOCOL_VERSION,
      serverSeq: this._serverSeq,
      serverInfo: { name: 'fake-ahp-host', version: '1.0.0' },
      snapshots: [
        { resource: 'ahp-root://', state: rootState },
      ],
    };
  }

  _handleResolveSessionConfig(params) {
    const config = {
      schema: {
        type: 'object',
        properties: {
          permissions: { type: 'object', sessionMutable: true, chatMutable: true },
          autoApprove: { type: 'string', enum: ['default', 'assisted', 'autoApprove'] },
          mode: { type: 'string', enum: ['interactive', 'plan', 'autopilot'] },
          sandboxEnabled: { type: 'string', enum: ['default', 'on', 'off'] },
          isolation: { type: 'string', enum: ['folder', 'worktree'] },
        },
      },
      // Echo requested values with optional host overrides, independently of the schema.
      values: { ...params.config, ...this.resolvedValues },
    };
    const props = config.schema.properties;
    if (this.missingCapability === 'worktree') props.isolation.enum = ['folder'];
    if (this.missingCapability === 'permissions') delete props.permissions;
    return config;
  }

  // ── session/chat lifecycle ─────────────────────────────────────────

  _handleCreateSession(params) {
    const sessionUri = params.channel;
    const activeClient = params.activeClient;
    const toolsMissing = !Array.isArray(activeClient && activeClient.tools);
    this._sessions.set(sessionUri, { activeClient, toolsMissing, config: params.config, directories: params.workingDirectories });
    this.stats.sessionsCreated++;
    return { session: sessionUri };
  }

  _handleCreateChat(params) {
    const chatUri = params.chat;
    this._chats.set(chatUri, { sessionUri: params.channel, turnState: null });
    this.stats.chatsCreated++;
    return { chat: chatUri };
  }

  _handleActiveClientSet(params) {
    const sessionUri = params.channel;
    const activeClient = params.activeClient;
    const sess = this._sessions.get(sessionUri);
    if (sess) sess.activeClient = activeClient;
    return {};
  }

  _handleDisposeChat(params) {
    this._chats.delete(params.channel);
    return this.malformedDisposal === 'disposeChat' ? {} : null;
  }

  _handleDisposeSession(params) {
    this._sessions.delete(params.channel);
    return this.malformedDisposal === 'disposeSession' ? {} : null;
  }

  // ── reconnect ──────────────────────────────────────────────────────
  // Re-establish a dropped connection. Replay missed actions (serverSeq >
  // lastSeenServerSeq) for the subscribed channels and report which
  // subscribed channels the server can no longer resume.
  _handleReconnect(params) {
    const lastSeen = Number(params.lastSeenServerSeq) || 0;
    const subscriptions = Array.isArray(params.subscriptions) ? params.subscriptions : [];
    const actions = this._actionHistory.filter(
      (h) => h.serverSeq > lastSeen && (subscriptions.length === 0 || subscriptions.includes(h.channel) || h.channel === 'ahp-root://'),
    );
    const missing = subscriptions.filter(
      (uri) => !this._sessions.has(uri) && !this._chats.has(uri),
    );
    return { type: 'replay', actions, missing, serverSeq: this._serverSeq };
  }

  // ── turn dispatch ──────────────────────────────────────────────────

  async _handleDispatchAction(ws, params) {
    const action = params.action;
    const channel = params.channel;
    const turnId = action && action.turnId;

    switch (action && action.type) {
      case 'chat/turnStarted': return this._onTurnStarted(channel, turnId, action);
      case 'chat/toolCallConfirmed': return this._onToolCallConfirmed(channel, turnId, action);
      case 'chat/turnCancelled': return this._onTurnCancelled(channel, turnId, action);
      default:
        // Other client actions are recorded but not acted on.
        return;
    }
  }

  _onTurnStarted(channel, turnId, action) {
    const stats = this.stats;
    stats.turnsStarted++;
    // Silent-drop trap: if the session lacks activeClient.tools, turns never
    // complete (M0 root cause: VS Code telemetry throws, turn dies silently).
    const chat = this._chats.get(channel);
    const session = chat ? this._sessions.get(chat.sessionUri) : null;
    if (session && session.toolsMissing) {
      this._activeTurn = null;
      return; // turn never completes — silent drop
    }
    if (this.onTurn) {
      try { stats.observation = this.onTurn(session?.directories); }
      catch (err) {
        stats.observationError = err.stack;
        this._emitTo(channel, { type: 'chat/error', message: 'fixture observation failed' });
        return;
      }
    }
    // Find the matching script for this turn.
    // Run the whole script for this turn (each test scripts one turn with
    // multiple steps: responsePart, deltas, confirmations, turnComplete).
    const script = Array.isArray(this.script) ? this.script : [];
    this._activeTurn = { chatUri: channel, turnId, scriptIndex: 0, script };
    this._runScriptSteps(channel, turnId, script, 0);
    return;
  }

  _onToolCallConfirmed(channel, turnId, action) {
    this.stats.confirmationsAnswered++;
    if (this.echoConfirmation) this._emitTo(channel, action);
    if (this._pendingConfirm && this._pendingConfirm.chatUri === channel && this._pendingConfirm.turnId === turnId) {
      this._pendingConfirm.resolve();
      this._pendingConfirm = null;
    }
  }

  _onTurnCancelled(channel, turnId) {
    this.stats.cancels++;
    this._pendingConfirm = null;
    this._activeTurn = null;
    if (this.confirmCancel) {
      this._emitTo(channel, { type: 'chat/turnCancelled', turnId, duration: 0, serverSeq: nextSeq() });
    }
  }

  // ── script execution ───────────────────────────────────────────────

  async _runScriptSteps(channel, turnId, script, index) {
    if (!this._activeTurn || this._activeTurn.chatUri !== channel || this._activeTurn.turnId !== turnId) return;
    while (index < script.length) {
      this._activeTurn.scriptIndex = index;
      const step = script[index];
      index++;
      if (step.delayMs > 0) {
        await this._delay(step.delayMs);
        if (!this._activeTurn || this._activeTurn.chatUri !== channel || this._activeTurn.turnId !== turnId) return;
      }
      this._emitTo(channel, step.action);
      if (step.waitForConfirm) {
        // Pause until the client answers with chat/toolCallConfirmed, then
        // continue with the next step (index already points past this one).
        this._pendingConfirm = { chatUri: channel, turnId, resolve: null };
        await new Promise((resolve) => { this._pendingConfirm.resolve = resolve; });
        if (!this._activeTurn || this._activeTurn.chatUri !== channel || this._activeTurn.turnId !== turnId) return;
        continue;
      }
    }
    // Script exhausted. The script itself is responsible for emitting a
    // terminal action (chat/turnComplete / chat/error / chat/turnCancelled).
    this._activeTurn = null;
  }

  _delay(ms) {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      t.unref();
      this._timers.push(t);
    });
  }

  // ── stop ───────────────────────────────────────────────────────────

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this._pendingConfirm = null;
    this._activeTurn = null;
    for (const t of this._timers) { try { clearTimeout(t); } catch {} }
    this._timers = [];
    for (const ws of this._clients) {
      ws._closed = true;
      try { ws.close(); } catch {}
    }
    this._clients.clear();
    try { if (this._wss) this._wss.close(); } catch {}
    try { if (this._server) this._server.close(); } catch {}
    try { if (this.socketPath && existsSync(this.socketPath)) unlinkSync(this.socketPath); } catch {}
  }
}

// ────────────────────────── startFakeHost factory ────────────────────

/**
 * Start a fake AHP host in-process.
 * @param {object} opts — { socketPath?, token?, provider?, defaultModel?, script?, supportedVersions? }
 * @returns {Promise<{socketPath, entry, stop, stats}>}
 */
export async function startFakeHost(opts = {}) {
  const host = new FakeAhpHost(opts);
  const result = await host.start();
  return result;
}

// ────────────────────────── child-process CLI ────────────────────────

const IS_MAIN = process.argv[1] === SELF;

if (IS_MAIN) {
  (async () => {
    const args = process.argv.slice(2);
    let socketPath = null;
    let scriptPath = null;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--socket') socketPath = args[++i];
      else if (args[i] === '--script') scriptPath = args[++i];
    }
    if (!socketPath) { process.stderr.write('usage: node fake-ahp-host.mjs --socket <path> [--script <json>]\n'); process.exit(2); }
    let script = null;
    if (scriptPath) {
      try {
        const raw = readFileSync(scriptPath, 'utf8');
        script = JSON.parse(raw);
      } catch (e) {
        if (process.env.FAKE_AHP_DEBUG) process.stderr.write(`FAKE-CLI read error: ${e.message}\n`);
        script = null;
      }
    }
    if (process.env.FAKE_AHP_DEBUG) {
      process.stderr.write(`FAKE-CLI scriptPath=${scriptPath} parsedLen=${Array.isArray(script)?script.length:'null'}\n`);
    }
    process.env.FAKE_AHP_CLI = '1';
    const host = new FakeAhpHost({ socketPath, script });
    await host.start();
    process.on('SIGTERM', () => host.stop());
    process.on('SIGINT', () => host.stop());
  })().catch((err) => { process.stderr.write(String(err && err.stack ? err.stack : err)) + '\n'; process.exit(1); });
}
