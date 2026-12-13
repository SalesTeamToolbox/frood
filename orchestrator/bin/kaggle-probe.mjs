// Availability of the Kaggle Qwen box (llama.cpp router on a Kaggle notebook, reached over the tailnet).
// The box is up only while a Kaggle session runs, so oc-worker and router-health ask this before a `kaggle/*` hop:
// a box that does not answer within a short timeout is DOWN, the hop is skipped and costs no attempt. Never throws,
// never waits longer than `timeoutMs` per request (default 2.5 s; ORCH_KAGGLE_PROBE_MS), so it cannot stall a chain.
//
//   base URL : ORCH_KAGGLE_URL, else `kaggle-<slot>` (slot: --kaggle-slot / KAGGLE_SLOT, default `qwen`) on the
//              port of the OpenCode provider `kaggle` (options.baseURL in opencode.json, default 8080)
//   probe    : GET <base>/health (llama-server, no key); a non-2xx there (a proxy, an old build) falls back to
//              GET <base>/v1/models with the bearer key from ~/.config/kaggle-qwen/api_key. A network error or a
//              timeout is down at once: no fallback request.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const KAGGLE_PROVIDER = "kaggle";
export const DEFAULT_SLOT = "qwen";
const DEFAULT_PORT = 8080;

const home = () => process.env.ORCH_HOME || os.homedir();
export const isKaggleModel = (m) => typeof m === "string" && m.startsWith(`${KAGGLE_PROVIDER}/`);
export const isKaggleAgent = (agent) => typeof agent === "string" && /-kaggle$/.test(agent);
/** `qwen3.8-27b` -> `kaggle/qwen3.8-27b`; an id that already names a provider is kept. */
export const kaggleModelId = (name) => (String(name).includes("/") ? String(name) : `${KAGGLE_PROVIDER}/${name}`);

function providerOptions() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(home(), ".config", "opencode", "opencode.json"), "utf8"));
    return cfg?.provider?.[KAGGLE_PROVIDER]?.options || {};
  } catch {
    return {};
  }
}

/** Host + port for a slot. `slot` falls back to KAGGLE_SLOT, then `qwen`. */
export function kaggleBase(slot) {
  if (process.env.ORCH_KAGGLE_URL) return process.env.ORCH_KAGGLE_URL.replace(/\/+$/, "").replace(/\/v1$/, "");
  const s = slot || process.env.KAGGLE_SLOT || DEFAULT_SLOT;
  let port = DEFAULT_PORT;
  try {
    const u = new URL(providerOptions().baseURL || "");
    if (u.port) port = Number(u.port);
  } catch {}
  return `http://kaggle-${s}:${port}`;
}

/** The OpenCode provider baseURL for a non-default slot (OPENCODE_CONFIG_CONTENT override), or null for the default. */
export function slotConfigOverride(slot) {
  if (!slot || slot === DEFAULT_SLOT) return null;
  return { provider: { [KAGGLE_PROVIDER]: { options: { baseURL: `${kaggleBase(slot)}/v1` } } } };
}

function apiKey() {
  try {
    return fs.readFileSync(path.join(home(), ".config", "kaggle-qwen", "api_key"), "utf8").trim();
  } catch {
    return "";
  }
}

async function get(fetchImpl, url, timeoutMs, headers) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetchImpl(url, { signal: ctl.signal, headers });
    try { await r.body?.cancel?.(); } catch {}
    return { status: r.status };
  } catch (e) {
    return { error: ctl.signal.aborted ? `no answer in ${timeoutMs} ms` : (e?.cause?.code || e?.code || e?.message || "unreachable") };
  } finally {
    clearTimeout(t);
  }
}

const cache = new Map(); // base -> { at, result }; a process asks at most once per CACHE_MS
const CACHE_MS = 20_000;
export const clearKaggleCache = () => cache.clear();

/** -> { up, why, base, ms }. Never throws. */
export async function probeKaggle({ slot, timeoutMs, fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  const base = kaggleBase(slot);
  const hit = cache.get(base);
  if (hit && now() - hit.at < CACHE_MS) return hit.result;
  const ms = timeoutMs ?? (Number(process.env.ORCH_KAGGLE_PROBE_MS) || 2500);
  const t0 = now();
  let result;
  try {
    const h = await get(fetchImpl, `${base}/health`, ms, undefined);
    if (h.status >= 200 && h.status < 300) result = { up: true, why: "health ok" };
    else if (h.error) result = { up: false, why: h.error };
    else {
      const key = apiKey();
      const m = await get(fetchImpl, `${base}/v1/models`, ms, key ? { authorization: `Bearer ${key}` } : undefined);
      result = m.status >= 200 && m.status < 300 ? { up: true, why: "models ok" } : { up: false, why: m.error || `HTTP ${m.status}` };
    }
  } catch (e) {
    result = { up: false, why: String(e?.message || e) };
  }
  result = { ...result, base, ms: now() - t0 };
  cache.set(base, { at: now(), result });
  return result;
}
