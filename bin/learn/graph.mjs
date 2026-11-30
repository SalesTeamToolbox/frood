// ---------------------------------------------------------------------------
// Session graph builder (M1c-ii, plan § Schemas: Graph).
//
// buildGraph(rows, identity) -> { nodes, edges }
//   nodes: canonical sessions {id, harness, repo, title, first_at, last_at,
//          parent, resolved}
//   edges: {from, to, kind: parent|peer_mail|claim_handover|run_owner, at, ref}
//
// Edges:
//   parent         - desktop `parentSessionId` links (identity.parents), and
//                    stream `child` events: parent = the stream's holder at
//                    the child's time (latest claim on the same stream at/below
//                    `at`, else the stream's held_session from its .json), child
//                    -> parent, self-loops dropped.
//   peer_mail      - peer_send rows (source peer/oc/cc), from -> data.to.
//   claim_handover - consecutive claim stream events on one stream where the
//                    claiming session changes (claim A then claim B => A -> B).
//   run_owner      - from the stream's holder at a run_start's time -> the
//                    run's session (carried on the matching run_done row's
//                    data.session).
//
// A node's harness comes only from cc and oc rows (the session's own
// transcript/db); stream/desk/board/receipt rows never set it, and peer rows
// set it only when still unset. A canonical id seen as the session of a cc or
// oc row is resolved:true; only aliases that map to nothing stay false.
// Output sorted: nodes by id, edges by (at, kind, from, to) — deterministic.
// ---------------------------------------------------------------------------

