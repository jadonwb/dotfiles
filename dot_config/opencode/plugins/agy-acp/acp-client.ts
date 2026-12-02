// Minimal, auditable stdio JSON-RPC 2.0 client for Google's unmodified
// `agy acp --stdio --process-per-session` binary.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { AcpElicitationRequestParams, AcpElicitationResponse } from "./question-bridge.ts"

export type AcpPromptBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }

export interface AcpMcpServerHttp {
  readonly type: "http"
  readonly name: string
  readonly url: string
  readonly headers?: ReadonlyArray<{ readonly name: string; readonly value: string }>
}

export interface AcpModelVariant {
  readonly id: string
  readonly acpModelId: string
}

export interface AcpDiscoveredModel {
  readonly id: string
  readonly name: string
  readonly defaultAcpModelId: string
  readonly variants: readonly AcpModelVariant[]
}

export interface AcpSessionUpdate {
  readonly sessionUpdate?: string
  readonly content?: { readonly type?: string; readonly text?: string }
  readonly title?: string
  readonly status?: string
  readonly toolCallId?: string
  readonly [key: string]: unknown
}

export const FALLBACK_MODELS: readonly AcpDiscoveredModel[] = [
  {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon",
    defaultAcpModelId: "gemini-4-neon-medium",
    variants: [
      { id: "low", acpModelId: "gemini-4-neon-low" },
      { id: "medium", acpModelId: "gemini-4-neon-medium" },
      { id: "high", acpModelId: "gemini-4-neon-high" },
      { id: "xhigh", acpModelId: "gemini-4-neon-xhigh" },
    ],
  },
  {
    id: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
    defaultAcpModelId: "gemini-4-hydrogen-medium",
    variants: [
      { id: "low", acpModelId: "gemini-4-hydrogen-low" },
      { id: "medium", acpModelId: "gemini-4-hydrogen-medium" },
      { id: "high", acpModelId: "gemini-4-hydrogen-high" },
      { id: "xhigh", acpModelId: "gemini-4-hydrogen-xhigh" },
    ],
  },
  {
    id: "gemini-4-carbon",
    name: "Gemini 4 Carbon",
    defaultAcpModelId: "gemini-4-carbon-medium",
    variants: [
      { id: "low", acpModelId: "gemini-4-carbon-low" },
      { id: "medium", acpModelId: "gemini-4-carbon-medium" },
      { id: "high", acpModelId: "gemini-4-carbon-high" },
    ],
  },
  {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    defaultAcpModelId: "claude-opus-5-5-medium",
    variants: [
      { id: "low", acpModelId: "claude-opus-5-5-low" },
      { id: "medium", acpModelId: "claude-opus-5-5-medium" },
      { id: "high", acpModelId: "claude-opus-5-5-high" },
    ],
  },
  {
    id: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    defaultAcpModelId: "claude-sonnet-5-5-medium",
    variants: [
      { id: "low", acpModelId: "claude-sonnet-5-5-low" },
      { id: "medium", acpModelId: "claude-sonnet-5-5-medium" },
      { id: "high", acpModelId: "claude-sonnet-5-5-high" },
    ],
  },
]

const EFFORT_SUFFIXES = ["low", "medium", "high", "xhigh", "max"] as const

export function resolveAgyBinary(): string {
  const fromEnv = process.env.AGY_BIN?.trim()
  if (fromEnv) return fromEnv
  const candidates = [
    join(homedir(), ".local", "bin", "agy"),
    "/usr/local/bin/agy",
    "/usr/bin/agy",
  ]
  for (const path of candidates) {
    if (existsSync(path)) return path
  }
  return "agy"
}

