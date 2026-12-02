// Loopback-only Streamable HTTP MCP server exposing OpenCode's `worker`
// subagent (running `opencode-go/deepseek-v4.1-flash` by default) and
// `session.move` to `agy acp`.
import crypto from "node:crypto"
import http from "node:http"
import { homedir } from "node:os"
import { resolve } from "node:path"
import type { AcpMcpServerHttp } from "./acp-client.ts"

const TOOL_NAME = "opencode_worker"
const MOVE_TOOL_NAME = "opencode_move_session"

const MOVE_TOOL_DESCRIPTOR = {
  name: MOVE_TOOL_NAME,
  description:
    "Move the current OpenCode session to another project directory or git worktree and immediately rebind Antigravity's workspace to the new directory mid-turn.",
  inputSchema: {
    type: "object",
    properties: {
      directory: {
        type: "string",
        description: "Absolute path (or ~/...) of the target directory to move this session to.",
      },
    },
    required: ["directory"],
  },
}

const WORKER_TOOL_DESCRIPTOR = {
  name: TOOL_NAME,
  description:
    "Launch or resume OpenCode's `worker` subagent (runs `opencode-go/deepseek-v4.1-flash` by default) asynchronously in the background. Returns immediately with its `sessionID`; OpenCode delivers its result via `<background-result>` when it finishes. Do not poll.",
  inputSchema: {
    type: "object",
    properties: {
      prompt: {
        type: "string",
        description: "The bounded implementation or research brief for the worker.",
      },
      title: {
        type: "string",
        description: "Short title for a new worker session (ignored when resuming).",
      },
      sessionID: {
        type: "string",
        description: "Existing OpenCode worker sessionID to resume for follow-up fixes.",
      },
      model: {
        type: "string",
        description:
          "Optional provider/model#variant override (e.g. 'opencode-go/deepseek-v4.1-flash#low' or '#high'). Omit to use worker's default or keep the resumed session's model.",
      },
    },
    required: ["prompt"],
  },
}

interface ParsedModelRef {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
}

function parseModelRef(ref: string): ParsedModelRef | undefined {
  const slash = ref.indexOf("/")
  if (slash <= 0 || slash === ref.length - 1) return undefined
  const providerID = ref.slice(0, slash)
  const rest = ref.slice(slash + 1)
  const hash = rest.indexOf("#")
  if (hash === -1) return { providerID, id: rest }
  const id = rest.slice(0, hash)
  const variant = rest.slice(hash + 1)
  if (!id) return undefined
  return {
    providerID,
    id,
    variant: variant && variant !== "default" ? variant : undefined,
  }
}

export type WorkerRunner = (params: {
  readonly parentSessionID: string
  readonly prompt: string
  readonly title?: string
  readonly sessionID?: string
  readonly model?: ParsedModelRef
}) => Promise<{ readonly sessionID: string }>

export type SessionMover = (params: {
  readonly sessionID: string
  readonly directory: string
}) => Promise<{ readonly directory: string }>

export class WorkerMcpServer {
  private readonly token = crypto.randomBytes(24).toString("hex")
  private server: http.Server | null = null
  private port = 0
  private startPromise: Promise<void> | null = null

  constructor(
    private readonly runWorker: WorkerRunner,
    private readonly moveSession?: SessionMover,
  ) {}

