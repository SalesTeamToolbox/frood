import { Buffer } from "node:buffer"
import { randomUUID } from "node:crypto"
import type { Context } from "@opencode/plugin/promise/plugin"
import type { SessionContext, SessionHttpRequest } from "@opencode/plugin/promise/session"

export const DEFAULT_VISION_MODEL = "nvidia/nemotron-3.5-super-vl-120b-a12b"
export const DEFAULT_VISION_ENDPOINT = "https://integrate.api.nvidia.com/v1/chat/completions"

/** Models known to be text-only even when a generic upstream catalog advertises image input. */
export const DEFAULT_NON_VISION_MODELS = [
  "opencode-go/mimo-v2.6-flash",
  "opencode-go/deepseek-v4.1-flash",
  "opencode-go/glm-5.3-flash",
  "opencode-go/qwen3.8-flash",
  "opencode-go/kimi-k2.7-code",
  "opencode-go/minimax-m3",
  "opencode-go/longcat-2.5",
  "opencode/qwen3.6-plus-free",
  "opencode/minimax-m2.5-free",
  "opencode/nemotron-3-super-free",
  "opencode/big-pickle",
] as const

export interface VisionOptions {
  enabled: boolean
  model: string
  endpoint: string
  timeoutMs: number
  nonVisionModels: ReadonlySet<string>
}

export type Fetch = typeof globalThis.fetch

export interface ModelLike {
  id: string
  providerID: string
  package?: string
  capabilities: { input: string[] }
}

export interface ModelEditorLike {
  list(): readonly ModelLike[]
  provider: {
    get(providerID: string): { provider: { package: string } } | undefined
  }
}

export function modelKey(providerID: string, modelID: string): string {
  return `${providerID}/${modelID}`
}

export function readOptions(input: Record<string, unknown>): VisionOptions {
  const extra = Array.isArray(input.nonVisionModels)
    ? input.nonVisionModels.filter((item): item is string => typeof item === "string")
    : []
  const timeout = typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) ? input.timeoutMs : 120_000
  return {
    enabled: input.enabled !== false,
    model: typeof input.model === "string" && input.model ? input.model : DEFAULT_VISION_MODEL,
    endpoint:
      typeof input.endpoint === "string" && input.endpoint ? input.endpoint : DEFAULT_VISION_ENDPOINT,
    timeoutMs: Math.max(1, Math.floor(timeout)),
    nonVisionModels: new Set([...DEFAULT_NON_VISION_MODELS, ...extra]),
  }
}

export function isChatCompletionsPackage(packageName: string | undefined): boolean {
  return (
    packageName === "@opencode/ai/providers/openai-compatible" ||
    packageName === "@opencode/ai/providers/openai/chat" ||
    packageName === "aisdk:@ai-sdk/openai-compatible" ||
    packageName === "@ai-sdk/openai-compatible"
  )
}

function explicitlyNonVision(model: ModelLike, options: VisionOptions): boolean {
  const key = modelKey(model.providerID, model.id)
  return options.nonVisionModels.has(key) || options.nonVisionModels.has(model.id)
}

function eligibleModel(
  model: { providerID: string; id: string },
  eligible: ReadonlySet<string>,
  options: VisionOptions,
): boolean {
  const key = modelKey(model.providerID, model.id)
  return eligible.has(key) || options.nonVisionModels.has(key) || options.nonVisionModels.has(model.id)
}

/** Identifies requests this plugin can answer without changing the resolved model's capabilities. */
export function collectEligibleModels(editor: ModelEditorLike, eligible: Set<string>, options: VisionOptions): void {
  eligible.clear()
  if (!options.enabled) return
  for (const model of editor.list()) {
    const source = editor.provider.get(model.providerID)
    const packageName = model.package ?? source?.provider.package
    if (!isChatCompletionsPackage(packageName)) continue
    const declaredTextOnly = !model.capabilities.input.includes("image")
    if (declaredTextOnly || explicitlyNonVision(model, options)) {
      eligible.add(modelKey(model.providerID, model.id))
    }
  }
}

export async function resolveNvidiaKey(
  ctx: Pick<Context, "integration">,
  environment: Record<string, string | undefined> = process.env,
): Promise<string | undefined> {
  const connection = await ctx.integration.connection.active("nvidia")
  const credential = connection ? await ctx.integration.connection.resolve(connection) : undefined
  if (credential?.type === "key" && credential.key) return credential.key
  return environment.NVIDIA_API_KEY || undefined
}

/** Small LRU; a new primary request replaces that session's previous inline images. */
export class ImageStore {
  private sessions = new Map<string, Map<string, string>>()
  private limit: number

  constructor(limit = 4) {
    this.limit = limit
  }