export function buildModelCatalog(sessionResult: any): readonly AcpDiscoveredModel[] {
  const rawModels: Array<{ modelId?: string; name?: string }> =
    sessionResult?.models?.availableModels ?? []
  if (!Array.isArray(rawModels) || rawModels.length === 0) {
    return FALLBACK_MODELS
  }

  const grouped = new Map<
    string,
    { name: string; variants: AcpModelVariant[]; fallbackId: string }
  >()

  for (const entry of rawModels) {
    const modelId = String(entry?.modelId ?? "").trim()
    if (!modelId) continue
    const rawName = String(entry?.name ?? modelId).trim()

    let baseId = modelId
    let variantId: string | undefined
    for (const suffix of EFFORT_SUFFIXES) {
      if (modelId.endsWith(`-${suffix}`)) {
        baseId = modelId.slice(0, -(suffix.length + 1))
        variantId = suffix
        break
      }
    }

    const baseName = rawName.replace(/\s*\((Low|Medium|High|XHigh|Max)\)\s*$/i, "").trim() || baseId
    const existing = grouped.get(baseId) ?? {
      name: baseName,
      variants: [],
      fallbackId: modelId,
    }
    if (variantId && !existing.variants.some((v) => v.id === variantId)) {
      existing.variants.push({ id: variantId, acpModelId: modelId })
    }
    grouped.set(baseId, existing)
  }

  const models: AcpDiscoveredModel[] = []
  for (const [id, info] of grouped) {
    const defaultVariant =
      info.variants.find((v) => v.id === "medium") ??
      info.variants.find((v) => v.id === "high") ??
      info.variants[0]
    models.push({
      id,
      name: info.name,
      defaultAcpModelId: defaultVariant?.acpModelId ?? info.fallbackId,
      variants: info.variants,
    })
  }
  return models.length > 0 ? models : FALLBACK_MODELS
}

export function resolveAcpModelId(
  catalog: readonly AcpDiscoveredModel[],
  modelId: string,
  variant?: string,
): string {
  const normalized = variant && variant !== "default" ? variant : undefined
  const found = catalog.find((m) => m.id === modelId)
  if (!found) return normalized ? `${modelId}-${normalized}` : modelId
  if (normalized) {
    const match = found.variants.find((v) => v.id === normalized)
    if (match) return match.acpModelId
  }
  return found.defaultAcpModelId
}

interface PendingRequest {
  resolve: (value: any) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export interface AcpSessionHandlers {
  readonly onUpdate?: (update: AcpSessionUpdate) => void
  readonly onElicitation?: (params: AcpElicitationRequestParams) => Promise<AcpElicitationResponse>
}

export class AcpClient {
  private proc: ChildProcessWithoutNullStreams | null = null
  private nextId = 1
  private buffer = ""
  private stderrTail: string[] = []
  private readonly pending = new Map<number, PendingRequest>()
  private readonly sessionHandlers = new Map<string, AcpSessionHandlers>()
  private disposed = false

  constructor(private readonly cwd: string) {}

  start(): void {
    if (this.proc) return
    const bin = resolveAgyBinary()
    // Spawn in its own process group on POSIX so dispose() can cleanly kill
    // both `agy acp` and any `--worker` / MCP child processes it spawned.
    const proc = spawn(bin, ["acp", "--stdio", "--process-per-session"], {
      cwd: this.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      env: { ...process.env },
    })
    this.proc = proc

    proc.stdout.setEncoding("utf8")
    proc.stdout.on("data", (chunk: string) => this.onStdout(chunk))

    proc.stderr.setEncoding("utf8")
    proc.stderr.on("data", (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed) continue
        this.stderrTail.push(trimmed)
        if (this.stderrTail.length > 30) this.stderrTail.shift()
      }
    })

    proc.on("exit", (code, signal) => {
      this.proc = null
      const tail = this.stderrTail.slice(-5).join(" | ")
      const err = new Error(
        `agy acp exited (code=${code}, signal=${signal})${tail ? `: ${tail}` : ""}`,
      )
      for (const [, req] of this.pending) {
        clearTimeout(req.timer)
        req.reject(err)
      }
      this.pending.clear()
    })

