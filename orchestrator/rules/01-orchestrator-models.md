# Orchestrator model routing — the one source of truth

**Last audited:** 2026-12-16 (prices/allowances from `https://opencode.ai/docs/console/go/#usage-limits`, as fetched 2026-11-16; model IDs checked against live `opencode models` on 2026-12-16. CommandCode was removed from the harness 2026-11-25; its rows are gone. 2026-12-16: `nvidia/qwen/qwen4-35b-a3b` added to the worker/critic/scout chains as `worker-qwen4-free` / `critic-qwen4-free` / `scout-qwen4-free`, and the Nvidia provider paragraph now describes the enforced `routed` policy.) **Refresh:** `/frood-model-router-refresh` when this date is >14 days old or `opencode models` shows a model this file does not name. Edit the source in the Frood repo's `{{ORCH_REPO}}/rules/` and run its installer — the installed copy is overwritten. `node bin/check-routing.mjs` (in that repo) verifies every ID below is live.

**Names.** "Claude Code" = the Anthropic harness on the Claude subscription. "Go" = OpenCode Go (`opencode-go/*`, metered against monthly caps). "Zen free" = `opencode/*-free` ($0). Never write bare "CC" — it has meant both.

CommandCode (CmdC) removed from the OpenCode harness 2026-11-25 (low allowance vs Go); no agent routes to it.

## Roles → agents (spawn the agent; never hand-type a model)

**Effort** is pinned per role in the Claude Code agent frontmatter: `scout` low, `worker` medium, `critic` high, `senior` medium (lowered 2026-12-11: one pass, blockers only). The orchestrator session itself runs Opus 5.5 at medium; do not pass `effort` on a spawn unless the owner asks.

Every role is a named agent with its model pinned in its definition, so a spawn cannot silently inherit the orchestrator's model. Installed by the orchestrator repo to `~/.claude/agents/` and `~/.config/opencode/agents/`.

The final column lists OpenCode agents with `vision: true` in their definitions.
Dispatch also checks the model against the router catalog or static list. See the Vision Dispatch Contract below.

| Role | Claude Code agent (model alias) | OpenCode agent (model) | OpenCode vision flag |
|---|---|---|---|
| Scout — grep/read/ls, file:line answers, no edits | `scout` (`haiku`) | `scout` (`opencode/mimo-v2.6-flash-free`, $0) → `scout-qwen4-free` (`nvidia/qwen/qwen4-35b-a3b`, $0) → `worker-nvidia` (`nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b`) → `critic-nvidia` (`nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b`) | scout-qwen4-free ✓, worker-nvidia ✓, critic-nvidia ✓ |
| Worker — routine code from a Mandate | `worker` (`sonnet`) | `worker-nvidia` (`nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b`) → `worker-qwen4-free` (`nvidia/qwen/qwen4-35b-a3b`, $0) → `worker` (`opencode-go/mimo-v2.6-flash`) → `worker-free` (`opencode/deepseek-v4.1-flash-free`) | worker-nvidia ✓, worker-qwen4-free ✓ |
| Worker strong — high-allowance strength for harder tickets | — | `worker-strong` (`opencode-go/muse-spark-1.3-contributor`) → `worker-nvidia` (`nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b`) → `worker-free` (`opencode/deepseek-v4.1-flash-free`) | worker-strong ✓, worker-nvidia ✓ |
| Critic — 1 review pass: verdict + findings, no edits | `critic` (`sonnet`) | `critic` (`opencode-go/deepseek-v4.1-flash`) → `critic-go` (`opencode-go/deepseek-v4.1-flash`) → `critic-free` (`opencode/deepseek-v4.1-flash-free`) → `critic-qwen4-free` (`nvidia/qwen/qwen4-35b-a3b`, $0) → `critic-nvidia` (`nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b`) | critic-qwen4-free ✓, critic-nvidia ✓ |
| Critic go — second Go critic, cross-family (verdicts count) | — | `critic-go` (see its agent file) | no |
| Senior — final sign-off only, when triggered; ONE pass per ticket | `senior` (`opus`, effort medium) for guarded paths / money / tenancy, once per ticket; otherwise the orchestrator itself | `senior` (`opencode-go/deepseek-v4-pro`) → `senior-nvidia` (`nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b`) → `senior-free` (`opencode/deepseek-v4.1-flash-free`) | senior ✓ |
| Orchestrator (OpenCode) | — | `orchestrator` (`opencode-go/muse-spark-1.3-contributor`) → `orchestrator-nvidia` (`nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b`) → `orchestrator-free` (`opencode/deepseek-v4.1-flash-free`) | orchestrator ✓, orchestrator-nvidia ✓ |
| Free tier (last resort) | — | `worker-nvidia` (`nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b`), `worker-qwen4-free` (`nvidia/qwen/qwen4-35b-a3b`, $0, probe-parity 2026-12-16), `worker-free` (`opencode/deepseek-v4.1-flash-free`), `critic-free` (`opencode/deepseek-v4.1-flash-free`, bake-off 2026-11-18 pass), `critic-qwen4-free` (`nvidia/qwen/qwen4-35b-a3b`, $0, probe-parity 2026-12-16; no critic bake-off yet, advisory only), `critic-nvidia` (`nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b`, bake-off 2026-11-18 pass, advisory only) | worker-nvidia ✓, worker-qwen4-free ✓, critic-qwen4-free ✓, critic-nvidia ✓ |

