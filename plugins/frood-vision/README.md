# Frood vision delegation for OpenCode 2.4.4

An in-process OpenCode V2 server plugin. It lets a stronger text-only model remain the selected orchestrator while compatible image-bearing requests are answered directly by NVIDIA's vision model.

OpenCode 2.4.4 release note implemented here:

> Plugins using the `session.http.request` hook can now set `event.response` to answer model HTTP requests directly, making custom gateways, mocks, and request interception straightforward.

## Behavior

- Registers `ctx.session.hook("http.request", ...)`.
- Uses `ctx.model.transform` only to identify eligible text-only models; it does not mutate their resolved capabilities.
- Registers a `context` hook that replaces eligible image parts with short per-request markers before OpenCode's text-only capability filter runs. The HTTP hook restores those markers as `image_url` parts in their original message/content order. A four-session LRU discards older inline images.
- Handles native `POST .../chat/completions` requests from OpenAI Chat Completions-compatible providers. Other protocols, including OpenAI Responses and Anthropic Messages, are left untouched.
- Detects OpenAI `image_url` content parts, including base64 data URLs and remote image URLs.
- Resolves the existing active `nvidia` integration credential through OpenCode. `NVIDIA_API_KEY` is only an environment fallback; no second key entry or credential export is needed.
- Sends the conversation, images, tools, tool choices, generation settings, and streaming flag to `nvidia/nemotron-3.5-super-vl-120b-a12b` at `https://integrate.api.nvidia.com/v1/chat/completions`.
- Sets `event.response` to NVIDIA's JSON or SSE response. OpenCode therefore does not send the original request and does not make a second call to the original model.
- Preserves upstream status codes and bodies. Responses include `x-frood-vision-delegation` and `x-frood-vision-model` headers for verification.
- Does not log credentials, prompts, image data, or response bodies.

The existing Frood HTTP gateway remains a separate fallback. Do not point the plugin's NVIDIA endpoint at that gateway when `api_base` already routes the original provider through it; direct NVIDIA access avoids a delegation loop.

## Install for development

From the Frood repository root, add the plugin directory to `plugins` in `~/.config/opencode/opencode.json` (preserve existing entries):

```jsonc
{
  "plugins": [
    "/absolute/path/to/frood/plugins/frood-vision",
  ],
}
```

OpenCode watches configuration changes and reloads plugins; `/reload` forces a reload. No OpenCode upgrade or `next` build is required: `@opencode/plugin` version **2.4.4** contains the hook. The similarly named legacy `@opencode-ai/plugin` package is not the V2 SDK used here.

Connect NVIDIA once if `opencode auth list` does not already show it:

```bash
opencode auth login
```

Choose **Nvidia** and its API-key method. The plugin resolves that connection in process and never prints the key.

## Options

Defaults need no options. To override them, use the object form:

```jsonc
{
  "plugins": [
    {
      "package": "/absolute/path/to/frood/plugins/frood-vision",
      "options": {
        "enabled": true,
        "model": "nvidia/nemotron-3.5-super-vl-120b-a12b",
        "endpoint": "https://integrate.api.nvidia.com/v1/chat/completions",
        "timeoutMs": 120000,
        "nonVisionModels": ["custom-provider/custom-text-model"],
      },
    },
  ],
}
```

`nonVisionModels` appends explicit overrides for models incorrectly advertised as vision-capable. Entries may be full `providerID/modelID` keys or bare model IDs. Models whose catalog input is text-only are detected automatically, but only when their provider package uses Chat Completions. Custom or late-discovered providers absent from `ctx.model.list()` need an explicit entry; explicit entries do not depend on registry membership.

## Tests

Requires Node 26 (native TypeScript stripping) and npm:

```bash
npm install
npm run check
npm run test:e2e
```

Unit tests use mock upstream responses and never require or print real credentials. `test:e2e` starts loopback-only providers, creates an isolated OpenCode home under `/tmp/opencode`, attaches a generated green PNG with `opencode --standalone run`, and verifies that OpenCode 2.4.4 loads the plugin, automatically detects the built-in text-only model, skips the original image-bearing request, and parses the direct vision response. It uses only disposable test keys. Set `OPENCODE_BIN` to test another OpenCode 2.4.4 binary.

Acceptance on the installed 2.4.4 runtime also passed with the existing connected Nvidia credential and a live NVIDIA vision call. The model answered `lime` to a solid green PNG; the loopback original provider received only the separate title request, with zero image or marker content.

## Claude Code compatibility

This plugin is **OpenCode V2-only**. Claude Code terminal and desktop do not load `@opencode/plugin` or expose OpenCode's `session.http.request` hook. MCP 2 is also not an equivalent transport-interception hook: MCP can expose Frood tools/resources, but cannot replace Claude Code's own model HTTP response.

Claude Code terminal can continue using Frood's Anthropic-compatible HTTP gateway (`ANTHROPIC_BASE_URL`) as a separate implementation. Claude Desktop's third-party inference mode is not a route to arbitrary non-Anthropic models; earlier live testing found that it filters those models out. No claim is made that this OpenCode plugin works in either Claude harness.
