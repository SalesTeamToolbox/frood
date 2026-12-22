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

1. Configure provider access first. Add `NVIDIA_API_KEY` or `ZEN_API_KEY` to `.env`, or configure an OpenCode Go
   credential. The gateway lists routes only for providers with credentials.
2. For a manual start, set `FROOD_GATEWAY_TOKEN` in `.env` before running `python frood.py`. The server refuses
   requests without a configured token. The dashboard settings editor cannot change it.
3. Alternatively, run `python frood-cc-launcher.py all --check`. The launcher generates and stores a missing token,
   starts or restarts Frood through systemd when needed, and checks the model list without launching Claude Code.
   On a machine without systemd, start Frood manually and restart it after any token change.
4. See `.env.example` for model lists, upstream timeouts and Go usage reporting. `GATEWAY_GO_PACE_MAX_PCT`
   affects the status in `GET /gw/v1/routes` only.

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
  service is not installed) and waits up to 60 s. `--no-check` skips automatic startup, restart,
  polling and the provider-specific tier check. It still checks health and authenticates to `/gw/v1/models`.
  In `all` mode the list must still contain at least one model.
- `handover` hands live desktop sessions to gateway terminals. Flags: `--mode go|zen|nvidia`, `--dry-run`, `--yes`,
  `--force`. Past 95% of the weekly Claude allowance the desktop app shows a warning with a move button for the same
  action.
- In Claude Code the same modes are the `/frood-cc` slash command.

## Vision delegation

Claude Opus 5.5 [accepts images directly](https://platform.claude.com/docs/en/models/opus-5-5/overview).
The launcher’s Opus tier can point to a different model, so check the selected model before sending images.

On `/llm/chat/completions`, `/llm/v1/chat/completions`, `/llm/v1/messages` and `/v1/messages`, Frood checks
the model against `core/model_capabilities.py`. Recognized vision models receive images directly. For text-only
models, set `VISION_DELEGATION_ENABLED=true` and list permitted providers in `VISION_DELEGATION_PROVIDERS`.
A permitted vision model can then describe current-turn images for the original model, one description per
image, each labelled `[image N: …]` where the image was. Set `VISION_MODEL` to
request a specific describing model. Delegation defaults to off. The strict `/gw` routes skip this preprocessing.

For OpenCode there is also an in-process plugin, [`plugins/frood-vision`](../plugins/frood-vision/README.md), that
answers image-bearing requests from a text-only orchestrator model with NVIDIA's vision model.

## Tray app (Linux)

`frood_desktop.py` is a system-tray helper for Wayland and X11. From the repository root, run
`install_desktop_app.sh` with Bash. It installs an XDG autostart entry and writes a
`frood-desktop` systemd user unit without enabling it. It shows gateway health (green, amber, red), starts Frood when the gateway is down
if auto-start is on, and toggles OpenCode's `api_base` between the gateway and direct mode. It never reads or writes
provider keys; on start, `frood.py` copies any provider keys from your environment that are missing from `.env`
into `.env` (mode 0600) and never overwrites existing ones. Needs Python 3.11+, `pystray`, `pillow` and
libappindicator for the Wayland tray.

## OpenAI-compatible and legacy routes

`/llm/*` and `/v1/messages` are the older, router-based endpoints (capability-ranked routing over Zen, NVIDIA,
OpenRouter, Anthropic and OpenAI). They need the same gateway token. Use `/gw` for Claude Code; use `/llm/*` for
generic OpenAI-style clients. See [usage](docs/usage.md#llm-router).