Claude Code `Agent`/`Task` takes `subagent_type: "<agent>"`. If a raw `model` is ever passed it must be an alias — `haiku`, `sonnet`, `opus`, `fable` — never a full ID like `claude-sonnet-4-5` (invalid there). OpenCode `subagent({ agent: "<agent>" })` uses the pinned model; pass `model:` only to override deliberately (and say why in the receipt).

## Kaggle box (dynamic routing while up; `--kaggle` wakes a cold box)

`worker-kaggle` and `critic-kaggle` (`kaggle/qwen4-35b-a3b`, Qwen on a Kaggle 2xT4 notebook over the tailnet) are in no static `CHAINS` role (owner decision 2026-12-14). Instead, routing is dynamic: `oc-worker` probes the box (`GET /health`, fallback `/v1/models` with the bearer key; 2.5 s per request) at launch, and when it answers, every `--role worker` launch gets `worker-kaggle` at the head of its chain and every `--role critic` launch gets `critic-kaggle` second, behind the sign-off-capable head — for all sessions, with no file edits. `router-health` prints the same effective chains (`kaggle box: up|down` in its notes, `report.kaggle.routed` in JSON). While the box is down nothing changes: a `kaggle/*` hop is skipped with no attempt counted and no pool-health mark. Excluded on purpose: `--session` launches (the session pins its agent), the `claude` pool profile, `--vision` runs, and the `worker-strong`/`scout`/`senior`/`orchestrator` roles (no Kaggle agent exists for them). Opt out per launch with `--no-kaggle`, machine-wide with `ORCH_NO_KAGGLE=1`.

To use a **cold** box, add `--kaggle` to the dispatch: `oc-worker` runs `~/projects/kaggle/bin/kq start` (unless a version is already queued/running), then waits for health up to `ORCH_KAGGLE_WAKE_TIMEOUT_MIN` (default 240; poll `ORCH_KAGGLE_WAKE_POLL_MS`, default 20 s) before routing — the `/frood-orchestrator --kaggle` option does exactly this on its worker/critic dispatches. A wake that times out or fails leaves today's chain untouched and is recorded on the receipt (`kaggle.wake`). Naming an agent directly (`--agent worker-kaggle`, optionally with `--kaggle`) still works for a one-off. Pick the model per run with `--kaggle-model qwen3.8-27b` (or `--model kaggle/qwen3.8-27b`; the router swaps the loaded model on that request, the first token then takes minutes) and the slot with `--kaggle-slot <slot>` (host `kaggle-<slot>`, default `qwen`).

Roughly 10-20 tokens/s, 64k context, FREE (cannot sign off: a `critic-kaggle` APPROVED still needs `bin/verdict-gate.mjs --free` plus a paid/human sign-off). The box stops itself after 20 idle minutes (`KQ_IDLE_MIN` at `kq start`) so unused GPU time is not burned; when a run ends and no more kaggle work is queued, run `~/projects/kaggle/bin/kq stop` instead of waiting. Check it any time with `~/projects/kaggle/bin/kq status`.

## Nvidia Qwen4 — static worker / critic / scout member