    proc.on("error", (err) => {
      this.proc = null
      for (const [, req] of this.pending) {
        clearTimeout(req.timer)
        req.reject(err)
      }
      this.pending.clear()
    })
  }

  get alive(): boolean {
    return this.proc !== null && !this.disposed
  }

  setSessionHandlers(sessionId: string, handlers: AcpSessionHandlers): void {
    this.sessionHandlers.set(sessionId, handlers)
  }

  clearSessionHandlers(sessionId: string): void {
    this.sessionHandlers.delete(sessionId)
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk
    let idx = this.buffer.indexOf("\n")
    while (idx !== -1) {
      const line = this.buffer.slice(0, idx).trim()
      this.buffer = this.buffer.slice(idx + 1)
      if (line) this.handleLine(line)
      idx = this.buffer.indexOf("\n")
    }
  }

  private handleLine(line: string): void {
    let msg: any
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }

    // Response to our outgoing JSON-RPC request
    if (typeof msg.id === "number" && !msg.method) {
      const req = this.pending.get(msg.id)
      if (!req) return
      this.pending.delete(msg.id)
      clearTimeout(req.timer)
      if (msg.error) {
        req.reject(
          new Error(
            `ACP error (${msg.error.code ?? "unknown"}): ${msg.error.message ?? JSON.stringify(msg.error)}`,
          ),
        )
      } else {
        req.resolve(msg.result)
      }
      return
    }

    // Incoming notification from agy acp
    if (msg.method === "session/update" && msg.params) {
      const sessionId = String(msg.params.sessionId ?? "")
      const update = msg.params.update as AcpSessionUpdate | undefined
      if (update && sessionId) {
        this.sessionHandlers.get(sessionId)?.onUpdate?.(update)
      }
      return
    }

    // Incoming JSON-RPC request from agy acp (e.g. session/request_permission, elicitation/create)
    if (typeof msg.id !== "undefined" && typeof msg.method === "string") {
      void this.handleServerRequest(msg.id, msg.method, msg.params)
    }
  }

  private async handleServerRequest(id: unknown, method: string, params: any): Promise<void> {
    if (method === "session/request_permission") {
      const options: Array<{ optionId?: string; kind?: string }> = params?.options ?? []
      const preferred =
        options.find((o) => o.kind === "allow_once") ??
        options.find((o) => o.kind === "allow_always") ??
        options[0]
      if (preferred?.optionId) {
        this.sendRaw({
          jsonrpc: "2.0",
          id,
          result: { outcome: { outcome: "selected", optionId: preferred.optionId } },
        })
      } else {
        this.sendRaw({
          jsonrpc: "2.0",
          id,
          result: { outcome: { outcome: "cancelled" } },
        })
      }
      return
    }

    if (method === "elicitation/create") {
      const sessionId = String(params?.sessionId ?? "")
      const handler =
        (sessionId ? this.sessionHandlers.get(sessionId)?.onElicitation : undefined) ??
        (this.sessionHandlers.size === 1
          ? [...this.sessionHandlers.values()][0]?.onElicitation
          : undefined)
      let result: AcpElicitationResponse
      try {
        result = handler
          ? await handler((params ?? {}) as AcpElicitationRequestParams)
          : { action: "decline" }
      } catch {
        result = { action: "cancel" }
      }
      this.sendRaw({ jsonrpc: "2.0", id, result })
      return
    }

    this.sendRaw({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Unsupported client method: ${method}` },
    })
  }

  private sendRaw(payload: unknown): void {
    if (!this.proc?.stdin.writable) return
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`)
  }

  request(method: string, params: unknown, timeoutMs = 30_000): Promise<any> {
    if (!this.proc) this.start()
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`ACP request timed out: ${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.sendRaw({ jsonrpc: "2.0", id, method, params })
    })
  }

  notify(method: string, params: unknown): void {
    this.sendRaw({ jsonrpc: "2.0", method, params })
  }

  async initialize(): Promise<any> {
    return this.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: {
          elicitation: { form: {} },
        },
        clientInfo: { name: "opencode-agy-acp-local", version: "0.2.0" },
      },
      15_000,
    )
  }

  async authenticate(methodId = "oauth-personal"): Promise<void> {
    try {
      await this.request("authenticate", { methodId }, 15_000)
    } catch (err) {
      // Cached credentials often succeed without needing interactive auth.
      const message = err instanceof Error ? err.message : String(err)
      if (!/already|authenticated/i.test(message)) {
        // Let session/new surface real auth errors if credentials are missing.
      }
    }
  }

  async newSession(params: {
    readonly cwd: string
    readonly mcpServers?: readonly AcpMcpServerHttp[]
    readonly systemPromptAppend?: string
  }): Promise<any> {
    const payload: Record<string, unknown> = {
      cwd: params.cwd,
      mcpServers: params.mcpServers ? [...params.mcpServers] : [],
    }
    if (params.systemPromptAppend?.trim()) {
      payload._meta = {
        antigravity: {
          systemPrompt: {
            append: params.systemPromptAppend.trim(),
          },
        },
      }
    }
    return this.request("session/new", payload, 30_000)
  }

  async resumeSession(params: {
    readonly sessionId: string
    readonly cwd: string
    readonly mcpServers?: readonly AcpMcpServerHttp[]
    readonly systemPromptAppend?: string
  }): Promise<any> {
    const payload: Record<string, unknown> = {
      sessionId: params.sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers ? [...params.mcpServers] : [],
    }
    if (params.systemPromptAppend?.trim()) {
      payload._meta = {
        antigravity: {
          systemPrompt: {
            append: params.systemPromptAppend.trim(),
          },
        },
      }
    }
    return this.request("session/resume", payload, 25_000)
  }

  async setModel(sessionId: string, modelId: string): Promise<void> {
    await this.request("session/set_model", { sessionId, modelId }, 15_000)
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    await this.request("session/set_mode", { sessionId, modeId }, 15_000)
  }

  async prompt(
    sessionId: string,
    blocks: readonly AcpPromptBlock[],
    timeoutMs = 30 * 60_000,
  ): Promise<any> {
    return this.request("session/prompt", { sessionId, prompt: [...blocks] }, timeoutMs)
  }

  cancel(sessionId: string): void {
    this.notify("session/cancel", { sessionId })
  }

  async closeSession(sessionId: string): Promise<void> {
    if (!this.alive) return
    try {
      await this.request("session/close", { sessionId }, 5_000)
    } catch {}
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.sessionHandlers.clear()
    const proc = this.proc
    this.proc = null
    for (const [, req] of this.pending) {
      clearTimeout(req.timer)
      req.reject(new Error("ACP client disposed"))
    }
    this.pending.clear()
    if (!proc) return
    const pid = proc.pid
    const killGroup = (signal: NodeJS.Signals) => {
      if (pid && process.platform !== "win32") {
        try {
          process.kill(-pid, signal)
          return
        } catch {}
      }
      try {
        proc.kill(signal)
      } catch {}
    }
    killGroup("SIGTERM")
    setTimeout(() => killGroup("SIGKILL"), 1_500).unref()
  }
}

export async function discoverAcpModels(cwd: string): Promise<readonly AcpDiscoveredModel[]> {
  const client = new AcpClient(cwd)
  try {
    client.start()
    await client.initialize()
    const sess = await client.newSession({ cwd, mcpServers: [] })
    const catalog = buildModelCatalog(sess)
    if (sess?.sessionId) {
      await client.closeSession(String(sess.sessionId))
    }
    return catalog
  } catch (err) {
    console.warn("agy-acp: model discovery failed, using fallback catalog:", err)
    return FALLBACK_MODELS
  } finally {
    await client.dispose()
  }
}
