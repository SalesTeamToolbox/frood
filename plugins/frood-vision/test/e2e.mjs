import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import http from "node:http"
import path from "node:path"
import { fileURLToPath } from "node:url"

const plugin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const sandbox = await mkdtemp("/tmp/opencode/frood-vision-e2e-")
const originalRequests = []
const visionRequests = []

function completion(body, content) {
  if (body.stream === true) {
    const chunk = {
      id: `chatcmpl-${content}`,
      object: "chat.completion.chunk",
      created: 1,
      model: body.model,
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
    }
    const done = {
      ...chunk,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    }
    return {
      type: "sse",
      body: `data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(done)}\n\ndata: [DONE]\n\n`,
    }
  }
  return {
    type: "json",
    body: {
      id: `chatcmpl-${content}`,
      object: "chat.completion",
      created: 1,
      model: body.model,
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    },
  }
}

function send(response, status, result) {
  const body = result.type === "json" ? JSON.stringify(result.body) : result.body
  response.writeHead(status, {
    "content-type": result.type === "json" ? "application/json" : "text/event-stream",
    "cache-control": "no-cache",
  })
  response.end(body)
}

const server = http.createServer((request, response) => {
  if (request.method !== "POST") {
    response.writeHead(404).end()
    return
  }
  const chunks = []
  request.on("data", (chunk) => chunks.push(chunk))
  request.on("end", () => {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    const record = {
      body,
      authorizedAsTestKey: request.headers.authorization === "Bearer test-nvidia-key",
    }
    if (request.url === "/nvidia/v1/chat/completions") {
      visionRequests.push(record)
      send(response, 200, completion(body, "vision-green"))
      return
    }
    if (request.url === "/v1/chat/completions") {
      originalRequests.push(record)
      send(response, 200, completion(body, "original-model"))
      return
    }
    response.writeHead(404, { "content-type": "application/json" })
    response.end(JSON.stringify({ error: { message: "unknown mock endpoint" } }))
  })
})

server.listen(0, "127.0.0.1")
await once(server, "listening")
const address = server.address()
assert.ok(address && typeof address === "object")
const base = `http://127.0.0.1:${address.port}`

try {
  await writeFile(
    path.join(sandbox, "opencode.json"),
    JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      model: "opencode/minimax-m2.7",
      plugins: [
        {
          package: plugin,
          options: {
            endpoint: `${base}/nvidia/v1/chat/completions`,
            timeoutMs: 10_000,
          },
        },
      ],
      providers: {
        opencode: {
          settings: { baseURL: `${base}/v1`, encoding: "none" },
          models: {
            "minimax-m2.7": {
              capabilities: { tools: true, input: ["text"], output: ["text"] },
              limit: { context: 32_000, output: 4_096 },
            },
          },
        },
      },
    }),
  )
  // Valid 1x1 green PNG; the mock verifies its data URL without making a network request.
  const greenPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  )
  await writeFile(path.join(sandbox, "green.png"), greenPng)

  const env = {
    ...process.env,
    XDG_CONFIG_HOME: path.join(sandbox, "xdg-config"),
    XDG_DATA_HOME: path.join(sandbox, "xdg-data"),
    XDG_STATE_HOME: path.join(sandbox, "xdg-state"),
    XDG_CACHE_HOME: path.join(sandbox, "xdg-cache"),
    MOCK_API_KEY: "test-original-key",
    OPENCODE_API_KEY: "test-opencode-key",
    NVIDIA_API_KEY: "test-nvidia-key",
  }
  for (const key of ["OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT", "OPENCODE_CLI_CONFIG_CONTENT", "OPENCODE_SESSION_ID"]) {
    delete env[key]
  }
  const child = spawn(
    process.env.OPENCODE_BIN ?? "opencode",
    [
      "--standalone",
      "run",
      "--model",
      "opencode/minimax-m2.7",
      "--format",
      "json",
      "--file",
      path.join(sandbox, "green.png"),
      "What colour is this image? Answer briefly.",
    ],
    { cwd: sandbox, env, stdio: ["ignore", "pipe", "pipe"] },
  )
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (chunk) => (stdout += chunk))
  child.stderr.on("data", (chunk) => (stderr += chunk))
  const timer = setTimeout(() => child.kill("SIGTERM"), 60_000)
  const [code, signal] = await once(child, "close")
  clearTimeout(timer)

  await writeFile(
    path.join(sandbox, "mock-requests.json"),
    JSON.stringify({ originalRequests, visionRequests }, null, 2),
  )
  assert.equal(code, 0, `OpenCode failed (${signal ?? code}):\n${stderr}\n${stdout}`)
  assert.equal(visionRequests.length, 1, `expected one vision request; stderr:\n${stderr}\nstdout:\n${stdout}`)
  assert.equal(originalRequests.some((item) => JSON.stringify(item.body).includes("image_url")), false)
  assert.equal(visionRequests[0].authorizedAsTestKey, true)
  assert.equal(visionRequests[0].body.model, "nvidia/nemotron-3.5-super-vl-120b-a12b")
  assert.equal(JSON.stringify(visionRequests[0].body.messages).includes("data:image/png;base64,"), true)
  assert.match(stdout, /vision-green/)
  assert.doesNotMatch(stdout, /original-model/)
  console.log("PASS: OpenCode 2.4.4 loaded the plugin, preserved the image, skipped the original image request, and parsed NVIDIA's direct response.")
  console.log(`Observed requests: vision=${visionRequests.length}, original total=${originalRequests.length}, original image-bearing=0`)
} catch (error) {
  console.error(`E2E artifacts retained at ${sandbox}`)
  throw error
} finally {
  server.close()
  await once(server, "close")
}

await rm(sandbox, { recursive: true, force: true })