`worker-qwen4-free`, `critic-qwen4-free` and `scout-qwen4-free` pin `nvidia/qwen/qwen4-35b-a3b` (Qwen4 35B A3B served by Nvidia), a $0, vision-capable model wired into `CHAINS` on 2026-12-16 at the owner's request (*"I haven't seen any sessions with this model used yet. Seems like a waste of talent."*). Placement follows the owner's 2026-12-16 decision that the slot is a capability call, not a price or a name (evidence: probe-parity grep returned real `file:line` hits; vision; $0/FREE; Nvidia's per-minute-only rate-limit profile):

- `worker`: second, right behind `worker-nvidia` — the other model on the same connection, so it runs when Nemotron is marked down at launch or fails non-retryably, and it runs *before* the metered Go worker instead of being buried behind it.
- `scout`: second, behind the Zen free scout (unlimited free stays first), keeping vision available for screenshot questions.
- `critic`: fourth, behind the bake-off-measured critics (`critic`/`critic-go` Go DeepSeek, `critic-free` 10/13) and ahead of `critic-nvidia` (2/13). Today's evidence is probe-parity, vision and $0 — **not** a critic bake-off, so it does not outrank a measured critic; a future bake-off can move it either way.

All three are booked FREE for sign-off **by agent name**: `board.mjs` `criticFree` treats any `*-free` agent name as free, so a `critic-qwen4-free` APPROVED still needs `bin/verdict-gate.mjs --free` plus a paid/human sign-off before boarding. **That name rule is now cosmetic only** (owner decision 2026-12-16): sign-off eligibility keys on demonstrated capability, not price or name — see `orchestrator/bakeoffs.json`, which the board gate reads. A `*-qwen4-free` agent with no bake-off evidence cannot sign off alone regardless of its `$0`/free name; the owner's ruling is:

> "Free shouldn't be the deciding factor, capability should decide." — Rick, 2026-12-16

`board.mjs` books a receipt FREE for a `*-free` agent name, an `opencode/*-free` model, or `isPolicyFree(model)` (cost/policy tracking only), but `board ready` satisfies the paid-signature rule **iff** the critic model has a PASSING critic-bake-off entry in `orchestrator/bakeoffs.json`. `isPolicyFree("nvidia/*")` is false because Nvidia is `routed` (2026-12-09), so `worker-nvidia` / `critic-nvidia` / `senior-nvidia` are booked PAID despite costing $0 — but a PAID critic-nvidia APPROVED (2/13 on the 2026-12-11 bake-off) still cannot sign off alone, because it has no passing critic-bake-off evidence. A model with failing or absent evidence demands senior/human/owner sign-off, free or paid, whatever its name.