  replace(sessionID: string): Map<string, string> {
    this.sessions.delete(sessionID)
    const images = new Map<string, string>()
    this.sessions.set(sessionID, images)
    while (this.sessions.size > this.limit) {
      const oldest = this.sessions.keys().next().value
      if (typeof oldest === "string") this.sessions.delete(oldest)
    }
    return images
  }

  get(sessionID: string): ReadonlyMap<string, string> | undefined {
    return this.sessions.get(sessionID)
  }

  discard(sessionID: string): void {
    this.sessions.delete(sessionID)
  }
}

function mediaUrl(media: unknown): string | undefined {
  if (!media || typeof media !== "object") return undefined
  const candidate = media as {
    mediaType?: unknown
    source?: { type?: unknown; data?: unknown; url?: unknown; mediaType?: unknown }
    inline?: () => { dataUrl: string } | undefined
  }
  if (typeof candidate.mediaType !== "string" || !candidate.mediaType.toLowerCase().startsWith("image/")) return
  try {
    const inline = typeof candidate.inline === "function" ? candidate.inline() : undefined
    if (inline?.dataUrl) return inline.dataUrl
  } catch {
    // Fall through to the serializable source when an Asset helper fails.
  }
  const source = candidate.source
  if (!source) return
  if (source.type === "url" && typeof source.url === "string") return source.url
  const mime = typeof source.mediaType === "string" ? source.mediaType : candidate.mediaType
  if (source.type === "base64" && typeof source.data === "string") return `data:${mime};base64,${source.data}`
  if (source.type === "bytes" && source.data) {
    const bytes = source.data as Uint8Array
    return `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`
  }
}

/**
 * OpenCode removes image parts for resolved text-only capabilities before the
 * HTTP hook. Replace them with text markers first, then restore at the HTTP boundary.
 */
export function createContextHandler(dependencies: {
  options: VisionOptions
  eligible: ReadonlySet<string>
  images: ImageStore
  refreshEligible?: () => Promise<unknown>
}) {
  return async (event: SessionContext): Promise<void> => {
    const media = event.messages.reduce(
      (total, message) => total + (Array.isArray(message.content) ? message.content.filter((part) => part.type === "media").length : 0),
      0,
    )
    if (!dependencies.options.enabled || media === 0) return
    if (!eligibleModel(event.model, dependencies.eligible, dependencies.options) && dependencies.refreshEligible) {
      await dependencies.refreshEligible()
    }
    if (!eligibleModel(event.model, dependencies.eligible, dependencies.options)) return
    const images = dependencies.images.replace(event.sessionID)
    for (const message of event.messages) {
      if (!Array.isArray(message.content)) continue
      for (const part of message.content) {
        if (!part || typeof part !== "object" || part.type !== "media") continue
        const url = mediaUrl((part as { media?: unknown }).media)
        if (!url) continue
        const marker = `[[FROOD_IMAGE_${randomUUID()}]]`
        images.set(marker, url)
        const mutable = part as unknown as Record<string, unknown>
        mutable.type = "text"
        mutable.text = marker
        delete mutable.media
        delete mutable.filename
      }
    }
  }
}

function restoreText(text: string, images: ReadonlyMap<string, string>): { parts: Record<string, unknown>[]; count: number } {
  const pattern = /\[\[FROOD_IMAGE_[0-9a-f-]+\]\]/g
  const parts: Record<string, unknown>[] = []
  let count = 0
  let offset = 0
  for (const match of text.matchAll(pattern)) {
    const marker = match[0]
    const url = images.get(marker)
    if (url === undefined) continue
    const index = match.index
    if (index > offset) parts.push({ type: "text", text: text.slice(offset, index) })
    parts.push({ type: "image_url", image_url: { url } })
    count += 1
    offset = index + marker.length
  }
  if (count === 0) return { parts: [{ type: "text", text }], count }
  if (offset < text.length) parts.push({ type: "text", text: text.slice(offset) })
  return { parts, count }
}

/** Restores marked images in their original message/content order. */
export function restoreImages(body: Record<string, unknown>, images: ReadonlyMap<string, string> | undefined): number {
  if (!images || !Array.isArray(body.messages)) return 0
  let count = 0
  for (const message of body.messages) {
    if (!message || typeof message !== "object") continue
    const record = message as Record<string, unknown>
    if (typeof record.content === "string") {
      const restored = restoreText(record.content, images)
      if (restored.count > 0) record.content = restored.parts
      count += restored.count
      continue
    }
    if (!Array.isArray(record.content)) continue
    record.content = record.content.flatMap((part) => {
      if (!part || typeof part !== "object") return [part]
      const item = part as Record<string, unknown>
      if (item.type !== "text" || typeof item.text !== "string") return [part]
      const restored = restoreText(item.text, images)
      if (restored.count === 0) return [part]
      count += restored.count
      return restored.parts.map((segment) => (segment.type === "text" ? { ...item, ...segment } : segment))
    })
  }
  return count
}

