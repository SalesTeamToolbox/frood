import assert from "node:assert/strict"
import { test } from "node:test"
import type { SessionContext, SessionHttpRequest } from "@opencode/plugin/promise/session"
import {
  DEFAULT_NON_VISION_MODELS,
  DEFAULT_VISION_MODEL,
  ImageStore,
  collectEligibleModels,
  createContextHandler,
  createHttpHandler,
  isChatCompletionsPackage,
  modelKey,
  readOptions,
  resolveNvidiaKey,
  restoreImages,
  visionPayload,
  type Fetch,
  type ModelEditorLike,
  type ModelLike,
  type VisionOptions,
} from "./vision.ts"

const options: VisionOptions = {
  enabled: true,
  model: DEFAULT_VISION_MODEL,
  endpoint: "https://vision.test/v1/chat/completions",
  timeoutMs: 1_000,
  nonVisionModels: new Set(DEFAULT_NON_VISION_MODELS),
}

function requestEvent(body: unknown, overrides: { url?: string; providerID?: string; id?: string } = {}): SessionHttpRequest {
  return {
    sessionID: "ses_test",
    agent: "build",
    kind: "primary",
    model: {
      providerID: overrides.providerID ?? "opencode-go",
      id: overrides.id ?? "text-model",
    },
    request: new Request(overrides.url ?? "https://original.test/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  } as SessionHttpRequest
}

function imageBody(stream = false) {
  return {
    model: "text-model",
    stream,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "What colour is this?" },
          { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } },
        ],
      },
    ],
  }
}

function model(partial: Partial<ModelLike> & Pick<ModelLike, "id" | "providerID">): ModelLike {
  return {
    package: "@opencode/ai/providers/openai-compatible",
    capabilities: { input: ["text"] },
    ...partial,
  }
}

function editorFor(models: ModelLike[]): ModelEditorLike {
  return {
    list: () => models,
    provider: {
      get: (providerID) => ({
        provider: {
          package:
            models.find((item) => item.providerID === providerID)?.package ??
            "@opencode/ai/providers/openai-compatible",
        },
      }),
    },
  }
}

test("only OpenAI chat-completions packages are eligible", () => {
  assert.equal(isChatCompletionsPackage("@opencode/ai/providers/openai-compatible"), true)
  assert.equal(isChatCompletionsPackage("@opencode/ai/providers/openai/chat"), true)
  assert.equal(isChatCompletionsPackage("aisdk:@ai-sdk/openai-compatible"), true)
  assert.equal(isChatCompletionsPackage("@opencode/ai/providers/openai/responses"), false)
  assert.equal(isChatCompletionsPackage("@opencode/ai/providers/anthropic"), false)
})

test("eligible model collection does not mutate resolved capabilities", () => {
  const text = model({ id: "plain", providerID: "opencode-go" })
  const miscatalogued = model({
    id: "mimo-v2.6-flash",
    providerID: "opencode-go",
    capabilities: { input: ["text", "image"] },
  })
  const vision = model({
    id: "native-vision",
    providerID: "opencode-go",
    capabilities: { input: ["text", "image"] },
  })
  const responses = model({
    id: "responses-text",
    providerID: "opencode-go",
    package: "@opencode/ai/providers/openai/responses",
  })
  const eligible = new Set<string>()

  collectEligibleModels(editorFor([text, miscatalogued, vision, responses]), eligible, options)

  assert.deepEqual(text.capabilities.input, ["text"])
  assert.deepEqual(miscatalogued.capabilities.input, ["text", "image"])
  assert.deepEqual(vision.capabilities.input, ["text", "image"])
  assert.deepEqual(responses.capabilities.input, ["text"])
  assert.deepEqual(
    [...eligible].sort(),
    [modelKey("opencode-go", "mimo-v2.6-flash"), modelKey("opencode-go", "plain")].sort(),
  )
})

test("a disabled collection changes neither capabilities nor eligibility", () => {
  const text = model({ id: "plain", providerID: "opencode-go" })
  const eligible = new Set<string>()
  collectEligibleModels(editorFor([text]), eligible, { ...options, enabled: false })
  assert.deepEqual(text.capabilities.input, ["text"])
  assert.equal(eligible.size, 0)
})

