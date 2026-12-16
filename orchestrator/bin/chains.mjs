// One source of truth for every worker/critic/scout/senior/orchestrator chain.
// Both `bin/router-health.mjs` and `bin/oc-worker.mjs` import CHAINS from here so
// there is a single chain definition and no import cycle between them.
//
// Oc-worker `--role <name>` expands to `--agent <first>` --fallback <rest>` from CHAINS[role].
// See orchestrator/rules/01-orchestrator-models.md and bin/check-routing.mjs for how
// hand-typed dispatch chains are linted against this file.
export const CHAINS = {
  // Cross-provider diversity at positions 1-2 keeps one provider's quota from killing a chain. The routine
  // worker chain is the deliberate exception: Nvidia holds both hops, two models on the same connection with
  // separate per-minute budgets, so a Nemotron rate-limit mark does not take the Qwen4 hop down. Nvidia has
  // no monthly quota — only per-minute 429s, which oc-worker resumes rather than skips. worker-qwen4-free
  // (Nvidia Qwen4 35B A3B, $0) is the second hop and runs before the metered Go worker instead of being
  // buried behind it (owner decision 2026-12-16: slot by capability — probe-parity hits, vision, $0/FREE,
  // no monthly quota).
  // Never hand-type this chain; use `--role worker`.
  worker: ["worker-nvidia", "worker-qwen4-free", "worker", "worker-free"],
  // worker-strong: Nvidia + Zen free fallbacks (was all-paid, dead when Go caps)
  "worker-strong": ["worker-strong", "worker-nvidia", "worker-free"],
  // critic: Claude Code Sonnet first, then Go DeepSeek (cross-family), then Zen free DeepSeek, then Nvidia Nemotron last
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
  senior: ["senior", "senior-nvidia", "senior-free"],
  // orchestrator: Go first; Nvidia, then Zen free
  orchestrator: ["orchestrator", "orchestrator-nvidia", "orchestrator-free"],
};

// One chain source per pool profile beside CHAINS.
//   auto   - today's CHAINS; pace-read may prepend a cc agent on an `under` pace (unchanged behaviour).
//   claude - each role on its headless-Claude agent only (cc-worker, cc-worker-strong, cc-critic,
//            cc-senior from PACE_POLICY). scout and orchestrator have no cc twin: they are absent
//            on purpose, so their chain is empty and oc-worker exits 6 (no-healthy-pool) instead of
//            hopping to the OpenCode pools.
//   opencode - today's CHAINS; cc agents are never prepended under this profile.
export const PROFILES = Object.freeze({
  auto: { worker: CHAINS.worker.slice(), "worker-strong": CHAINS["worker-strong"].slice(), critic: CHAINS.critic.slice(), scout: CHAINS.scout.slice(), senior: CHAINS.senior.slice(), orchestrator: CHAINS.orchestrator.slice() },
  claude: { worker: ["cc-worker"], "worker-strong": ["cc-worker-strong"], critic: ["cc-critic"], senior: ["cc-senior"] },
  opencode: { worker: CHAINS.worker.slice(), "worker-strong": CHAINS["worker-strong"].slice(), critic: CHAINS.critic.slice(), scout: CHAINS.scout.slice(), senior: CHAINS.senior.slice(), orchestrator: CHAINS.orchestrator.slice() },
});
export const POOL_PROFILES = Object.freeze(["auto", "claude", "opencode"]);

export function chainFor(role) {
  const chain = CHAINS[role];
  if (!chain) throw new Error(`unknown role ${role}; known roles: ${Object.keys(CHAINS).join(", ")}`);
  return chain;
}

/** The chain for one role under one pool profile (`auto`, `claude`, `opencode`). A profile without
 *  the role (scout/orchestrator under `claude`) yields an empty chain: oc-worker turns it into a
 *  no-healthy-pool receipt (exit 6) instead of hopping to another harness. Throws on an unknown
 *  profile; unknown roles yield the empty chain. */
export function profileChain(profile, role) {
  if (!Object.hasOwn(PROFILES, profile)) throw new Error(`unknown pool profile ${profile}; known profiles: ${Object.keys(PROFILES).join(", ")}`);
  const chain = PROFILES[profile][role];
  return chain ? chain.slice() : [];
}

// Dynamic Kaggle routing (owner decision 2026-12-14): the Kaggle agents stay OUT of the static
// CHAINS above. When the box probes up, oc-worker and router-health insert them into the effective
// chain for that launch/report via withKaggleAgent, so every session routes to the box while it runs
// and today's chains are untouched while it is down. worker -> head of chain (free GPU first);
// critic -> second, behind the sign-off-capable head (critic-kaggle counts as free and cannot sign
// off, so it must not steal the head from a paid critic). Roles with no Kaggle agent (worker-strong,
// scout, senior, orchestrator) are never given one.
export const KAGGLE_AGENTS = Object.freeze({ worker: "worker-kaggle", critic: "critic-kaggle" });

export function withKaggleAgent(role, chain, up) {
  const base = Array.isArray(chain) ? chain.slice() : [];
  const agent = KAGGLE_AGENTS[role];
  if (!up || !agent) return base;
  const rest = base.filter((a) => a !== agent);
  if (role === "worker") return [agent, ...rest];
  return rest.length ? [rest[0], agent, ...rest.slice(1)] : [agent];
}

export default CHAINS;
