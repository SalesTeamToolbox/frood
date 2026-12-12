#!/usr/bin/env node
/**
 * vscode-ahp-transport.mjs — AHP transport over `ws` framing, plus the shared
 * redaction module and the §2 error classes used by vscode-ahp-host.mjs.
 *
 * Implements the official `AhpTransport` interface from
 * `@microsoft/agent-host-protocol` over `ws` framing:
 *  - Unix socket (`endpoint.type: "socket"`): a raw `net.createConnection(path)`
 *    upgraded with a handwritten HTTP/1.1 request whose `/?tkn=<token>` query
 *    carries the registry connection token, then `ws` `Receiver`/`Sender`
 *    framing.
 *  - TCP (`endpoint.type: "tcp"`): the `ws` WebSocket client to
 *    `ws://host:port/?tkn=<token>`.
 *
 * Connect timeout is 10 s (RPC/preflight per §2 "Timing"). The token is never
 * placed in a URL that reaches a log, an error, argv, or a child process env:
 * error messages name the socket path or `host:port` only, never the full
 * `/?tkn=` URL.
 *
 * Every error thrown by this module has a redacted `message` and a redacted
 * `stack` (redaction is applied to the message before `new Error()` captures
 * the stack), and carries no `cause` chain that still holds a token — causes
 * are stored as redacted strings only.
 */

import { createConnection } from 'node:net';
import crypto from 'node:crypto';
import { Receiver, Sender, WebSocket } from 'ws';
import {
  AhpClient,
  RpcError,
  RpcTimeoutError,
  TransportError,
} from '@microsoft/agent-host-protocol/client';

// ── §2 error classes → (receipt label, exit code) ───────────────────────

export const ERROR_CLASS = {
  HOST_ABSENT: 'host-absent',
  HOST_AMBIGUOUS: 'host-ambiguous',
  AUTH_REQUIRED: 'auth-required',
  PROTOCOL_MISMATCH: 'protocol-mismatch',
  SESSION_UNKNOWN: 'session-unknown',
  SESSION_MISMATCH: 'session-mismatch',
  MODEL_NOT_ALLOWLISTED: 'model-not-allowlisted',
  CONFIG_INSECURE: 'config-insecure',
  CONFIG_INVALID: 'config-invalid',
  // Session/admission-time policy failures (no session/turn is created).
  POLICY_UNAVAILABLE: 'policy-unavailable',
  // Turn-time: the host auto-approved a call our policy would have denied.
  POLICY_BYPASSED: 'policy-bypassed',
};

// [errorClass] -> [receipt exit label, exit code]. Anything not listed below
// maps to `error` / 5.
export const ERROR_TO_EXIT = {
  'host-absent': ['no_pool', 6],
  'host-ambiguous': ['no_pool', 6],
  'auth-required': ['no_pool', 6],
  'protocol-mismatch': ['no_pool', 6],
  'session-unknown': ['attach-refused', 7],
  'session-mismatch': ['attach-refused', 7],
  'model-not-allowlisted': ['not-allowed', 8],
  'config-insecure': ['not-allowed', 8],
  'config-invalid': ['not-allowed', 8],
  'policy-unavailable': ['not-allowed', 8],
  'policy-bypassed': ['error', 5],
};

const DEFAULT_CLASS = 'error';
const DEFAULT_EXIT = ['error', 5];

/**
 * AHP error carrying `{errorClass, exitLabel, exitCode}`. The message is
 * redacted before the stack is captured, so neither the message nor the
 * stack can carry a secret. A `cause` is stored as a redacted string only
 * — never as a raw error object — so there is no cause chain that holds a
 * token.
 */
export class AhpError extends Error {
  constructor(message, errorClass = DEFAULT_CLASS, cause) {
    super(redact(String(message)));
    this.name = 'AhpError';
    this.errorClass = errorClass;
    const [label, code] = ERROR_TO_EXIT[errorClass] || DEFAULT_EXIT;
    this.exitLabel = label;
    this.exitCode = code;
    if (cause != null) {
      this.cause = redact(String(cause instanceof Error ? cause.message : cause));
    }
  }
}