test("context markers preserve image order through the text-only capability filter", async () => {
  const images = new ImageStore()
  const context = {
    sessionID: "ses_test",
    model: { providerID: "opencode-go", id: "text-model" },
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "before" },
          {
            type: "media",
            media: {
              mediaType: "image/png",
              inline: () => {
                throw new Error("inline helper unavailable")
              },
              source: { type: "base64", data: "aGVsbG8=", mediaType: "image/png" },
            },
            filename: "green.png",
          },
          { type: "text", text: "after" },
        ],
      },
    ],
  } as unknown as SessionContext
  const eligible = new Set<string>()
  const explicitOptions = {
    ...options,
    nonVisionModels: new Set([...options.nonVisionModels, modelKey("opencode-go", "text-model")]),
  }
  const preserve = createContextHandler({ options: explicitOptions, eligible, images })

  // Explicit overrides also cover custom providers absent from the model registry.
  await preserve(context)
  const content = context.messages[0]?.content
  assert.ok(Array.isArray(content))
  assert.equal(content.some((part) => part.type === "media"), false)
  const encoded = content.map((part) => (part.type === "text" ? part.text : "")).join("")
  assert.match(encoded, /^before\[\[FROOD_IMAGE_[0-9a-f-]+\]\]after$/)
  const body: Record<string, unknown> = { messages: [{ role: "user", content: encoded }] }

  assert.equal(restoreImages(body, images.get("ses_test")), 1)
  assert.deepEqual(body.messages, [
    {
      role: "user",
      content: [
        { type: "text", text: "before" },
        { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } },
        { type: "text", text: "after" },
      ],
    },
  ])
})

test("payload keeps conversation, tools and streaming while dropping provider-specific fields", () => {
  const body = {
    ...imageBody(true),
    max_tokens: 321,
    tools: [{ type: "function", function: { name: "read", parameters: { type: "object" } } }],
    prompt_cache_key: "original-provider-only",
    reasoning_effort: "high",
  }
  const mutableMessages = body.messages as unknown as { content: Record<string, unknown>[] }[]
  mutableMessages[0]!.content[1] = { type: "image_url", image_url: "data:image/png;base64,aGVsbG8=" }

  const payload = visionPayload(body as unknown as Record<string, unknown>, DEFAULT_VISION_MODEL)

  assert.equal(payload.model, DEFAULT_VISION_MODEL)
  assert.equal(payload.stream, true)
  assert.equal(payload.max_tokens, 321)
  assert.deepEqual(payload.tools, body.tools)
  assert.equal("prompt_cache_key" in payload, false)
  assert.equal("reasoning_effort" in payload, false)
  assert.deepEqual(payload.messages, [
    {
      role: "user",
      content: [
        { type: "text", text: "What colour is this?" },
        { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } },
      ],
    },
  ])
})

test("text-only requests stay on the original provider and their body remains readable", async () => {
  let called = 0
  const event = requestEvent({ model: "text-model", messages: [{ role: "user", content: "hello" }] })
  const handler = createHttpHandler({
    options,
    eligible: new Set([modelKey("opencode-go", "text-model")]),
    resolveKey: async () => "secret",
    fetch: async () => {
      called += 1
      return Response.json({})
    },
  })

  await handler(event)

  assert.equal(called, 0)
  assert.equal(event.response, undefined)
  assert.deepEqual(await event.request.json(), {
    model: "text-model",
    messages: [{ role: "user", content: "hello" }],
  })
})

test("non-chat protocols and ineligible models are not intercepted", async () => {
  let called = 0
  const handler = createHttpHandler({
    options,
    eligible: new Set([modelKey("opencode-go", "text-model")]),
    resolveKey: async () => "secret",
    fetch: async () => {
      called += 1
      return Response.json({})
    },
  })
  const responses = requestEvent(imageBody(), { url: "https://original.test/v1/responses" })
  const nativeVision = requestEvent(imageBody(), { id: "native-vision" })

  await handler(responses)
  await handler(nativeVision)

  assert.equal(called, 0)
  assert.equal(responses.response, undefined)
  assert.equal(nativeVision.response, undefined)
})

