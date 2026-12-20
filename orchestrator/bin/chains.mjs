// One source of truth for every worker/critic/scout/senior/orchestrator chain.
// Both `bin/router-health.mjs` and `bin/oc-worker.mjs` import CHAINS from here so
// there is a single chain definition and no import cycle between them.
//
// Oc-worker `--role <name>` expands to `--agent <first>` --fallback <rest>` from CHAINS[role].
// See orchestrator/rules/01-orchestrator-models.md and bin/check-routing.mjs for how
// hand-typed dispatch chains are linted against this file.
export const CHAINS = {
  // Auto tries subscription agents in pace-read first. Prefer Go, then Zen free, then Nvidia:
  // slow Nvidia runs have stalled the desk queue. Scout and orchestrator retain their own policies.
  worker: ["worker", "worker-free", "worker-nvidia", "worker-qwen4-free"],
  "worker-strong": ["worker-strong", "worker-free", "worker-nvidia"],
  // Critic fallback after subscription heads: Go DeepSeek, then Zen free DeepSeek, then Nvidia.
  // (bake-off 2026-12-11: DeepSeek free found 10/13 production bugs vs Nemotron Super's 2/13, so critic-free
  //  runs ahead of critic-nvidia; Nemotron stays last and advisory only)
  // critic-qwen4-free (Nvidia Qwen4 35B A3B, $0) has probe-parity evidence but no critic bake-off yet, so it sits
  //  behind the bake-off-proven critic-free and ahead of critic-nvidia (measured 2/13). Owner decision
  //  2026-12-16: capability slot, refined by a bake-off later.
  //  Its `-free` suffix is what books its receipt FREE in board.mjs (`criticFree`): the model is $0 but Nvidia
  //  is `routed` in providers.json, so a name rule is the booking, not the provider policy.
  critic: ["critic", "critic-go", "critic-free", "critic-qwen4-free", "critic-nvidia"],
  // scout: Zen free first; Qwen4 (Nvidia, $0, vision) second; Nvidia Nemotron fallbacks last
  // (was Zen-only, dead when Zen caps)
  scout: ["scout", "scout-qwen4-free", "worker-nvidia", "critic-nvidia"],
  senior: ["senior", "senior-free", "senior-nvidia"],
  // orchestrator: Go first; Nvidia, then Zen free
  orchestrator: ["orchestrator", "orchestrator-nvidia", "orchestrator-free"],
};

// The OpenCode-only profile and the rollout switch preserve the previous order.
export const subscriptionFirst = () => process.env.ORCH_SUBSCRIPTION_FIRST !== "0";
export const PROFILES = Object.freeze({
  auto: CHAINS,
  claude: { worker: ["cc-worker"], "worker-strong": ["cc-worker-strong"], critic: ["cc-critic"], senior: ["cc-senior"] },
  codex: { worker: ["codex-worker"], "worker-strong": ["codex-worker-strong"], critic: ["codex-critic"] },
  opencode: {
    ...CHAINS,
    worker: ["worker-nvidia", "worker-qwen4-free", "worker", "worker-free"],
    "worker-strong": ["worker-strong", "worker-nvidia", "worker-free"],
    senior: ["senior", "senior-nvidia", "senior-free"],
  },
});
export const POOL_PROFILES = Object.freeze(Object.keys(PROFILES));

export function chainFor(role) {
  const chain = (subscriptionFirst() ? CHAINS : PROFILES.opencode)[role];
  if (!chain) throw new Error(`unknown role ${role}; known roles: ${Object.keys(CHAINS).join(", ")}`);
  return chain;
}

/** The chain for one role under one pool profile (`auto`, `claude`, `codex`, `opencode`). A profile without
 *  the role (scout/orchestrator under `claude`) yields an empty chain: oc-worker turns it into a
 *  no-healthy-pool receipt (exit 6) instead of hopping to another harness. Throws on an unknown
 *  profile; unknown roles yield the empty chain. */
export function profileChain(profile, role) {
  if (!Object.hasOwn(PROFILES, profile)) throw new Error(`unknown pool profile ${profile}; known profiles: ${Object.keys(PROFILES).join(", ")}`);
  const chain = profile === "auto" && !subscriptionFirst() ? PROFILES.opencode[role] : PROFILES[profile][role];
  return chain ? chain.slice() : [];
}

// Dynamic Kaggle routing (owner decision 2026-12-14): the Kaggle agents stay OUT of the static
// CHAINS above. When the box probes up, oc-worker and router-health insert them into the effective
// chain for that launch/report via withKaggleAgent, so every session routes to the box while it runs
// and leave the chains untouched while it is down. Subscription heads keep priority. Without them, worker goes first;
// critic -> second, behind the sign-off-capable head (critic-kaggle counts as free and cannot sign
// off, so it must not steal the head from a paid critic). Roles with no Kaggle agent (worker-strong,
// scout, senior, orchestrator) are never given one.
export const KAGGLE_AGENTS = Object.freeze({ worker: "worker-kaggle", critic: "critic-kaggle" });

export function withKaggleAgent(role, chain, up) {
  const base = Array.isArray(chain) ? chain.slice() : [];
  const agent = KAGGLE_AGENTS[role];
  if (!up || !agent) return base;
  const rest = base.filter((a) => a !== agent);
  if (!subscriptionFirst()) {
    rest.splice(role === "worker" ? 0 : 1, 0, agent);
    return rest;
  }
  const firstOpen = rest.findIndex(a => !/^(cc|codex)-/.test(a));
  const index = firstOpen < 0 ? rest.length : Math.max(firstOpen, role === "critic" ? 1 : 0);
  rest.splice(index, 0, agent);
  return rest;
}

export default CHAINS;
