# Claude Code gateway, launcher and tray app

Frood can sit between a coding harness and the model providers. Claude Code talks to Frood's `/gw` gateway
(Anthropic Messages shape), and Frood serves each requested model from exactly one provider: OpenCode Go, OpenCode
Zen or NVIDIA. This page covers the gateway, the launcher that points Claude Code at it, vision delegation and the
tray app. The route-by-route map is in [`ATLAS.md`](ATLAS.md) ("Claude Code gateway").

## Strict routing

- The model you pick is the model you get. The gateway never substitutes another model and never refuses early
  "to save you from yourself". If an upstream refuses (a 429, a spent allowance), Claude Code sees the refusal and
  you pick another `/model`.
- Each model id belongs to one provider. Where two providers list the same id, Go wins, then Zen. Providers appear
  only when their key is present.
- `GET /gw/v1/models` lists the ids you can pick (bare ids plus `go-claude/`, `zen-claude/`, `nv-claude/` picker
  aliases). `GET /gw/v1/routes` shows the id → provider table. `POST /gw/v1/messages/count_tokens` is not implemented
  (404).
- Zen and NVIDIA legs translate Anthropic Messages to OpenAI chat and back (`dashboard/gateway_translate.py`),
  including typed SSE events, and wait and retry on a 429 (up to 3 retries, at most 30 s).
- Go pace is informational only: it never reroutes or blocks a request.

## Setup

1. Start Frood: `python frood.py` (dashboard and gateway on `http://127.0.0.1:8000`).
2. Set `FROOD_GATEWAY_TOKEN` in `.env`. It is never auto-generated and not editable from the dashboard; with no token
   the gateway refuses every request. The launcher generates and stores one for you when it is missing.
3. Add the provider keys you have: `NVIDIA_API_KEY`, `ZEN_API_KEY` and an OpenCode Go credential. Missing keys just
   remove that provider's routes.
4. Optional knobs live in `.env.example` under the gateway section (`GATEWAY_GO_MODELS`, `GATEWAY_NVIDIA_MODELS`,
   `GATEWAY_ZEN_MODELS`, `GATEWAY_UPSTREAM_TIMEOUT_S`, `GATEWAY_GO_PACE_MAX_PCT`, `GATEWAY_GO_USAGE_PATH`).

## The launcher: `frood-cc-launcher.py`

```bash
python frood-cc-launcher.py            # same as: all
python frood-cc-launcher.py all        # every connected provider, pick with /model
python frood-cc-launcher.py go         # OpenCode Go tiers
python frood-cc-launcher.py zen        # OpenCode Zen (free) tiers
python frood-cc-launcher.py nvidia     # NVIDIA (free) tiers
python frood-cc-launcher.py cc         # plain Claude Code on your subscription, no gateway
python frood-cc-launcher.py status     # Frood health, gateway reachability, tier ids, live providers
python frood-cc-launcher.py handover   # move live desktop sessions to gateway terminals
```

- `go`, `zen`, `nvidia` and `all` export `ANTHROPIC_BASE_URL=http://127.0.0.1:8000/gw`, the gateway token, and the
  per-tier ids (`ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL`, `ANTHROPIC_DEFAULT_HAIKU_MODEL`).
  `CLAUDE_CODE_SUBAGENT_MODEL` points subagents at another provider, resolved from `/gw/v1/routes`, so a subagent
  burst does not land on the provider you are driving. The tier ids are read live from the gateway; run `status` to
  see them rather than trusting a table in a doc.
- `cc` clears those variables so Claude Code uses your own subscription.
- If Frood is down, the launcher starts it (`systemctl --user start frood.service`, or a transient unit when the
  service is not installed) and waits up to 60 s. `--no-check` skips the health check and the start.
- `handover` hands live desktop sessions to gateway terminals. Flags: `--mode go|zen|nvidia`, `--dry-run`, `--yes`,
  `--force`. Past 95% of the weekly Claude allowance the desktop app shows a warning with a move button for the same
  action.
- In Claude Code the same modes are the `/frood-cc` slash command.

## Vision delegation

A text-only model can still be sent screenshots. When `VISION_DELEGATION_ENABLED=true`, images in the current turn
are described by a vision-capable model and replaced with a text placeholder, then the original request proceeds
unchanged. It is off by default, only providers listed in `VISION_DELEGATION_PROVIDERS` are used, and models that
can see natively (the Claude models, GPT-4o class, the NVIDIA VL models) pass straight through with no extra call.
`VISION_MODEL` pins the describing model. See `core/model_capabilities.py` for which models count as vision-capable.

For OpenCode there is also an in-process plugin, [`plugins/frood-vision`](../plugins/frood-vision/README.md), that
answers image-bearing requests from a text-only orchestrator model with NVIDIA's vision model.

Claude Opus 5.5 (the usual orchestrator) is vision-capable natively. It does not need delegation.

## Tray app (Linux)

`frood_desktop.py` is a system-tray helper for Wayland and X11. `./install_desktop_app.sh` installs it as a
`frood-desktop` systemd user unit. It shows gateway health (green, amber, red), starts Frood when the gateway is down
if auto-start is on, and toggles OpenCode's `api_base` between the gateway and direct mode. It never reads or writes
provider keys; on start, `frood.py` copies any provider keys from your environment that are missing from `.env`
into `.env` (mode 0600) and never overwrites existing ones. Needs Python 3.11+, `pystray`, `pillow` and
libappindicator for the Wayland tray.

## OpenAI-compatible and legacy routes

`/llm/*` and `/v1/messages` are the older, router-based endpoints (capability-ranked routing over Zen, NVIDIA,
OpenRouter, Anthropic and OpenAI). They need the same gateway token. Use `/gw` for Claude Code; use `/llm/*` for
generic OpenAI-style clients. See [usage](docs/usage.md#llm-router).