// ── Token redaction: tokens/tkn= must never appear in emitted bytes ─────

// Secrets are registered per-run (the registry connection token and any
// token-bearing URLs found in an entry or state). `redact` replaces every
// registered secret and every `tkn=<value>` query value with `[REDACTED]`.
const SECRETS = new Set();
const MIN_SECRET_LEN = 8;
const TKN_QUERY = /[?&]tkn=[^&#\s]*/gi;

/** Register a single secret string (length >= 8 to avoid false matches). */
export function registerSecret(s) {
  if (s && typeof s === 'string' && s.length >= MIN_SECRET_LEN) SECRETS.add(s);
}

/** Walk an entry or root state for `connectionToken` and token-bearing URLs. */
export function registerSecretsFrom(obj) {
  if (typeof obj === 'string') {
    for (const m of obj.matchAll(TKN_QUERY)) {
      const v = /tkn=([^&#\s]*)$/.exec(m[0]);
      if (v) registerSecret(v[1]);
    }
    return;
  }
  if (Array.isArray(obj)) { for (const v of obj) registerSecretsFrom(v); return; }
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'connectionToken' && typeof v === 'string') registerSecret(v);
      registerSecretsFrom(v);
    }
  }
}

/** Replace every registered secret and every `tkn=<value>` query value. */
export function redact(str) {
  if (typeof str !== 'string') return str;
  let out = str;
  // Longest secrets first so a shorter secret that is a prefix of a longer
  // one cannot partially mask it.
  for (const s of [...SECRETS].sort((a, b) => b.length - a.length)) {
    out = out.split(s).join('[REDACTED]');
  }
  return out.replace(TKN_QUERY, '[REDACTED]');
}

/** Throw if a registered secret or a `tkn=` query value appears in `str`. */
export function assertNoSecret(str, label) {
  if (typeof str !== 'string') return;
  for (const s of SECRETS) {
    if (str.includes(s)) throw new Error(`AHP secret leak in ${label}: registered secret present`);
  }
  if (/tkn=/i.test(str)) throw new Error(`AHP secret leak in ${label}: tkn= present`);
}

// ── Map an arbitrary error to an AhpError (§2 class + exit) ─────────────

/**
 * Map any error leaving the transport/negotiation path to an `AhpError`.
 * RpcError -32007 (auth) → auth-required; -32005 (unsupported protocol) →
 * protocol-mismatch; TransportError → host-absent; everything else → error/5.
 * The message is redacted so no secret can escape.
 */
export function mapError(err) {
  if (err instanceof AhpError) return err;
  if (err instanceof RpcError) {
    switch (err.code) {
      case -32007: return new AhpError(`auth refused: ${redact(err.message)}`, ERROR_CLASS.AUTH_REQUIRED);
      case -32005: return new AhpError(`protocol mismatch: ${redact(err.message)}`, ERROR_CLASS.PROTOCOL_MISMATCH);
      default: return new AhpError(redact(err.message), DEFAULT_CLASS);
    }
  }
  if (err instanceof TransportError) {
    return new AhpError(`transport: ${redact(err.message)}`, ERROR_CLASS.HOST_ABSENT);
  }
  if (err instanceof RpcTimeoutError) {
    return new AhpError(`request timed out (${err.method}): ${redact(err.message)}`, ERROR_CLASS.HOST_ABSENT);
  }
  return new AhpError(redact(String(err && err.message ? err.message : err)), DEFAULT_CLASS);
}

// ── Shared inbox/waiter core for both transports ────────────────────────