function isChatCompletionsRequest(request: Request): boolean {
  if (request.method.toUpperCase() !== "POST") return false
  try {
    const path = new URL(request.url).pathname.replace(/\/+$/, "")
    return path.endsWith("/chat/completions")
  } catch {
    return false
  }
}

function hasImage(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false
  return messages.some((message) => {
    if (!message || typeof message !== "object") return false
    const content = (message as { content?: unknown }).content
    if (!Array.isArray(content)) return false
    return content.some((part) => {
      if (!part || typeof part !== "object") return false
      const image = part as { type?: unknown; image_url?: unknown }
      if (image.type !== "image_url") return false
      if (typeof image.image_url === "string") return image.image_url.length > 0
      if (!image.image_url || typeof image.image_url !== "object") return false
      return typeof (image.image_url as { url?: unknown }).url === "string"
    })
  })
}

function normalizeImages(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeImages)
  if (!value || typeof value !== "object") return value
  const record = value as Record<string, unknown>
  const normalized = Object.fromEntries(Object.entries(record).map(([key, item]) => [key, normalizeImages(item)]))
  if (normalized.type === "image_url" && typeof normalized.image_url === "string") {
    normalized.image_url = { url: normalized.image_url }
  }
  return normalized
}

const REQUEST_FIELDS = [
  "messages",
  "stream",
  "stream_options",
  "max_tokens",
  "max_completion_tokens",
  "temperature",
  "top_p",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "stop",
  "presence_penalty",
  "frequency_penalty",
  "response_format",
  "seed",
  "logit_bias",
] as const

export function visionPayload(body: Record<string, unknown>, model: string): Record<string, unknown> {
  const payload = Object.fromEntries(REQUEST_FIELDS.filter((key) => key in body).map((key) => [key, body[key]]))
  payload.model = model
  payload.messages = normalizeImages(body.messages)
  return payload
}

function errorResponse(status: number, type: string, message: string): Response {
  return Response.json({ error: { type, message } }, { status })
}

function delegatedResponse(response: Response, model: string): Response {
  const headers = new Headers(response.headers)
  headers.set("x-frood-vision-delegation", "nvidia")
  headers.set("x-frood-vision-model", model)
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

function failure(error: unknown, secret: string | undefined): string {
  const raw = error instanceof Error ? error.message : String(error)
  return secret ? raw.replaceAll(secret, "[redacted]") : raw
}

export interface HttpHandlerDependencies {
  options: VisionOptions
  eligible: ReadonlySet<string>
  images?: ImageStore
  resolveKey: () => Promise<string | undefined>
  fetch?: Fetch
}

/** Directly answers compatible image-bearing requests with NVIDIA's response. */
export function createHttpHandler(dependencies: HttpHandlerDependencies) {
  const send = dependencies.fetch ?? globalThis.fetch
  return async (event: SessionHttpRequest): Promise<void> => {
    if (!dependencies.options.enabled || !isChatCompletionsRequest(event.request)) return
    if (!eligibleModel(event.model, dependencies.eligible, dependencies.options)) return

    const contentType = event.request.headers.get("content-type") ?? ""
    if (!contentType.toLowerCase().includes("application/json")) return

    let body: Record<string, unknown>
    try {
      // Clone first: request bodies are one-shot streams. An ineligible request
      // must remain readable by OpenCode's normal provider path.
      body = (await event.request.clone().json()) as Record<string, unknown>
    } catch {
      return
    }
    if (!body || typeof body !== "object") return
    restoreImages(body, dependencies.images?.get(event.sessionID))
    if (!hasImage(body.messages)) return

    let key: string | undefined
    try {
      key = await dependencies.resolveKey()
    } catch (error) {
      event.response = errorResponse(
        503,
        "configuration_error",
        `Frood could not resolve the connected Nvidia credential: ${failure(error, undefined)}`,
      )
      return
    }
    if (!key) {
      event.response = errorResponse(
        503,
        "configuration_error",
        "Frood vision delegation needs the existing Nvidia API-key connection in OpenCode (opencode auth login).",
      )
      return
    }

    const timeout = AbortSignal.timeout(dependencies.options.timeoutMs)
    const signal = AbortSignal.any([event.request.signal, timeout])
    try {
      const response = await send(dependencies.options.endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          accept: body.stream === true ? "text/event-stream" : "application/json",
          "user-agent": "frood-opencode-vision/0.1.0",
        },
        body: JSON.stringify(visionPayload(body, dependencies.options.model)),
        signal,
      })
      event.response = delegatedResponse(response, dependencies.options.model)
    } catch (error) {
      const timedOut = timeout.aborted && !event.request.signal.aborted
      event.response = errorResponse(
        timedOut ? 504 : 502,
        timedOut ? "timeout_error" : "upstream_error",
        `Frood vision delegation failed: ${failure(error, key)}`,
      )
    }
  }
}