**Vision gap (follow-up).** The model is vision-capable and all three agent files set `vision: true`, but `nvidia/qwen/qwen4-35b-a3b` is not yet in the static `VISION_CAPABLE_MODELS` lists (`bin/oc-worker.mjs`, `bin/router-health.mjs`). The dispatch contract needs both, so today a `--vision` run skips these agents and router-health prints no vision marker for them; one line in each list closes it. Not fixed here (`router-health.mjs` was outside this ticket's scope).

## Claude subscription budget rules (owner, 2026-12-11)

The 2026-12-11 Max-plan limit audit (weighted tokens) found Opus main sessions ~68% of use (Mandates implemented in
Opus sessions; orchestrators at 200-340k context re-read every turn), Fable ~17% (`senior` spawned 32 times in 4
sessions with re-reviews and re-signs; general-purpose subagents on Fable) and EGM reviewers inheriting Opus. So:

1. **One senior pass per ticket**, only for guarded paths (`guarded_paths`/`egm_paths`) or a money/tenancy trigger.
   Never re-run it after critic or senior fix rounds: the critic verifies the fixes and the orchestrator merges the
   reviewed sha. `board.mjs signoff --by senior` records the pass (APPROVED or CHANGES_REQUESTED) and refuses a
   second one without `--override "<reason>"` (an owner decision); `board ready` carries the pass once a paid critic
   signs the fixed sha, as long as no new guarded path appeared.
2. **A Claude Code session started for a Mandate runs on Sonnet.** Every `start_session` for a ticket, a module or
   `/frood-next` passes `model: "sonnet"` — never inherit Opus. Only a fresh successor *orchestrator* (top-level,
   detached, `/frood-orchestrator`) keeps the default model. A `/frood-next` session that finds itself on Opus or
   Fable while it implements a Mandate switches itself to Sonnet (`set_session_model`) or says so in one line.
3. **Fable is denied by default** on Claude Code top-level and OpenCode/headless flows. It is used only for a
   deterministic guarded-senior exception (`subagent_type === "senior"` with a `PACE_GATE: guarded <reason>`
   prompt line) or an explicit user/owner request (`FABLE: user-requested <reason>` prompt line). The
   pace-agent-gate hook enforces this before the pace-gate.off switch; `cc-senior` now resolves to Opus by agent
   definition (`CC_MODELS_DEFAULT` in `bin/oc-worker.mjs`), and an explicit `--model fable` or `cc.models` override
   remains an explicit owner choice. No subagent on Fable or Opus except `senior`.
4. **EGM reviewers on Haiku.** Every EGM dispatch (`/egm:egm-review`, `-review-loop`, `-drift-report`, `-brainstorm`)
   passes `model: "haiku"` explicitly: the plugin's agents are `model: inherit`.
5. **Context guard.** An orchestrator checks `node bin/context-size.mjs` at each module boundary and before each
   dispatch; past ~200k (exit 3, `OVER`) it writes the handoff (plan `## Handoff` + `handoff.mjs write`) and asks
   the owner for a fresh successor (`/frood-orchestrator` "Fresh successor") instead of carrying on.

## Vision Dispatch Contract

Claude Opus 5.5 accepts image input directly in Claude Code. The OpenCode dispatch checks below apply
when selecting a worker for a task that needs image input. A launcher tier alias can point to a different
upstream model with different capabilities.

When `oc-worker --vision` is set, the worker chain is filtered to agents where **BOTH** conditions hold:
1. Agent's frontmatter has `vision: true` (or inherits default `false` if missing)
2. The router recognizes the pinned model through its static list (Nemotron 3.5 VL, Muse) or the provider catalog.

If no agent in the chain satisfies both, `oc-worker` falls back to the first healthy agent in the chain (non-vision) and emits a warning in the receipt: `VISION_FALLBACK: no vision-capable agent available, using <agent>`.

**No new agent types/variants are created.** The existing chain order is preserved; `--vision` only filters/reorders.

Nemotron 3.5 VL rate limiting: pool-health retry-after cooldown (not hard-block). Free inventory shows "vision-capable, rate-limited". `oc-worker` skips while down, retries after cooldown.

## Default loop (either harness orchestrates)

Orchestrator writes the ticket + Mandate → **worker** codes in the ticket worktree → **critic** reviews diff + tests → `CHANGES_REQUESTED` goes back to the same worker with the findings (max 3 rounds) → `APPROVED` → **senior** only if triggered (guarded path, risky diff, or >2 rounds) → board `ready` → train.

- **Claude Code available (cost play):** orchestrator Opus 5.5 in Claude Code; workers are **OpenCode** agents (`worker`/`worker-strong`), launched headless by `bin/oc-worker` — none of the code-writing touches the Claude subscription; critic = Claude Code `critic` (Sonnet); senior = Claude Code `senior` (Fable, effort medium) when the diff touches the repo adapter's `guarded_paths`/`egm_paths` or a money/tenancy trigger — rare, ONE pass per ticket — else the orchestrator.
- **No Claude Code (fallback):** orchestrator = first healthy of `orchestrator` → `orchestrator-nvidia` → `orchestrator-free`; workers the same; critic = OpenCode `critic` (Go DeepSeek v4.1 Flash); senior = OpenCode `senior` (Go DeepSeek v4 Pro, 1 pass).
- **Free-only run** (every paid pool out): ends `READY — HUMAN/SENIOR REVIEW REQUIRED`; never boarded until a bake-off-passing critic, a senior, or the owner signs off (price is not the qualifier — a free critic that passes the fixture counts). Critics' verdicts always pass `bin/verdict-gate.mjs` (free: `--free`).
- Prefer cross-family between worker and critic (MiMo/DeepSeek worker → Anthropic critic) so the critic pushes back.

## Pools, fallbacks, freezes

- **Provider policy (owner decisions, `~/.config/orchestrator/providers.json`; enforced by oc-worker exit 8, check-routing, board free-ness):** Google **free-only** — text Flash/Flash-Lite (`gemini-*-flash`, `-flash-lite`, `-flash-preview`, `-flash-lite-preview`; image/tts/live/audio/embedding always denied); Alibaba **ignored**; Nvidia **routed** — `providers.json` carries `nvidia: { decision: "routed" }` (owner decision 2026-12-09: Kimi K3.1 Pro approved for a one-off Impeccable design task; the default chains were unchanged by that decision). `routed` means any model the Nvidia connection serves is permitted unless providers.json denies it per model; the old 2026-11-12 probed allowlist (Nemotron 3 Ultra 550B, Nemotron 3.5 Super, DeepSeek v4.1 Flash, GPT-OSS 20B) is now history, kept only as probe notes — that probe saw GLM and MiniMax via Nvidia time out, and the 2026-12-11 critic bake-off got no review out of Kimi K3.1 Pro (unmeasured, not rejected). Nvidia models are $0, so they count as FREE for cost tracking; **sign-off power is not derived from cost** — a Nvidia critic signs off alone iff its model has passing bake-off evidence in `orchestrator/bakeoffs.json` (owner decision 2026-12-16). `critic-nvidia` (Nemotron Super) has no passing critic entry, so it cannot sign off alone even though it is booked PAID. New connections are flagged by router-health (`NEW PROVIDER:`) and need an owner decision (`router-health --decide`).

  - **A model missing from `opencode models` is skipped before a spawn** (`oc-worker` reads the list, cached 10 min; reason `absent`) and costs no attempt against the 3-attempt cap. A run that fails with `provider.no-route` / `Model unavailable` marks that one model down 24 h (`absent`). If the listing itself fails, nothing is filtered.
- **Self-correcting availability.** `oc-worker --fallback` walks the chain; a run that dies on quota / not-in-plan / model-unavailable before any output marks that model down in `~/.config/orchestrator/pool-health.json` (until the provider's retry-after; not-in-plan 7 days; missing model 24 h) and moves on — later runs skip known-down models without calling them. `bin/router-health.mjs --if-stale 24 --probe` (run by `/frood-orchestrator` at start) checks every pinned model still exists, probes the cheap roles, and prints the agent to use per role. **Chains (updated 2026-12-16: Qwen4 agents added to worker, critic and scout; every existing member and its relative order kept):**
  - `worker`: `worker-nvidia` (Nvidia Nemotron 3.5 Super) → `worker-qwen4-free` (Nvidia Qwen4 35B A3B, $0) → `worker` (Go MiMo) → `worker-free` (Zen DeepSeek)
  - `worker-strong`: `worker-strong` (Go Muse) → `worker-nvidia` (Nvidia Nemotron 3.5 Super) → `worker-free` (Zen DeepSeek)
  - `critic`: `critic` (Go DeepSeek v4.1 Flash) → `critic-go` (Go DeepSeek) → `critic-free` (Zen DeepSeek) → `critic-qwen4-free` (Nvidia Qwen4 35B A3B, $0; probe-parity only, no bake-off yet) → `critic-nvidia` (Nvidia Nemotron 3.5 Super, 2/13 on real bugs — last, advisory only)
  - `scout`: `scout` (Zen MiMo) → `scout-qwen4-free` (Nvidia Qwen4 35B A3B, $0, vision) → `worker-nvidia` (Nvidia Nemotron 3.5 Super) → `critic-nvidia` (Nvidia Nemotron 3.5 Super)
  - `senior`: `senior` (Go DeepSeek Pro) → `senior-nvidia` (Nvidia Nemotron 3.5 Super) → `senior-free` (Zen DeepSeek)
  - `orchestrator`: `orchestrator` (Go Muse) → `orchestrator-nvidia` (Nvidia Nemotron 3.5 Super) → `orchestrator-free` (Zen DeepSeek)

  Two worker chains, chosen by difficulty (not file count), from the single source `bin/chains.mjs`:
  - routine (`worker`): `worker-nvidia` → `worker-qwen4-free` → `worker` → `worker-free`
  - hard (`worker-strong`): `worker-strong` → `worker-nvidia` → `worker-free`

  ## Pool profiles (auto | claude | opencode)

  `bin/chains.mjs` defines `PROFILES` beside `CHAINS`. A stream's `pool_profile` (default `auto`) pins every
  desk-run role to one harness's pools; `oc-worker` reads `ORCH_POOL_PROFILE` (wins), else the `--stream`
  pointer's `pool_profile` field, else `auto`, and records `pool_profile` on receipts:

  - `auto` — today's `CHAINS`; pace may prepend a cc agent on `under` (unchanged; cross-harness hopping).
  - `claude` — each role on its cc agent only (worker→cc-worker, …, senior→cc-senior from `PACE_POLICY`);
    scout/orchestrator have no cc twin → empty chain → exit 6 no-healthy-pool. Pace no longer reorders;
    cc pace OVER still stops a launch with a clear message.
  - `opencode` — today's `CHAINS`; cc agents never prepended; Nvidia rate-limit marks and Go-pace reorder
    still apply (a retryable Nvidia failure never hops pools); a run never touches the Claude subscription.

  Agent IDs are unchanged, so `check-routing` stays green. `--agent`/`--fallback` launches bypass the
  profile; only `--role` is pinned. See `orchestrator/commands/frood-orchestrator.md` for `--claude`/
  `--opencode` at stream start.

  3. **Nvidia 429: wait and resume on the same session, never skip ahead.** worker-nvidia has no monthly
     quota — only per-minute rate limits (429). Pool-health marks it `rate-limit` (short), and `oc-worker`
     does NOT sleep on or skip a retryable rate-limit mark: the hop proceeds straight into the supervised run,
     which backs off on the next 429. It resumes dropped Nvidia runs on the same session an unlimited number of
     times with bounded exponential backoff (provider retry-after wins when available). When a retryable Nvidia
     failure has NO session at all (pre-output drop/provider-error/timeout), oc-worker reruns the ORIGINAL
     prompt on the SAME agent with the same unlimited backoff instead of exiting or hopping. No attempt counter
     may terminate recovery, no silent fallback/model switch for retryable failures, and each attempt keeps its
     own `--timeout-min` window (no total retry/time budget). `--resume 0` stops the resume loop, but a
     chain-level guard still refuses a fallback hop for any retryable Nvidia result. The per-ticket two-strike
     chain removal is gone: Nvidia stays in the chain no matter how many times it drops.
  4. **Headless Claude Code agents are never a fallback; preferred first only when pace is UNDER.**
     The pace role table (`PACE_POLICY`, `bin/pace-read.mjs`): `worker` → `cc-worker`, `worker-strong` →
     `cc-worker-strong`, `critic` → `cc-critic`, `senior` → `cc-senior`. cc-senior runs Opus (Fable denied
     by default), so there is no Fable-over suppression. `scout` and `orchestrator` are never paced.
     `cc-senior` via `--role senior` handles non-guarded reviews; a guarded-path senior review uses the
     in-session Claude Code `senior` agent (Opus by default, Fable only via explicit `model: fable` plus
     `PACE_GATE: guarded`). When the `pace:` line reads UNDER, `oc-worker --role <role>` puts that cc agent
     first by itself. Any other pace state keeps today's chain.
     A `--session` never pace-prepends. `--role <role> --session <id>` with an id that does not start with
     `ses_` resumes on the role's cc agent, in any pace state. A `ses_` id keeps today's chain.
     While the pace is OVER, the hooks/pace-agent-gate.js PreToolUse gate refuses Agent(worker|worker-strong|critic|senior)
     and unpinned Claude built-ins (general-purpose/Explore/Plan/claude with no model, or opus/sonnet/fable); a
     `PACE_GATE: guarded <reason>` prompt line releases critic/senior only (never worker/worker-strong), and
     ~/.config/orchestrator/pace-gate.off disables the pace gate — but never the hard Fable default: model `fable`
     is denied unless `subagent_type === "senior"` with `PACE_GATE: guarded <reason>`, or any role with
     `FABLE: user-requested <reason>`. The gate fails open and is not registered until the owner
     adds it to ~/.claude/settings.json.
     A revision round after a cc receipt is `--agent <cc agent> --session <id>`.
     The desk's critic launch (`--role critic`) gets `cc-critic` by itself on UNDER. Its critic retry uses
     the unpaced chain, on purpose.
     Otherwise use the in-session Claude Code `worker` agent only when every OpenCode pool, including Nvidia
     after its retry, is out. The receipt states that reason, and the orchestrator tells the owner.

   **Go pace** (shadow until the owner switches it on at G6): quota routing inside the merit-approved chains,
   worker and worker-strong only (G-D6). Go `under` moves Go agents (`opencode-go/*`, not `-free`) to the front of
   the chain's tail; Go `over` moves them to the end; `cc-*` agents (the cc-pace head) never move; `--session`
   never reorders; critic, senior, scout and orchestrator are never reordered. Mode `shadow` keeps every chain
   byte-identical and records what `on` would do as `would_chain`; live mode is `shadow` until the owner sets
   `go.pace.mode: "on"` (G6). `ORCH_NO_GO_PACE=1` or `go.pace.enabled: false` turns it off and prints nothing.

  5. **Revision rounds stay on the same agent and session (`--session`).** Switch to the next stronger
     pool only after 2 rounds on one model. This replaces "round 2+ goes paid".

  **Nvidia rate-limit handling (2026-11-21):** Nvidia models (`nvidia/*`) have no monthly quota — they enforce per-minute rate limits (HTTP 429). When a 429 is hit, `pool-health.mjs` classifies it as `rate-limit` (not `quota`) with a short retry window (1–30 min from `retryAfterMs`, default 5 min). The model is marked down briefly, `oc-worker` treats it as resumable (`resumableReason` includes `rate-limit`), and the same agent session can be nudged after the cooldown. Router-health probes Nvidia models before skipping them. This prevents false "quota exhausted" marks that would permanently skip a healthy free model.

- **Orchestrator (OpenCode):** `opencode-go/muse-spark-1.3-contributor` — $0.10/$0.20/$0.002 per 1M, $60/mo cap → ~45,300 req/5hr. Fallback `opencode-go/muse-spark-1.2-contributor` if region-limited. Its bucket is separate from the workers'; don't run bulk workers on Muse unless the ticket needs `worker-strong`.
- **Scout (free):** `opencode/mimo-v2.6-flash-free`; alternates `opencode/nemotron-3.5-lightning-free`, `opencode/deepseek-v4.1-flash-free`. Avoid `opencode/iceman-free` for proprietary code (trains on data). `opencode-go/longcat-2.5` (paid; the free variant is gone as of 2026-11-24) is region-limited. The former Zen GLM Flash and Beam free variants are retired and no longer listed. Go's limited-time contributor/free inventory changes; verify current IDs with `opencode models` before routing.
- **Worker pool prices:** `opencode-go/mimo-v2.6-flash` ($0.14/$0.28, $60 → ~30,100 req/5hr). Alternates on Go: `opencode-go/deepseek-v4.1-flash` ($100 → ~43,330 req/5hr off-peak; peak 01–04 and 06–10 UTC Mon–Fri costs 2×) or `opencode-go/glm-5.3-flash` ($60 → ~6,320). Not Muse.
- **Qwen-only tasks:** `opencode-go/qwen3.8-flash` ($30 → ~5,400 req/5hr).
- **Critic:** `opencode-go/deepseek-v4.1-flash` (~43,330 req/5hr off-peak, 2× at peak); alternate `opencode-go/gpt-6-luna` (~4,230). No Claude models through Go (owner, 2026-11-26): Claude Code covers them on its own subscription, and Go Haiku drained the Go allowance fastest.
- **Placement is capability-based, never price-based.** A model is never kept out of (or kept in) a chain position for being free or cheap — chain order follows demonstrated merit: probe health, the bake-off fixture for the role, and intel scores, with cost as the tiebreaker. The 2026-11-12 bake-off is one ticket (a signal, not a benchmark): any model, free or paid, that catches the fixture *and* verdicts it correctly earns critic-chain placement, and any chain member that fails a re-run loses its place. The mechanical gates (verdict-gate, board gates, paid/human sign-off on triggers) are the backstop for *every* model — that is what makes a weaker model safe to use, not its price tag. Until the free pool is re-baked, the current critic order stands as the only measurement we have, not as a principle.
- **Hard / escalation:** the former frozen Kimi code model is retired and no longer listed (verified 2026-12-14); do not route to it. Try first: `opencode-go/longcat-2.5` (replaced 2.0 on Go 2026-11-24; the old 2.0 figures — $60 → ~11,400 req/5hr per 2026-11-11 audit — do not carry over: unproven, probe first) or `opencode-go/minimax-m3` (~3,200). Use a hard escalation only after two worker stalls, max 1 worker at a time, with receipt justification; if neither is healthy, stop and escalate rather than inventing a replacement.
- **Trial bulk (rate-limited, not dependable):** DeepSeek v4.1 Flash on Nvidia — EOL 2026-11-16 (do not route; Go-hosted DeepSeek unaffected).
- **Critic bake-off 2026-11-12** (same diff with a known call-site regression, new BLAST RADIUS contract): CmdC Luna and Haiku → CHANGES_REQUESTED (caught); MiniMax free and DeepSeek free found it but APPROVED (hence the mechanical gate); GLM free and Nemotron free missed it; MiMo free timed out (15 min). One ticket — a signal, not a benchmark.
- **Critic bake-off 2026-11-18** (fresh fixture: `userLabel` string→`{label,id}` migration, email+audit migrated, SMS caller left breaking and untested; same BLAST RADIUS contract, mechanical scoring: verdict correct + defect named): CmdC Haiku + Luna → CHANGES_REQUESTED (controls, caught); **DeepSeek free, GLM free, MiMo free, Nemotron free → all CHANGES_REQUESTED with the defect named** (reverses 11-12); GPT-OSS (Nvidia) incomplete — slow pool, mid-review at the 12m budget; GLM-via-Nvidia incomplete — transport timeouts, no verdict. Two tickets — still a signal, not a benchmark. **Promoted 2026-11-18:** `critic-free` → `opencode/deepseek-v4.1-flash-free` (33s, fastest free; GLM free 38s as alternate), `critic-nvidia` → `nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b` (41s, only passing nvidia pool). Alternates that also passed (MiMo free 124s, GLM free) remain in free inventory.
- **Critic bake-off 2026-12-11** (ticket `pst-d1-switch`, 13 production-bug instances on 3 fixtures, ground truth from the Fable senior): DeepSeek free found 10/13, verdict 3/3, 0 false positives (~9 min); Sonnet tied it 10/13, 3/3; Nemotron Super (critic-nvidia) found 2/13, its r2 CHANGES_REQUESTED only over an atlas line; Nemotron Ultra 0/13, APPROVED all three; Mistral Large 4 and Kimi K3.1 Pro via Nvidia produced no review (transport timeouts) — unmeasured, not rejected. `critic-free` now runs ahead of `critic-nvidia`; Nemotron stays last and advisory only. This ticket supersedes the 11-18 fixture pass as evidence for the critic order.
- **Dropped (do not route to):** `claude-sonnet-4-5` (stale ID).

## Bang-for-buck (requests per 5 hours on Go; 5hr = 20% of the monthly cap)

| Role | Go | Note |
|---|---|---|
| Orchestrator | `opencode-go/muse-spark-1.3-contributor` → 45,300 | |
| Worker | `opencode-go/mimo-v2.6-flash` → 30,100 | |
| Worker, Go DeepSeek | `opencode-go/deepseek-v4.1-flash` → 43,330 (off-peak) | |
| Worker, Go GLM | `opencode-go/glm-5.3-flash` → 6,320 | |
| Critic | `opencode-go/deepseek-v4.1-flash` → 43,330 (off-peak) | |
| Qwen-only | `opencode-go/qwen3.8-flash` → 5,400 | |
| Scout | Zen free → unlimited | |

Top-up credits roll over. Past a window without top-up, paid models pause and free ones keep working.

## Privacy

Muse on Go requires enabling endpoints that train on request data (`Console → Go → Privacy`). Check it before sending proprietary code. Keep secrets and keys out of every Mandate and review context; pass file paths, not file contents, where possible.

## Claude Code subscription

Claude Code stays on the Anthropic subscription; `opencode-go/*` is OpenCode-only. (Routing Claude Code through Go via `ANTHROPIC_BASE_URL` would bill Opus to Go too — don't.) The OpenCode global default model is set once in `~/.config/opencode/opencode.json`; no per-repo `model` overrides.