class FrameSink {
  constructor() {
    this.closed = false;
    this.error = null;
    this.inbox = [];
    this.waiters = [];
  }
  deliver(frame) {
    const w = this.waiters.shift();
    if (w) w.resolve(frame); else this.inbox.push(frame);
  }
  drainWithError(err) {
    const wrapped = err instanceof AhpError ? err : new AhpError(redact(String(err.message)), DEFAULT_CLASS, err);
    const waiters = this.waiters.splice(0, this.waiters.length);
    for (const w of waiters) w.reject(wrapped);
  }
  drainWithNull() {
    const waiters = this.waiters.splice(0, this.waiters.length);
    for (const w of waiters) w.resolve(null);
  }
  async recv() {
    const wrapped = wrapSinkError(this);
    if (wrapped) throw wrapped;
    if (this.inbox.length > 0) return this.inbox.shift();
    if (this.closed) return null;
    return new Promise((resolve, reject) => { this.waiters.push({ resolve, reject }); });
  }
}

// ── WebSocket-over-Unix-socket transport ────────────────────────────────

/**
 * `AhpTransport` over a Unix socket. Performs the WebSocket handshake by
 * hand (the `ws` client speaks TCP only), putting the connection token in
 * the `/?tkn=` query of the upgrade request — the VS Code external endpoint
 * contract. The token never appears in an error message: only the socket
 * path is named.
 */
export class AhpWsTransport {
  /**
   * @param {string} socketPath — Unix socket path (endpoint.endpoint.path).
   * @param {string|null} token — registry connection token.
   */
  constructor(socketPath, token) {
    this.socketPath = socketPath;
    this.token = token || null;
    this.socket = null;
    this.receiver = null;
    this._sink = new FrameSink();
  }

  get closed() { return this._sink.closed; }
  get error() { return this._sink.error; }

  /**
   * Connect and perform the WebSocket upgrade. Rejects with an `AhpError`
   * (`host-absent` on timeout/connection failure, `auth-required` on HTTP
   * 401/403) after `timeoutMs` (default 10 s).
   */
  async connect(timeoutMs = 10000) {
    const socket = createConnection(this.socketPath);
    socket.setNoDelay(true);
    let done = false;
    let connected = false;
    let _resolve;
    let _reject;
    const promise = new Promise((resolve, reject) => { _resolve = resolve; _reject = reject; });

    const timer = setTimeout(() => {
      if (!connected) {
        done = true;
        socket.destroy(new Error('connect timeout'));
        _reject(new AhpError(
          `agent host unreachable at ${this.socketPath}: connect timeout`,
          ERROR_CLASS.HOST_ABSENT,
        ));
      }
    }, timeoutMs);
    timer.unref();

    const clear = () => clearTimeout(timer);

    const fail = (err) => {
      if (done) return;
      done = true;
      clear();
      this._sink.error = err;
      try { socket.destroy(); } catch {}
      _reject(new AhpError(
        `agent host unreachable at ${this.socketPath}: ${err.message}`,
        ERROR_CLASS.HOST_ABSENT,
        err,
      ));
    };

    socket.once('error', fail);
    socket.once('close', () => { if (!done && !connected) fail(new Error('connection closed before WebSocket upgrade')); });

    socket.on('connect', () => {
      const key = crypto.randomBytes(16).toString('base64');
      // Authenticate via the registry connection token in the WebSocket
      // handshake query, exactly as VS Code's external endpoint contract
      // requires. The token is never printed, logged, or surfaced in errors.
      const query = this.token ? `/?tkn=${encodeURIComponent(this.token)}` : '/';
      const req = [
        `GET ${query} HTTP/1.1`,
        'Host: localhost',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        '',
        '',
      ].join('\r\n');
      socket.write(req);
    });

    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      if (done) return;
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf(Buffer.from('\r\n\r\n'));
      if (idx === -1) {
        if (buf.length > 256 * 1024) fail(new Error('oversized WebSocket handshake response'));
        return;
      }
      const head = buf.slice(0, idx).toString('latin1');
      const status = head.split('\r\n')[0];
      if (!/\b101\b/.test(status)) {
        const m = /^HTTP\/1\.1 (\d{3})/.exec(status);
        const code = m ? Number(m[1]) : 0;
        if (code === 401 || code === 403) {
          fail(new AhpError(
            `authentication required at ${this.socketPath}`,
            ERROR_CLASS.AUTH_REQUIRED,
          ));
        } else {
          fail(new Error(`WebSocket upgrade failed: ${status}`));
        }
        return;
      }
      connected = true;
      clear();
      this.socket = socket;
      this.receiver = new Receiver({ isServer: false });
      this.receiver.on('message', (data) => {
        try {
          const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
          this._sink.deliver({ kind: 'text', text });
        } catch (err) {
          this._sink.drainWithError(new AhpError(redact(String(err)), DEFAULT_CLASS));
        }
      });
      this.receiver.on('error', (err) => { this._sink.error = err; this._sink.drainWithError(err); });
      socket.removeAllListeners('data');
      socket.on('data', (c) => this.receiver.write(c));
      socket.on('error', (err) => { this._sink.error = err; this._sink.drainWithError(err); });
      socket.on('close', () => { this._sink.closed = true; this._sink.drainWithNull(); });
      const rest = buf.slice(idx + 4);
      if (rest.length) this.receiver.write(rest);
      done = true;
      _resolve();
    });

    return promise;
  }

  /** Send one JSON-RPC message (object or pre-serialised string) as a masked text frame. */
  send(message) {
    const sink = this._sink;
    if (sink.closed) throw new AhpError('transport closed', DEFAULT_CLASS);
    const wrapped = wrapSinkError(sink);
    if (wrapped) throw wrapped;
    const text = typeof message === 'string' ? message : JSON.stringify(message);
    const data = Buffer.from(text, 'utf8');
    const frames = Sender.frame(data, { opcode: 1, fin: true, mask: true });
    for (const f of frames) {
      if (this.socket && this.socket.writable) this.socket.write(f);
    }
    return Promise.resolve();
  }

  /** Receive the next inbound frame; `null` on clean close. */
  recv() {
    const wrapped = wrapSinkError(this._sink);
    if (wrapped) throw wrapped;
    return this._sink.recv();
  }

  /** Close the transport and release resources. Idempotent, never throws. */
  close() {
    const sink = this._sink;
    sink.closed = true;
    sink.drainWithNull();
    try { if (this.socket) this.socket.destroy(); } catch {}
    return Promise.resolve();
  }
}