test("an image request is answered directly by Nvidia without sending the original request", async () => {
  const seen: { url: string; authorization: string; payload: Record<string, unknown> }[] = []
  const send: Fetch = async (input, init) => {
    const payload = (await new Request(input, init).json()) as Record<string, unknown>
    seen.push({
      url: String(input),
      authorization: new Headers(init?.headers).get("authorization") ?? "",
      payload,
    })
    return Response.json(
      {
        id: "nvidia-answer",
        model: DEFAULT_VISION_MODEL,
        choices: [{ index: 0, message: { role: "assistant", content: "green" }, finish_reason: "stop" }],
      },
      { status: 200, headers: { "x-upstream": "preserved" } },
    )
  }
  const event = requestEvent({ ...imageBody(), prompt_cache_key: "drop-me" })
  const handler = createHttpHandler({
    options,
    eligible: new Set([modelKey("opencode-go", "text-model")]),
    resolveKey: async () => "connected-secret",
    fetch: send,
  })

  await handler(event)

  assert.equal(seen.length, 1)
  assert.equal(seen[0]?.url, options.endpoint)
  assert.equal(seen[0]?.authorization, "Bearer connected-secret")
  assert.equal(seen[0]?.payload.model, DEFAULT_VISION_MODEL)
  assert.equal("prompt_cache_key" in (seen[0]?.payload ?? {}), false)
  assert.ok(event.response)
  assert.equal(event.response.status, 200)
  assert.equal(event.response.headers.get("x-upstream"), "preserved")
  assert.equal(event.response.headers.get("x-frood-vision-delegation"), "nvidia")
  const answer = (await event.response.json()) as { choices: { message: { content: string } }[] }
  assert.equal(answer.choices[0]?.message.content, "green")
})

test("streaming responses and upstream errors pass through without a second model call", async () => {
  const sse = 'data: {"choices":[{"delta":{"content":"green"}}]}\n\ndata: [DONE]\n\n'
  const event = requestEvent(imageBody(true))
  const handler = createHttpHandler({
    options,
    eligible: new Set([modelKey("opencode-go", "text-model")]),
    resolveKey: async () => "secret",
    fetch: async () =>
      new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
  })
  await handler(event)
  assert.equal(event.response?.headers.get("content-type"), "text/event-stream")
  assert.equal(await event.response?.text(), sse)

  const limited = requestEvent(imageBody(true))
  const limitedHandler = createHttpHandler({
    options,
    eligible: new Set([modelKey("opencode-go", "text-model")]),
    resolveKey: async () => "secret",
    fetch: async () => Response.json({ error: { message: "rate limited" } }, { status: 429 }),
  })
  await limitedHandler(limited)
  assert.equal(limited.response?.status, 429)
  assert.deepEqual(await limited.response?.json(), { error: { message: "rate limited" } })
})

test("missing connected credentials produce a clear 503 response", async () => {
  const event = requestEvent(imageBody())
  let called = 0
  const handler = createHttpHandler({
    options,
    eligible: new Set([modelKey("opencode-go", "text-model")]),
    resolveKey: async () => undefined,
    fetch: async () => {
      called += 1
      return Response.json({})
    },
  })

  await handler(event)

  assert.equal(called, 0)
  assert.equal(event.response?.status, 503)
  const body = (await event.response?.json()) as { error: { type: string; message: string } }
  assert.equal(body.error.type, "configuration_error")
  assert.match(body.error.message, /existing Nvidia API-key connection/)
})

test("network errors are returned as upstream errors and never expose the key", async () => {
  const event = requestEvent(imageBody())
  const handler = createHttpHandler({
    options,
    eligible: new Set([modelKey("opencode-go", "text-model")]),
    resolveKey: async () => "do-not-leak",
    fetch: async () => {
      throw new Error("connection failed for do-not-leak")
    },
  })

  await handler(event)

  assert.equal(event.response?.status, 502)
  const text = await event.response?.text()
  assert.ok(text)
  assert.equal(text.includes("do-not-leak"), false)
  assert.match(text, /\[redacted\]/)
})

test("the active Nvidia connection is preferred, with environment only as fallback", async () => {
  const active = {
    integration: {
      connection: {
        active: async (id: string) => {
          assert.equal(id, "nvidia")
          return { type: "credential", id: "cred_test" }
        },
        resolve: async () => ({ type: "key", key: "from-connection" }),
      },
    },
  }
  const key = await resolveNvidiaKey(active as never, { NVIDIA_API_KEY: "from-env" })
  assert.equal(key, "from-connection")

  const envOnly = {
    integration: {
      connection: {
        active: async () => ({ type: "env", name: "NVIDIA_API_KEY" }),
        resolve: async () => undefined,
      },
    },
  }
  assert.equal(await resolveNvidiaKey(envOnly as never, { NVIDIA_API_KEY: "from-env" }), "from-env")
})

test("plugin options validate defaults and append explicit text-only models", () => {
  const parsed = readOptions({ nonVisionModels: ["custom/text"], timeoutMs: 4.9 })
  assert.equal(parsed.model, DEFAULT_VISION_MODEL)
  assert.equal(parsed.timeoutMs, 4)
  assert.equal(parsed.nonVisionModels.has("custom/text"), true)
  assert.equal(readOptions({ enabled: false }).enabled, false)
})
