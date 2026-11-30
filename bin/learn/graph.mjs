// ---------------------------------------------------------------------------
// Session graph builder (M1c-ii, plan § Schemas: Graph).
//
// buildGraph(rows, identity) -> { nodes, edges }
//   nodes: canonical sessions {id, harness, repo, title, first_at, last_at,
//          parent, resolved}
//   edges: {from, to, kind: parent|peer_mail|claim_handover|run_owner, at, ref}
//
// Edges:
//   parent         - desktop `parentSessionId` links (child -> parent), carried
//                    on identity.parents (see timeline.mjs buildIdentity).
//   peer_mail      - peer_send rows (source peer/oc/cc), from -> data.to.
//   claim_handover - consecutive claim stream events on one stream where the
//                    claiming session changes (claim A then claim B => A -> B).
//   run_owner      - stream run_start rows, owner session -> run's OC session
//                    (data.ocSession when known).
//
// Unresolved aliases stay nodes with resolved:false. Output sorted: nodes by
// id, edges by (at, kind, from, to) — deterministic.
// ---------------------------------------------------------------------------

export function buildGraph(rows, identity = {}) {
  const iden = identity || {};
  const canonical = typeof iden.canonical === "function" ? iden.canonical : (id) => id;
  const idNodes = iden.nodes instanceof Map ? iden.nodes : new Map();
  const parents = Array.isArray(iden.parents) ? iden.parents : [];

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

  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const session = canonical(row.session);
    const node = ensure(session);
    if (!node) continue;

    if (row.harness) node.harness = row.harness;
    if (row.repo) node.repo = row.repo;
    const at = row.at == null ? null : String(row.at);
    if (at) {
      if (node.first_at == null || at < node.first_at) node.first_at = at;
      if (node.last_at == null || at > node.last_at) node.last_at = at;
    }
    if (row.kind === "title" && row.data && typeof row.data.title === "string" && row.data.title) {
      node.title = row.data.title;
    }

    // peer_mail: peer_send rows, from -> data.to. Both endpoints become nodes.
    if (row.source === "peer" && row.kind === "peer_send" && row.data && row.data.to) {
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
  const claimsByStream = new Map();
  for (const row of rows) {
    if (!row || row.source !== "stream" || row.kind !== "claim") continue;
    const at = row.at == null ? null : String(row.at);
    if (!at) continue;
    const list = claimsByStream.get(row.stream) || [];
    list.push({ at, session: canonical(row.session), ref: row.ref || null });
    claimsByStream.set(row.stream, list);
  }
  for (const list of claimsByStream.values()) {
    list.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    let prev = null;
    for (const entry of list) {
      if (prev != null && prev.session && entry.session && prev.session !== entry.session) {
        edges.push({ from: prev.session, to: entry.session, kind: "claim_handover", at: entry.at, ref: entry.ref });
      }
      prev = entry;
    }
  }

  // run_owner: stream run_start rows, owner session -> run's OC session
  // (data.ocSession when known). Both endpoints become nodes.
  for (const row of rows) {
    if (!row || row.source !== "stream" || row.kind !== "run_start") continue;
    const owner = canonical(row.session);
    let to = null;
    if (row.data && row.data.ocSession) to = canonical(row.data.ocSession);
    if (owner && to && to !== owner) {
      ensure(owner);
      ensure(to);
      edges.push({ from: owner, to, kind: "run_owner", at: row.at || null, ref: row.ref || null });
    }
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