// Wrap any raw error surfaced by the transport so nothing leaving this module
// carries an unredacted message/stack or a token-bearing cause chain.
function wrapSinkError(sink) {
  const err = sink.error;
  if (!err) return undefined;
  if (err instanceof AhpError) return err;
  return new AhpError(redact(String(err.message)), DEFAULT_CLASS, err);
}

// ── WebSocket-over-TCP transport ────────────────────────────────────────

/**
 * `AhpTransport` over TCP using the `ws` WebSocket client. The connection
 * URL carries `?tkn=<token>` internally, but `urlForErrors` (host:port,
 * no query) is what any error message names, so the token never reaches an
 * error, log, argv, or env.
 */
export class AhpTcpTransport {
  /**
   * @param {string} url — full `ws://host:port/?tkn=<token>` URL used to connect.
   * @param {string} urlForErrors — `host:port` used in error messages (no token).
   * @param {string|null} token — registry connection token.
   */
  constructor(url, urlForErrors, token) {
    this.url = url;
    this.urlForErrors = urlForErrors;
    this.token = token || null;
    this.ws = null;
    this._sink = new FrameSink();
  }

  get closed() { return this._sink.closed; }
  get error() { return this._sink.error; }

  connect(timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new AhpError(`agent host unreachable at ${this.urlForErrors}: connect timeout`, ERROR_CLASS.HOST_ABSENT));
      }, timeoutMs);
      timer.unref();
      const ws = new WebSocket(this.url);
      this.ws = ws;
      ws.once('open', () => { clearTimeout(timer); resolve(); });
      ws.once('error', (err) => {
        clearTimeout(timer);
        this._sink.error = err;
        reject(new AhpError(`agent host unreachable at ${this.urlForErrors}: ${err.message}`, ERROR_CLASS.HOST_ABSENT, err));
      });
      ws.on('message', (data) => {
        try {
          this._sink.deliver({ kind: 'text', text: typeof data === 'string' ? data : Buffer.from(data).toString('utf8') });
        } catch (err) {
          this._sink.drainWithError(new AhpError(redact(String(err)), DEFAULT_CLASS));
        }
      });
      ws.on('error', (err) => { this._sink.error = err; this._sink.drainWithError(err); });
      ws.once('close', () => { this._sink.closed = true; this._sink.drainWithNull(); });
    });
  }

  send(message) {
    const sink = this._sink;
    if (sink.closed) throw new AhpError('transport closed', DEFAULT_CLASS);
    const wrapped = wrapSinkError(sink);
    if (wrapped) throw wrapped;
    const text = typeof message === 'string' ? message : JSON.stringify(message);
    this.ws.send(text);
    return Promise.resolve();
  }

  recv() { return this._sink.recv(); }

  close() {
    const sink = this._sink;
    sink.closed = true;
    sink.drainWithNull();
    try { if (this.ws) this.ws.close(); } catch {}
    return Promise.resolve();
  }
}