  async start(): Promise<void> {
    if (this.server && this.port > 0) return
    if (this.startPromise) return this.startPromise

    this.startPromise = new Promise<void>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleRequest(req, res)
      })
      server.once("error", (err) => {
        this.startPromise = null
        reject(err)
      })
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address()
        if (!addr || typeof addr === "string") {
          server.close()
          this.startPromise = null
          reject(new Error("WorkerMcpServer failed to bind an ephemeral port"))
          return
        }
        this.server = server
        this.port = addr.port
        resolve()
      })
    })
    return this.startPromise
  }

  acpConfig(parentSessionID: string): AcpMcpServerHttp {
    if (!this.port) throw new Error("WorkerMcpServer not started")
    return {
      type: "http",
      name: "opencode-worker",
      url: `http://127.0.0.1:${this.port}/mcp/${encodeURIComponent(parentSessionID)}`,
      headers: [{ name: "Authorization", value: `Bearer ${this.token}` }],
    }
  }

  async dispose(): Promise<void> {
    const server = this.server
    this.server = null
    this.port = 0
    this.startPromise = null
    if (!server) return
    await new Promise<void>((resolve) => {
      try {
        ;(server as any).closeAllConnections?.()
        server.close(() => resolve())
      } catch {
        resolve()
      }
    })
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const auth = req.headers.authorization
    if (auth !== `Bearer ${this.token}`) {
      res.writeHead(401, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "unauthorized" }))
      return
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    const match = /^\/mcp\/([^/]+)$/.exec(url.pathname)
    if (!match) {
      res.writeHead(404, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "not_found" }))
      return
    }
    const parentSessionID = decodeURIComponent(match[1])

    if (req.method === "DELETE") {
      res.writeHead(200)
      res.end()
      return
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST, DELETE" })
      res.end()
      return
    }

    const rawBody = await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = []
      req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
      req.on("error", reject)
    })

    let rpc: any
    try {
      rpc = JSON.parse(rawBody)
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }))
      return
    }

    // Notifications (no id) get 202 Accepted with empty body per MCP Streamable HTTP
    if (rpc.id === undefined || rpc.id === null) {
      res.writeHead(202)
      res.end()
      return
    }

    const reply = (result: unknown) => {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Mcp-Session-Id": parentSessionID,
      })
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }))
    }

    const replyError = (code: number, message: string) => {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code, message } }))
    }

    try {
      switch (rpc.method) {
        case "initialize":
          reply({
            protocolVersion: rpc.params?.protocolVersion ?? "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "opencode-worker", version: "0.1.0" },
          })
          return

        case "ping":
          reply({})
          return

        case "tools/list":
          reply({
            tools: this.moveSession
              ? [WORKER_TOOL_DESCRIPTOR, MOVE_TOOL_DESCRIPTOR]
              : [WORKER_TOOL_DESCRIPTOR],
          })
          return

        case "tools/call": {
          const name = rpc.params?.name
          const args = rpc.params?.arguments ?? {}
          if (name === MOVE_TOOL_NAME && this.moveSession) {
            const rawDir = typeof args.directory === "string" ? args.directory.trim() : ""
            if (!rawDir) {
              reply({
                isError: true,
                content: [{ type: "text", text: "Missing required argument: directory" }],
              })
              return
            }
            const expanded = rawDir.startsWith("~/")
              ? resolve(homedir(), rawDir.slice(2))
              : rawDir === "~"
                ? homedir()
                : resolve(rawDir)
            const moved = await this.moveSession({
              sessionID: parentSessionID,
              directory: expanded,
            })
            reply({
              content: [
                {
                  type: "text",
                  text: `Moved OpenCode session to ${moved.directory}. Rebinding Antigravity's workspace now...`,
                },
              ],
            })
            return
          }
          if (name !== TOOL_NAME) {
            replyError(-32602, `Unknown tool: ${String(name)}`)
            return
          }
          const prompt = typeof args.prompt === "string" ? args.prompt.trim() : ""
          if (!prompt) {
            reply({
              isError: true,
              content: [{ type: "text", text: "Missing required argument: prompt" }],
            })
            return
          }
          const modelStr = typeof args.model === "string" ? args.model.trim() : ""
          const model = modelStr ? parseModelRef(modelStr) : undefined
          if (modelStr && !model) {
            reply({
              isError: true,
              content: [
                {
                  type: "text",
                  text: `Invalid model reference "${modelStr}". Expected provider/model or provider/model#variant.`,
                },
              ],
            })
            return
          }

          const out = await this.runWorker({
            parentSessionID,
            prompt,
            title: typeof args.title === "string" ? args.title.trim() || undefined : undefined,
            sessionID:
              typeof args.sessionID === "string" ? args.sessionID.trim() || undefined : undefined,
            model,
          })

          reply({
            content: [
              {
                type: "text",
                text: `sessionID: ${out.sessionID}\nstatus: running\n\nWorker started in background. Continue other work or end your turn to wait for <background-result>; do not poll.`,
              },
            ],
          })
          return
        }

        default:
          replyError(-32601, `Method not found: ${String(rpc.method)}`)
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      reply({
        isError: true,
        content: [{ type: "text", text: `opencode_worker failed: ${message}` }],
      })
    }
  }
}