export function buildGraph(rows, identity = {}) {
  const iden = identity || {};
  const canonical = typeof iden.canonical === "function" ? iden.canonical : (id) => id;
  const idNodes = iden.nodes instanceof Map ? iden.nodes : new Map();
  const parents = Array.isArray(iden.parents) ? iden.parents : [];
  // stream name -> held_session (from the stream's .json pointer).
  const heldByStream = iden.heldByStream instanceof Map ? iden.heldByStream : new Map();

  const nodes = new Map();
  const edges = [];

  const ensure = (id) => {
    if (id == null || String(id) === "") return null;
    const key = String(id);
    let node = nodes.get(key);
    if (!node) {
      const base = idNodes.get(key);
      node = {
        id: key,
        harness: null,
        repo: null,
        title: base && base.title != null ? base.title : null,
        first_at: null,
        last_at: null,
        parent: null,
        resolved: !!base && base.resolved,
      };
      nodes.set(key, node);
    }
    return node;
  };

  // The stream's holder at a given time: the latest claim on that stream at or
  // before `at`, else the stream's held_session from its .json pointer. Both
  // are needed by parent edges (stream `child` events) and run_owner edges.
  const claimsByStream = new Map(); // stream -> [{at, session}] sorted asc
  const runStarts = new Map(); // stream + "\\0" + run -> {at}
  for (const row of rows) {
    if (!row || typeof row !== "object" || row.source !== "stream") continue;
    const at = row.at == null ? null : String(row.at);
    if (!at) continue;
    if (row.kind === "claim") {
      const list = claimsByStream.get(row.stream) || [];
      list.push({ at, session: canonical(row.session), ref: row.ref || null });
      claimsByStream.set(row.stream, list);
    } else if (row.kind === "run_start" && row.data && row.data.run) {
      runStarts.set(`${row.stream}\0${row.data.run}`, { at });
    }
  }
  for (const list of claimsByStream.values()) {
    list.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  }
  const holderAt = (stream, at) => {
    let held = null;
    const list = claimsByStream.get(stream);
    if (list) {
      for (const c of list) {
        if (c.at <= at) held = c.session;
        else break;
      }
    }
    if (held == null) held = heldByStream.get(stream) || null;
    return held;
  };

  // Parent edges from desktop `parentSessionId` links (child -> parent).
  for (const { child, parent, ref } of parents) {
    const c = canonical(child);
    const p = canonical(parent);
    if (!c || !p || c === p) continue;
    ensure(c);
    ensure(p);
    nodes.get(c).parent = p;
    edges.push({ from: c, to: p, kind: "parent", at: null, ref: ref || null });
  }

  // Parent edges from stream `child` events: child -> the stream's holder at
  // the child's time; self-loops dropped.
  for (const row of rows) {
    if (!row || typeof row !== "object" || row.source !== "stream" || row.kind !== "child") continue;
    const child = row.data && row.data.child;
    const at = row.at == null ? null : String(row.at);
    if (!child || !at) continue;
    const parent = holderAt(row.stream, at);
    if (!parent || parent === child) continue;
    ensure(child);
    ensure(parent);
    nodes.get(child).parent = parent;
    edges.push({ from: child, to: parent, kind: "parent", at, ref: row.ref || null });
  }

  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const session = canonical(row.session);
    const node = ensure(session);
    if (!node) continue;

    // A node's harness comes only from cc and oc rows (the session's own
    // transcript/db). Stream/desk/board/receipt rows never set it; peer rows
    // set it only when still unset.
    if (row.source === "cc") node.harness = "claude-code";
    else if (row.source === "oc") node.harness = "opencode";
    else if (row.source === "peer" && !node.harness && row.harness) node.harness = row.harness;

    if (row.repo) node.repo = row.repo;
    const at = row.at == null ? null : String(row.at);
    if (at) {
      if (node.first_at == null || at < node.first_at) node.first_at = at;
      if (node.last_at == null || at > node.last_at) node.last_at = at;
    }
    if (row.kind === "title" && row.data && typeof row.data.title === "string" && row.data.title) {
      node.title = row.data.title;
    }
    // A canonical id seen as the session of a cc or oc row is resolved:true;
    // only aliases that map to nothing stay false.
    if (row.source === "cc" || row.source === "oc") node.resolved = true;

    // peer_mail: peer_send rows (source peer/oc/cc), from -> data.to.
    if (row.kind === "peer_send" && row.data && row.data.to) {
      const to = canonical(row.data.to);
      if (to && session && to !== session) {
        ensure(session);
        ensure(to);
        edges.push({ from: session, to, kind: "peer_mail", at, ref: row.ref || null });
      }
    }
  }

  // claim_handover: consecutive claim events on the same stream where the
  // claiming session changes (claim A then claim B => A -> B).
  for (const list of claimsByStream.values()) {
    let prev = null;
    for (const entry of list) {
      if (prev != null && prev.session && entry.session && prev.session !== entry.session) {
        edges.push({
          from: prev.session,
          to: entry.session,
          kind: "claim_handover",
          at: entry.at,
          ref: entry.ref,
        });
      }
      prev = entry;
    }
  }

  // run_owner: the stream's holder at a run_start's time -> the run's session
  // (carried on the matching run_done row's data.session).
  const runDonesByKey = new Map(); // stream + "\\0" + run -> {at, session}
  for (const row of rows) {
    if (!row || typeof row !== "object" || row.source !== "stream" || row.kind !== "run_done") continue;
    if (!row.data || !row.data.run) continue;
    runDonesByKey.set(`${row.stream}\0${row.data.run}`, { at: row.at || null, session: row.data.session });
  }
  for (const [key, start] of runStarts) {
    const done = runDonesByKey.get(key);
    if (!done) continue;
    const owner = holderAt(key.split("\0")[0], start.at);
    const to = done.session;
    if (!owner || !to || owner === to) continue;
    ensure(owner);
    ensure(to);
    edges.push({ from: owner, to, kind: "run_owner", at: start.at, ref: null });
  }

  const nodeList = [...nodes.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const atKey = (e) => (e.at == null ? "" : e.at);
  const edgeList = edges.sort((a, b) => {
    const aa = atKey(a);
    const bb = atKey(b);
    if (aa !== bb) return aa < bb ? -1 : 1;
    if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
    if (a.from !== b.from) return a.from < b.from ? -1 : 1;
    if (a.to !== b.to) return a.to < b.to ? -1 : 1;
    return 0;
  });

  return { nodes: nodeList, edges: edgeList };
}