// ── AHP client negotiation (initialize + root snapshot) ─────────────────

const PROTOCOL_VERSIONS = ['1.1.0'];

function makeClientId() {
  return `frood-vscode-ahp-${crypto.randomBytes(6).toString('hex')}`;
}

/**
 * Connect to a registry entry, run the AHP 1.1.0 initialize handshake with
 * `initialSubscriptions: ['ahp-root://']`, and return the client, transport,
 * root state, server sequence and client id.
 *
 * @param {object} entry — registry entry `{endpoint: {type:'socket'|'tcp', …}, connectionToken, …}`.
 * @param {object} [opts] — `{clientId?, timeoutMs?}` (timeoutMs defaults to 10 s).
 * @returns {Promise<{client, transport, rootState, serverSeq, clientId}>}
 */
export async function connectHost(entry, { clientId, timeoutMs = 10000 } = {}) {
  registerSecret(entry.connectionToken);
  registerSecretsFrom(entry);

  let transport;
  if (entry.endpoint.type === 'tcp') {
    const url = `ws://${entry.endpoint.host}:${entry.endpoint.port}/?tkn=${encodeURIComponent(entry.connectionToken)}`;
    transport = new AhpTcpTransport(url, `${entry.endpoint.host}:${entry.endpoint.port}`, entry.connectionToken);
  } else {
    transport = new AhpWsTransport(entry.endpoint.path, entry.connectionToken);
  }

  await transport.connect(timeoutMs);
  const client = new AhpClient(transport, { requestTimeoutMs: timeoutMs });
  client.connect();
  const cid = clientId || makeClientId();
  let result;
  try {
    result = await client.initialize({
      clientId: cid,
      protocolVersions: PROTOCOL_VERSIONS,
      initialSubscriptions: ['ahp-root://'],
    });
  } catch (err) {
    try { await client.shutdown(); } catch {}
    try { await transport.close(); } catch {}
    throw mapError(err);
  }

  const negotiated = String(result.protocolVersion);
  if (negotiated !== '1.1.0') {
    try { await client.shutdown(); } catch {}
    try { await transport.close(); } catch {}
    throw new AhpError(`protocol mismatch: host negotiated ${negotiated}, expected 1.1.0`, ERROR_CLASS.PROTOCOL_MISMATCH);
  }

  const snapshot = Array.isArray(result.snapshots)
    ? result.snapshots.find((s) => s.resource === 'ahp-root://')
    : undefined;
  const rootState = snapshot && snapshot.state ? snapshot.state : (result.state ?? {});
  registerSecretsFrom(rootState);

  return {
    client,
    transport,
    rootState,
    serverSeq: result.serverSeq,
    clientId: cid,
  };
}
