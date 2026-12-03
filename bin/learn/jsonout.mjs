// ---------------------------------------------------------------------------
// Streaming JSON writer.
//
// Produces output byte-identical to `JSON.stringify(value, null, 2) + "\n"`,
// but writes it to stdout incrementally (chunk by chunk) instead of building
// the whole pretty-printed document as a single string first. A slow pipe
// never buffers the whole document: each flush awaits `drain` when stdout
// signals backpressure.
//
// Numbers only are ever written to stdout/stderr by callers; this module writes
// only the JSON document itself.
// ---------------------------------------------------------------------------

const stdout = process.stdout;

// A closed stdout (e.g. `frood-learn --dump-timeline | head -1`) raises EPIPE.
// Treat it as a clean end: the pre-change console.log(JSON.stringify(...))
// exited 0 with no output, so a normal debug pipe must not turn into exit 1.
process.stdout.on("error", (e) => {
  if (e && e.code === "EPIPE") process.exit(0);
  throw e;
});

// Flush threshold: keep the in-memory buffer small (64 KiB) regardless of
// document size. Each flush is one stdout.write; when it reports backpressure
// (returns false) we await the `drain` event before adding more.
const FLUSH_AT = 64 * 1024;
let buf = "";
let bufLen = 0;

async function flush() {
  if (bufLen === 0) return;
  const out = buf;
  buf = "";
  bufLen = 0;
  if (stdout.write(out)) return;
  await new Promise((resolve, reject) => {
    stdout.once("drain", resolve);
    stdout.once("error", reject);
  });
}

async function emit(text) {
  buf += text;
  bufLen += Buffer.byteLength(text, "utf8");
  if (bufLen >= FLUSH_AT) await flush();
}

function jsonString(s) {
  // Per-string escaping is identical to JSON.stringify's string quoting
  // (including non-ASCII, which is emitted as UTF-8, not escaped).
  return JSON.stringify(s);
}

function indent(depth) {
  let s = "";
  for (let i = 0; i < depth * 2; i += 1) s += " ";
  return s;
}

async function serialize(value, depth, emit) {
  if (value === null) { await emit("null"); return; }
  if (value === undefined) return; // dropped in objects; arrays write "null" explicitly
  // JSON.stringify calls toJSON() first when present (Date, custom objects).
  if (value != null && typeof value === "object" && typeof value.toJSON === "function") {
    await serialize(value.toJSON(), depth, emit);
    return;
  }
  if (Array.isArray(value)) { await serializeArray(value, depth, emit); return; }
  if (typeof value === "object") { await serializeObject(value, depth, emit); return; }
  if (typeof value === "string") { await emit(jsonString(value)); return; }
  if (typeof value === "number" || typeof value === "boolean") {
    // JSON.stringify(NaN/Infinity) -> "null"; String() would give "NaN"/"Infinity".
    if (typeof value === "number" && !Number.isFinite(value)) { await emit("null"); return; }
    await emit(String(value));
    return;
  }
  // symbol / bigint / function: JSON.stringify omits (object key) or throws;
  // none appear in sweep output. Drop silently to never crash.
  return;
}

async function serializeObject(obj, depth, emit) {
  // Filter keys first: drop undefined / function / symbol members, exactly as
  // JSON.stringify drops them. Drive both the loop and the comma from the
  // filtered list so a dropped member in the last position never leaves a
  // dangling comma.
  const keys = Object.keys(obj).filter((k) => {
    const v = obj[k];
    return v !== undefined && typeof v !== "function" && typeof v !== "symbol";
  });
  // JSON.stringify({}) -> "{}", no newline.
  if (keys.length === 0) { await emit("{}"); return; }
  await emit("{\n");
  const sp = indent(depth + 1);
  const last = keys.length - 1;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const val = obj[key];
    await emit(sp);
    await emit(jsonString(key));
    await emit(": ");
    await serialize(val, depth + 1, emit);
    if (i < last) await emit(",");
    await emit("\n");
  }
  await emit(indent(depth));
  await emit("}");
}

async function serializeArray(arr, depth, emit) {
  if (arr.length === 0) { await emit("[]"); return; } // JSON.stringify([]) -> "[]"
  await emit("[\n");
  const sp = indent(depth + 1);
  const last = arr.length - 1;
  for (let i = 0; i < arr.length; i += 1) {
    await emit(sp);
    const v = arr[i];
    // JSON.stringify drops undefined / function / symbol array elements and
    // emits "null" in their place.
    if (v === undefined || typeof v === "function" || typeof v === "symbol") { await emit("null"); }
    else await serialize(v, depth + 1, emit);
    if (i < last) await emit(",");
    await emit("\n");
  }
  await emit(indent(depth));
  await emit("]");
}

// Write `value` to stdout as `JSON.stringify(value, null, 2) + "\n"`,
// incrementally. Resolves when the document (including the trailing newline)
// has been handed to stdout and drained.
export async function writeJson(value) {
  await serialize(value, 0, emit);
  await flush();
  await emit("\n");
  await flush();
}
