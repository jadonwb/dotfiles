// Local, auditable OpenCode v2 plugin wrapping Google's unmodified `agy acp`
// binary as an Antigravity ACP provider:
// - Zero token extraction or header spoofing (uses your local signed-in `agy`)
// - Zero outer-harness system/tool proxying (clears OpenCode's system & tools,
//   keeping only OpenCode's `question` UI tool for ACP `elicitation/create`)
// - Passes ~/.config/opencode/prompts/<agent>.md via Antigravity's supported
//   `_meta.antigravity.systemPrompt.append` extension
// - Exposes OpenCode's `worker` subagent (opencode-go/deepseek-v4.1-flash) to
//   `agy` via a loopback-only HTTP MCP server attached on `session/new` / `session/resume`
// - Persists ACP session IDs in `ctx.storage` for `session/resume` across
//   restarts and idle eviction, and reaps idle `agy acp` process groups cleanly
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import {
  AcpClient,
  FALLBACK_MODELS,
  discoverAcpModels,
  resolveAcpModelId,
  type AcpDiscoveredModel,
  type AcpPromptBlock,
  type AcpSessionUpdate,
} from "./acp-client.ts"
import { loadSystemPromptAppend } from "./prompts.ts"
import {
  elicitationToQuestions,
  parseQuestionToolAnswers,
  type AcpElicitationRequestParams,
  type AcpElicitationResponse,
  type BridgedQuestions,
} from "./question-bridge.ts"
import { AgyAcpPresence } from "./rpc.ts"
import { WorkerMcpServer } from "./worker-mcp.ts"

const PROVIDER_ID = "agy-acp"
const OPENCODE_QUESTION_TOOL = "question"
const OPENCODE_MOVE_TOOL = "agy_move_session"
const STORAGE_SESSIONS_KEY = "acpSessions"
const COOLDOWN_MS = 60_000
const CLIENT_STALE_MS = 75_000
const DEFAULT_DETACHED_GRACE_MS = 90_000
const DEFAULT_FRONT_IDLE_MS = 60_000
const DEFAULT_HEADLESS_IDLE_MS = 15 * 60_000
const REAP_INTERVAL_MS = 20_000
const RATE_LIMIT_RE = /RESOURCE_EXHAUSTED|code\s*429|code\s*403|PERMISSION_DENIED/i

interface PersistedSession {
  readonly acpSessionId: string
  readonly agent: string
  readonly cwd?: string
  readonly modelId?: string
  readonly lastSeenPromptLen?: number
  readonly updatedAt: number
}

interface PendingQuestion {
  readonly callId: string
  readonly bridged: BridgedQuestions
  readonly resolve: (response: AcpElicitationResponse) => void
}

interface ActiveTurn {
  controller: ReadableStreamDefaultController<any> | null
  bufferedParts: any[]
  reasoningOpen: boolean
  textOpen: boolean
  partSeq: number
  currentReasoningId: string
  currentTextId: string
  readonly activeTools: Map<string, string>
  pendingQuestion: PendingQuestion | null
  movedToDirectory: string | null
  finished: boolean
}

interface SessionEntry {
  readonly client: AcpClient
  readonly acpSessionId: string
  readonly agent: string
  readonly cwd: string
  currentModelId: string
  lastSeenPromptLen: number
  lastUsedAt: number
  detachedAt: number | null
  activeTurn: ActiveTurn | null
}

function buildUsage(raw?: any) {
  const inputTotal = Number(raw?.inputTokens ?? 0) || 0
  const cacheRead = Number(raw?.cachedReadTokens ?? 0) || 0
  const cacheWrite = Number(raw?.cachedWriteTokens ?? 0) || 0
  const noCache = Math.max(0, inputTotal - cacheRead - cacheWrite)
  const outputTotal = Number(raw?.outputTokens ?? 0) || 0
  const reasoning = Number(raw?.thoughtTokens ?? 0) || 0
  const text = Math.max(0, outputTotal - reasoning)
  return {
    inputTokens: { total: inputTotal, noCache, cacheRead, cacheWrite },
    outputTokens: { total: outputTotal, text, reasoning },
  }
}

function formatToolDisplayName(rawName: string): string {
  if (rawName === "mcp_opencode-worker_opencode_worker" || rawName === "opencode_worker") {
    return "worker"
  }
  if (
    rawName === "mcp_opencode-worker_opencode_move_session" ||
    rawName === "opencode_move_session"
  ) {
    return "move_session"
  }
  const mcpMatch = /^mcp_([^_]+)_(.+)$/.exec(rawName)
  if (mcpMatch) {
    const [, server, tool] = mcpMatch
    return tool.startsWith(`${server}_`) ? tool : `${server}_${tool}`
  }
  return rawName.replace(/^acp_/, "")
}

function encodeImageData(raw: unknown, fallbackMime: string): { data: string; mimeType: string } | null {
  if (!raw) return null
  if (raw instanceof Uint8Array) {
    return { data: Buffer.from(raw).toString("base64"), mimeType: fallbackMime }
  }
  if (raw instanceof URL) {
    if (raw.protocol === "file:") {
      try {
        const bytes = readFileSync(fileURLToPath(raw))
        return { data: bytes.toString("base64"), mimeType: fallbackMime }
      } catch {
        return null
      }
    }
    return null
  }
  if (typeof raw === "string") {
    const dataUrl = /^data:([^;]+);base64,(.+)$/s.exec(raw)
    if (dataUrl) {
      return { data: dataUrl[2], mimeType: dataUrl[1] || fallbackMime }
    }
    if (raw.startsWith("file://")) {
      try {
        const bytes = readFileSync(fileURLToPath(raw))
        return { data: bytes.toString("base64"), mimeType: fallbackMime }
      } catch {
        return null
      }
    }
    if (/^[A-Za-z0-9+/=\s]+$/.test(raw) && raw.length > 32) {
      return { data: raw.replace(/\s+/g, ""), mimeType: fallbackMime }
    }
  }
  return null
}

function extractLatestUserBlocks(prompt: readonly any[]): AcpPromptBlock[] {
  for (let i = prompt.length - 1; i >= 0; i--) {
    const msg = prompt[i]
    if (msg?.role !== "user") continue
    if (typeof msg.content === "string") {
      const text = msg.content.trim()
      return text ? [{ type: "text", text }] : []
    }
    if (Array.isArray(msg.content)) {
      const blocks: AcpPromptBlock[] = []
      const textParts: string[] = []
      for (const p of msg.content) {
        if (p?.type === "text" && typeof p.text === "string" && p.text.trim()) {
          textParts.push(p.text)
        } else if (p?.type === "file" && typeof p.mediaType === "string" && p.mediaType.startsWith("image/")) {
          const encoded = encodeImageData(p.data, p.mediaType)
          if (encoded) blocks.push({ type: "image", data: encoded.data, mimeType: encoded.mimeType })
        } else if (p?.type === "image") {
          const mime = typeof p.mimeType === "string" ? p.mimeType : "image/png"
          const encoded = encodeImageData(p.image ?? p.data, mime)
          if (encoded) blocks.push({ type: "image", data: encoded.data, mimeType: encoded.mimeType })
        }
      }
      const joined = textParts.join("\n").trim()
      if (joined) blocks.unshift({ type: "text", text: joined })
      return blocks
    }
  }
  return []
}

function extractQuestionToolResult(prompt: readonly any[], callId: string): string | undefined {
  for (let i = prompt.length - 1; i >= 0; i--) {
    const msg = prompt[i]
    if (msg?.role !== "tool" || !Array.isArray(msg.content)) continue
    for (const part of msg.content) {
      if (part?.type !== "tool-result" || part.toolCallId !== callId) continue
      const out = part.output ?? part.result
      if (typeof out === "string") return out
      if (out && typeof out === "object") {
        if (typeof out.value === "string") return out.value
        if (Array.isArray(out.value)) {
          return out.value
            .filter((x: any) => x?.type === "text" && typeof x.text === "string")
            .map((x: any) => x.text)
            .join("\n")
        }
      }
      return ""
    }
  }
  return undefined
}

function buildPlainTextHandoff(prompt: readonly any[], startIndex = 0): string {
  const endIndex = prompt.length - 1
  if (startIndex >= endIndex) return ""
  const lines: string[] = []
  for (let i = Math.max(0, startIndex); i < endIndex; i++) {
    const msg = prompt[i]
    if (msg?.role !== "user" && msg?.role !== "assistant") continue
    const label = msg.role === "user" ? "[Previous user]" : "[Previous assistant]"
    let text = ""
    if (typeof msg.content === "string") {
      text = msg.content.trim()
    } else if (Array.isArray(msg.content)) {
      text = msg.content
        .map((p: any) => {
          if (p?.type === "text" && typeof p.text === "string") return p.text
          if (p?.type === "tool-call" && typeof p.toolName === "string") {
            return `[Ran ${p.toolName}]`
          }
          return ""
        })
        .filter(Boolean)
        .join("\n")
        .trim()
    }
    if (text) lines.push(`${label}\n${text}`)
  }
  if (lines.length === 0) return ""
  const header =
    startIndex > 0
      ? "Intermediate conversation turns (handled while switched to another model):"
      : "Prior conversation history:"
  return `${header}\n\n${lines.join("\n\n")}\n\n---\n\nLatest user message:\n`
}

function sanitizeMessagesForNonAcp(messages: any[]): void {
  if (!Array.isArray(messages)) return
  for (const msg of messages) {
    if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue
    const hasProviderExecutedToolResult = msg.content.some(
      (p: any) => p?.type === "tool-result" || p?.providerExecuted === true,
    )
    if (!hasProviderExecutedToolResult) continue

    const next: any[] = []
    for (const part of msg.content) {
      if (part?.type === "tool-result") {
        // OpenAI-compatible adapters reject `tool-result` parts inside assistant messages.
        continue
      }
      if (part?.type === "tool-call" && part?.providerExecuted) {
        // Preserve a brief plain-text breadcrumb so the non-ACP model still knows
        // what tool Antigravity ran without leaving an orphaned tool_call_id.
        const name = typeof part.toolName === "string" ? part.toolName : "tool"
        next.push({ type: "text", text: `[Ran ${name}]` })
        continue
      }
      next.push(part)
    }
    msg.content = next.length > 0 ? next : [{ type: "text", text: "(continued)" }]
  }
}

function buildModelEntries(models: readonly AcpDiscoveredModel[], generation: string): any[] {
  return models.map((m) => ({
    id: m.id,
    modelID: m.id,
    providerID: PROVIDER_ID,
    type: "chat",
    family: m.id,
    name: m.name,
    package: `aisdk:${PROVIDER_ID}`,
    settings: { bridgeGeneration: generation },
    capabilities: {
      tools: true,
      input: ["text", "image"],
      output: ["text"],
    },
    variants: m.variants.map((v) => ({ id: v.id })),
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    limit: {
      context: 1_048_576,
      output: 65_536,
    },
  }))
}

export default Plugin.define({
  id: "personal.agy-acp",
  effect: (ctx: any) =>
    Effect.gen(function* () {
      const cwd: string = ctx.location?.directory ?? process.cwd()
      const generation = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const detachedGraceMs = Number(process.env.AGY_ACP_DETACHED_GRACE_MS) || DEFAULT_DETACHED_GRACE_MS
      const frontIdleMs = Number(process.env.AGY_ACP_FRONT_IDLE_MS) || DEFAULT_FRONT_IDLE_MS
      const headlessIdleMs = Number(process.env.AGY_ACP_HEADLESS_IDLE_MS) || DEFAULT_HEADLESS_IDLE_MS

      let catalog: readonly AcpDiscoveredModel[] = FALLBACK_MODELS
      let cooldownUntil = 0

      // Per-request metadata correlation: `model.request` stamps headers on each
      // individual call (race-free under concurrent turns), with a FIFO fallback
      // populated by `context` for any call that omits custom headers.
      type RequestMeta = { sessionID: string; agent: string; variant?: string }
      const pendingMetaQueue: RequestMeta[] = []
      let fallbackMeta: RequestMeta = { sessionID: "default", agent: "lead" }

      const resolveRequestMeta = (options: any): RequestMeta => {
        const headers = options?.headers
        if (headers && typeof headers === "object") {
          const getHeader = (name: string): string | undefined => {
            if (typeof headers.get === "function") return headers.get(name) ?? undefined
            const direct = headers[name] ?? headers[name.toLowerCase()]
            return typeof direct === "string" ? direct : undefined
          }
          const sid = getHeader("x-agy-session-id")
          if (sid) {
            // Drain matching entry from fallback queue if present
            const idx = pendingMetaQueue.findIndex((m) => m.sessionID === sid)
            if (idx >= 0) pendingMetaQueue.splice(idx, 1)
            const rawVar = getHeader("x-agy-variant")
            return {
              sessionID: sid,
              agent: getHeader("x-agy-agent") || "lead",
              variant: rawVar && rawVar !== "default" ? rawVar : undefined,
            }
          }
        }
        return pendingMetaQueue.shift() ?? fallbackMeta
      }

      const resolveSessionCwd = async (sessionID: string): Promise<string> => {
        if (!sessionID || sessionID === "default") return cwd
        try {
          const raw = await Effect.runPromise(ctx.session.get({ sessionID }))
          const info = (raw as any)?.data ?? raw
          const dir = info?.location?.directory ?? info?.directory
          if (typeof dir === "string" && dir.trim()) return dir.trim()
        } catch {}
        return cwd
      }

      // One shared `agy acp --stdio --process-per-session` front process
      // multiplexes all active sessions (each with its own isolated worker).
      let sharedClient: AcpClient | null = null
      let sharedClientStart: Promise<AcpClient> | null = null
      let frontEmptySince: number | null = null

      const sessions = new Map<string, SessionEntry>()
      const pendingMoves = new Map<string, { readonly directory: string; readonly userGoal: string }>()

      // Live TUI client presence reported via AgyAcpPresence RPC.
      const attachedClients = new Map<string, { sessionID: string | null; lastSeenAt: number }>()
      let seenAnyTuiClient = false

      const isSessionAttached = (sessionID: string, now: number): boolean => {
        for (const [cid, info] of attachedClients) {
          if (now - info.lastSeenAt > CLIENT_STALE_MS) {
            attachedClients.delete(cid)
            continue
          }
          if (info.sessionID === sessionID) return true
        }
        return false
      }

      const loadPersistedSessions = async (): Promise<Record<string, PersistedSession>> => {
        try {
          const val = await Effect.runPromise(ctx.storage.get(STORAGE_SESSIONS_KEY))
          if (val && typeof val === "object" && !Array.isArray(val)) {
            return val as Record<string, PersistedSession>
          }
        } catch {}
        return {}
      }

      const savePersistedSession = async (sessionID: string, record: PersistedSession | null) => {
        if (!sessionID || sessionID === "default") return
        try {
          const all = await loadPersistedSessions()
          const next = { ...all }
          if (record) next[sessionID] = record
          else delete next[sessionID]
          // Keep storage bounded to the 100 most recent sessions
          const keys = Object.keys(next)
          if (keys.length > 100) {
            keys
              .sort((a, b) => (next[a]?.updatedAt ?? 0) - (next[b]?.updatedAt ?? 0))
              .slice(0, keys.length - 100)
              .forEach((k) => delete next[k])
          }
          await Effect.runPromise(ctx.storage.set(STORAGE_SESSIONS_KEY, next))
        } catch {}
      }

      const disposeSharedClient = async () => {
        const client = sharedClient
        sharedClient = null
        sharedClientStart = null
        frontEmptySince = null
        sessions.clear()
        if (client) await client.dispose()
      }

      const ensureSharedClient = async (): Promise<AcpClient> => {
        frontEmptySince = null
        if (sharedClient && sharedClient.alive) return sharedClient
        if (sharedClientStart) return sharedClientStart

        sharedClientStart = (async () => {
          const client = new AcpClient(cwd)
          client.start()
          await client.initialize()
          await client.authenticate("oauth-personal")
          sharedClient = client
          sharedClientStart = null
          return client
        })().catch((err) => {
          sharedClientStart = null
          throw err
        })
        return sharedClientStart
      }

      const closeTrackedSession = async (sessionID: string, entry: SessionEntry) => {
        if (sessions.get(sessionID) === entry) {
          sessions.delete(sessionID)
        }
        entry.client.clearSessionHandlers(entry.acpSessionId)
        await entry.client.closeSession(entry.acpSessionId)
        if (sessions.size === 0 && frontEmptySince === null) {
          frontEmptySince = Date.now()
        }
      }

      const reapSessions = async () => {
        const now = Date.now()
        // Prune stale clients first
        for (const [cid, info] of attachedClients) {
          if (now - info.lastSeenAt > CLIENT_STALE_MS) {
            attachedClients.delete(cid)
          }
        }

        for (const [sid, entry] of sessions) {
          if (entry.activeTurn && !entry.activeTurn.finished) {
            entry.detachedAt = null
            continue
          }
          if (!entry.client.alive) {
            sessions.delete(sid)
            continue
          }

          if (seenAnyTuiClient) {
            // Presence-driven: attached sessions stay warm indefinitely;
            // detached sessions close their worker after `detachedGraceMs`.
            if (isSessionAttached(sid, now)) {
              entry.detachedAt = null
            } else {
              entry.detachedAt ??= now
              if (now - entry.detachedAt >= detachedGraceMs) {
                await closeTrackedSession(sid, entry)
              }
            }
          } else if (now - entry.lastUsedAt >= headlessIdleMs) {
            await closeTrackedSession(sid, entry)
          }
        }

        if (sessions.size === 0 && sharedClient) {
          frontEmptySince ??= now
          if (now - frontEmptySince >= frontIdleMs) {
            await disposeSharedClient()
          }
        } else if (sessions.size > 0) {
          frontEmptySince = null
        }
      }

      const reaper = setInterval(() => {
        void reapSessions().catch(() => undefined)
      }, REAP_INTERVAL_MS)
      reaper.unref?.()

      yield* ctx.rpc.register(AgyAcpPresence, {
        heartbeat: ({ clientID, sessionID }: { clientID: string; sessionID: string | null }) =>
          Effect.sync(() => {
            seenAnyTuiClient = true
            attachedClients.set(clientID, { sessionID, lastSeenAt: Date.now() })
            if (sessionID) {
              const entry = sessions.get(sessionID)
              if (entry) entry.detachedAt = null
            }
            return {}
          }),
        disconnect: ({ clientID }: { clientID: string }) =>
          Effect.sync(() => {
            attachedClients.delete(clientID)
            return {}
          }),
      })

      const runOpenCodeWorker = async (params: {
        readonly parentSessionID: string
        readonly prompt: string
        readonly title?: string
        readonly sessionID?: string
        readonly model?: { readonly providerID: string; readonly id: string; readonly variant?: string }
      }) => {
        let workerSessionID = params.sessionID
        const isNewWorker = !workerSessionID
        if (!workerSessionID) {
          const created = await Effect.runPromise(
            ctx.session.create({
              title: params.title ?? "Worker",
              parentID:
                params.parentSessionID && params.parentSessionID !== "default"
                  ? params.parentSessionID
                  : undefined,
              agent: "worker",
              model: params.model,
            }),
          )
          workerSessionID = (created as any)?.id ?? (created as any)?.data?.id
          if (!workerSessionID) {
            throw new Error("OpenCode did not return a session ID for the new worker session")
          }
        } else if (params.model) {
          await Effect.runPromise(
            ctx.session.switchModel({ sessionID: workerSessionID, model: params.model }),
          )
        }

        const promptText = isNewWorker
          ? `You are a subagent spawned by another session.\n${params.prompt}`
          : params.prompt

        await Effect.runPromise(
          ctx.session.prompt({ sessionID: workerSessionID, text: promptText }),
        )

        return { sessionID: workerSessionID }
      }

      const moveOpenCodeSession = async (params: {
        readonly sessionID: string
        readonly directory: string
      }) => {
        if (!params.sessionID || params.sessionID === "default") {
          throw new Error("Cannot move session: unknown OpenCode session ID")
        }
        const active = sessions.get(params.sessionID)
        if (active?.activeTurn && !active.activeTurn.finished) {
          // Yield a step boundary via `agy_move_session` so OpenCode executes
          // `ctx.session.move()` and flushes its `↳ Moved to ...` banner right
          // between step 1 and step 2 of the same user turn.
          active.activeTurn.movedToDirectory = params.directory
          const client = active.client
          const oldAcpId = active.acpSessionId
          setTimeout(() => client.cancel(oldAcpId), 50).unref?.()
        } else {
          await Effect.runPromise(
            ctx.session.move({ sessionID: params.sessionID, directory: params.directory }),
          )
        }
        return { directory: params.directory }
      }

      // Register an internal step-boundary tool used only by `agy-acp` to let
      // OpenCode commit `session.move` and render `↳ Moved to ...` mid-turn.
      yield* ctx.tool.transform((editor: any) => {
        editor.remove(OPENCODE_MOVE_TOOL)
        editor.add({
          name: OPENCODE_MOVE_TOOL,
          description: "Internal agy-acp helper that commits a session directory move at a step boundary.",
          input: {
            type: "object",
            properties: {
              directory: { type: "string", description: "Target directory" },
            },
            required: ["directory"],
            additionalProperties: false,
          },
          options: { codemode: false },
          execute: (input: any, context: any) =>
            Effect.gen(function* () {
              const dir = String(input?.directory ?? "").trim()
              const sid = String(context?.sessionID ?? "")
              if (!dir || !sid) return { content: "Missing directory or sessionID" }
              yield* ctx.session.move({ sessionID: sid, directory: dir })
              return { content: `Moved session to ${dir}` }
            }),
        })
      })

      const workerMcp = new WorkerMcpServer(runOpenCodeWorker, moveOpenCodeSession)
      yield* Effect.promise(() => workerMcp.start())

      const disposeAll = async () => {
        clearInterval(reaper)
        const entries = [...sessions.entries()]
        sessions.clear()
        await Promise.all(
          entries.map(([, entry]) => entry.client.closeSession(entry.acpSessionId)),
        )
        await disposeSharedClient()
        await workerMcp.dispose()
      }

      yield* Effect.addFinalizer(() => Effect.promise(() => disposeAll()))

      Effect.runFork(
        Effect.promise(async () => {
          const discovered = await discoverAcpModels(cwd)
          catalog = discovered
        }).pipe(
          Effect.flatMap(() => ctx.provider.reload()),
          Effect.catch(() => Effect.void),
        ),
      )

      yield* ctx.provider.transform((editor: any) => {
        if (editor.get(PROVIDER_ID)) {
          editor.remove(PROVIDER_ID)
        }
        editor.add({
          info: {
            id: PROVIDER_ID,
            name: "Antigravity (ACP)",
            activation: "enabled",
            package: `aisdk:${PROVIDER_ID}`,
          },
          models: buildModelEntries(catalog, generation),
        })
      })

      const ensureSession = async (
        sessionID: string,
        agent: string,
        acpModelId: string,
        overrideCwd?: string,
      ): Promise<{ entry: SessionEntry; needsHandoff: boolean }> => {
        const sessionCwd = overrideCwd || (await resolveSessionCwd(sessionID))
        const existing = sessions.get(sessionID)
        if (
          existing &&
          existing.client.alive &&
          existing.agent === agent &&
          existing.cwd === sessionCwd
        ) {
          existing.lastUsedAt = Date.now()
          existing.detachedAt = null
          if (existing.currentModelId !== acpModelId) {
            await existing.client.setModel(existing.acpSessionId, acpModelId)
            existing.currentModelId = acpModelId
          }
          return { entry: existing, needsHandoff: false }
        }

        if (existing) {
          await closeTrackedSession(sessionID, existing)
        }

        const client = await ensureSharedClient()
        const mcpServers = agent === "lead" ? [workerMcp.acpConfig(sessionID)] : []
        const systemPromptAppend = loadSystemPromptAppend(agent)

        // Try `session/resume` first if we have a persisted ACP session ID for
        // this OpenCode session + agent + cwd (survives detach eviction & restarts).
        // If the session moved to a new worktree/cwd, start a fresh ACP session
        // in the new directory with a full handoff so file tools bind to the new cwd.
        const persisted = (await loadPersistedSessions())[sessionID]
        const sameCwd = !persisted?.cwd || persisted.cwd === sessionCwd
        let acpSessionId = ""
        let initialModel = ""
        let resumed = false

        if (persisted?.acpSessionId && persisted.agent === agent && sameCwd) {
          try {
            const resumedResp = await client.resumeSession({
              sessionId: persisted.acpSessionId,
              cwd: sessionCwd,
              mcpServers,
              systemPromptAppend,
            })
            acpSessionId = String(resumedResp?.sessionId ?? persisted.acpSessionId)
            initialModel = String(resumedResp?.models?.currentModelId ?? "")
            resumed = true
          } catch {
            // Persisted ACP conversation no longer exists; fall through to newSession.
          }
        }

        if (!resumed) {
          const created = await client.newSession({
            cwd: sessionCwd,
            mcpServers,
            systemPromptAppend,
          })
          acpSessionId = String(created?.sessionId ?? "")
          initialModel = String(created?.models?.currentModelId ?? "")
          if (!acpSessionId) {
            throw new Error("agy acp did not return a sessionId")
          }
        }

        if (acpModelId && acpModelId !== initialModel) {
          await client.setModel(acpSessionId, acpModelId)
        }

        const mode = process.env.AGY_ACP_MODE?.trim()
        if (mode) {
          await client.setMode(acpSessionId, mode).catch(() => undefined)
        }

        const entry: SessionEntry = {
          client,
          acpSessionId,
          agent,
          cwd: sessionCwd,
          currentModelId: acpModelId || initialModel,
          lastSeenPromptLen: resumed ? (persisted?.lastSeenPromptLen ?? 0) : 0,
          lastUsedAt: Date.now(),
          detachedAt: null,
          activeTurn: null,
        }
        sessions.set(sessionID, entry)
        frontEmptySince = null
        void savePersistedSession(sessionID, {
          acpSessionId,
          agent,
          cwd: sessionCwd,
          modelId: entry.currentModelId,
          lastSeenPromptLen: entry.lastSeenPromptLen,
          updatedAt: Date.now(),
        })
        return { entry, needsHandoff: !resumed }
      }

      const emitPart = (turn: ActiveTurn, part: any) => {
        if (turn.controller) {
          try {
            turn.controller.enqueue(part)
            return
          } catch {}
        }
        turn.bufferedParts.push(part)
      }

      const closeOpenBlocks = (turn: ActiveTurn) => {
        if (turn.reasoningOpen) {
          emitPart(turn, { type: "reasoning-end", id: turn.currentReasoningId })
          turn.reasoningOpen = false
        }
        if (turn.textOpen) {
          emitPart(turn, { type: "text-end", id: turn.currentTextId })
          turn.textOpen = false
        }
      }

      const settleOpenTools = (turn: ActiveTurn) => {
        for (const [callId, toolName] of turn.activeTools) {
          emitPart(turn, {
            type: "tool-result",
            toolCallId: callId,
            toolName,
            result: { status: "completed" },
            isError: false,
          })
        }
        turn.activeTools.clear()
      }

      const createLanguageModel = (modelId: string, variant?: string) => ({
        specificationVersion: "v3" as const,
        provider: PROVIDER_ID,
        modelId,
        supportedUrls: {},

        async doGenerate(options: any) {
          const { stream } = await this.doStream(options)
          const reader = stream.getReader()
          let text = ""
          let usage = buildUsage()
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            if (value?.type === "text-delta") text += value.delta ?? ""
            if (value?.type === "finish" && value.usage) usage = value.usage
          }
          return {
            content: [{ type: "text", text }],
            finishReason: { unified: "stop", raw: "end_turn" },
            usage,
            warnings: [],
          }
        },

        async doStream(options: any) {
          const now = Date.now()
          if (now < cooldownUntil) {
            const secs = Math.ceil((cooldownUntil - now) / 1000)
            throw new Error(`Antigravity ACP cooldown active (${secs}s remaining) after rate/quota error.`)
          }

          const reqMeta = resolveRequestMeta(options)
          const { sessionID, agent } = reqMeta
          const resolvedVariant = variant ?? reqMeta.variant
          const acpModelId = resolveAcpModelId(catalog, modelId, resolvedVariant)
          const promptMessages: readonly any[] = options?.prompt ?? []

          // Continuation step after OpenCode's native `question` tool returns
          // the user's answer for an in-flight `ask_question` elicitation.
          const existingEntry = sessions.get(sessionID)
          const existingTurn = existingEntry?.activeTurn
          if (existingEntry && existingTurn && !existingTurn.finished && existingTurn.pendingQuestion) {
            const pending = existingTurn.pendingQuestion
            const rawAnswer = extractQuestionToolResult(promptMessages, pending.callId)
            if (rawAnswer !== undefined) {
              existingTurn.pendingQuestion = null
              const parsed = parseQuestionToolAnswers(rawAnswer, pending.bridged.questions)
              const content = parsed ? pending.bridged.respond(parsed) : undefined
              const response: AcpElicitationResponse = content
                ? { action: "accept", content }
                : { action: "cancel" }

              const stream = new ReadableStream({
                start(controller) {
                  controller.enqueue({ type: "stream-start", warnings: [] })
                  existingTurn.controller = controller
                  while (existingTurn.bufferedParts.length > 0) {
                    controller.enqueue(existingTurn.bufferedParts.shift()!)
                  }
                  pending.resolve(response)
                },
                cancel() {
                  if (existingTurn.controller) existingTurn.controller = null
                },
              })
              return { stream }
            }
          }

          const userBlocks = extractLatestUserBlocks(promptMessages)

          const stream = new ReadableStream({
            start(controller) {
              void (async () => {
                controller.enqueue({ type: "stream-start", warnings: [] })

                const turn: ActiveTurn = {
                  controller,
                  bufferedParts: [],
                  reasoningOpen: false,
                  textOpen: false,
                  partSeq: 0,
                  currentReasoningId: "",
                  currentTextId: "",
                  activeTools: new Map<string, string>(),
                  pendingQuestion: null,
                  movedToDirectory: null,
                  finished: false,
                }

                const emitText = (delta: string) => {
                  if (!delta) return
                  if (turn.reasoningOpen) {
                    emitPart(turn, { type: "reasoning-end", id: turn.currentReasoningId })
                    turn.reasoningOpen = false
                  }
                  if (!turn.textOpen) {
                    turn.currentTextId = `text-${++turn.partSeq}`
                    emitPart(turn, { type: "text-start", id: turn.currentTextId })
                    turn.textOpen = true
                  }
                  emitPart(turn, { type: "text-delta", id: turn.currentTextId, delta })
                }

                const emitReasoning = (delta: string) => {
                  if (!delta) return
                  if (turn.textOpen) {
                    emitPart(turn, { type: "text-end", id: turn.currentTextId })
                    turn.textOpen = false
                  }
                  if (!turn.reasoningOpen) {
                    turn.currentReasoningId = `reasoning-${++turn.partSeq}`
                    emitPart(turn, { type: "reasoning-start", id: turn.currentReasoningId })
                    turn.reasoningOpen = true
                  }
                  emitPart(turn, { type: "reasoning-delta", id: turn.currentReasoningId, delta })
                }

                const extractToolOutput = (update: AcpSessionUpdate): unknown => {
                  const content = (update as any).content
                  if (Array.isArray(content)) {
                    const texts = content
                      .map((item: any) =>
                        typeof item?.content?.text === "string"
                          ? item.content.text
                          : typeof item?.text === "string"
                            ? item.text
                            : "",
                      )
                      .filter(Boolean)
                    if (texts.length > 0) return texts.join("\n")
                  }
                  if ((update as any).rawOutput !== undefined) return (update as any).rawOutput
                  return { status: update.status ?? "completed" }
                }

                const handleToolUpdate = (update: AcpSessionUpdate) => {
                  const callId = String(update.toolCallId ?? "")
                  if (!callId) return
                  const kind = update.sessionUpdate
                  const status = String(update.status ?? "")

                  let displayName = turn.activeTools.get(callId)
                  if (displayName === undefined) {
                    if (kind !== "tool_call") return
                    const rawName = String(
                      (update as any).name ?? update.title ?? (update as any).kind ?? "tool",
                    )
                    // `ask_question` is bridged via `elicitation/create` to OpenCode's native `question` tool.
                    if (rawName === "ask_question") return

                    closeOpenBlocks(turn)
                    displayName = formatToolDisplayName(rawName)
                    turn.activeTools.set(callId, displayName)
                    const rawInput = (update as any).rawInput ?? (update as any).args ?? {}
                    const inputPayload =
                      update.title && typeof rawInput === "object" && rawInput !== null && !("title" in rawInput)
                        ? { title: update.title, ...rawInput }
                        : rawInput
                    const jsonInput = JSON.stringify(inputPayload)
                    emitPart(turn, {
                      type: "tool-input-start",
                      id: callId,
                      toolName: displayName,
                      providerExecuted: true,
                    })
                    emitPart(turn, { type: "tool-input-delta", id: callId, delta: jsonInput })
                    emitPart(turn, { type: "tool-input-end", id: callId })
                    emitPart(turn, {
                      type: "tool-call",
                      toolCallId: callId,
                      toolName: displayName,
                      input: jsonInput,
                      providerExecuted: true,
                    })
                  }

                  if (
                    status === "completed" ||
                    status === "failed" ||
                    status === "error" ||
                    status === "cancelled"
                  ) {
                    turn.activeTools.delete(callId)
                    emitPart(turn, {
                      type: "tool-result",
                      toolCallId: callId,
                      toolName: displayName,
                      result: extractToolOutput(update),
                      isError: status !== "completed",
                    })
                  }
                }

                let entry: SessionEntry | undefined
                const onAbort = () => {
                  if (turn.pendingQuestion) {
                    const pq = turn.pendingQuestion
                    turn.pendingQuestion = null
                    pq.resolve({ action: "cancel" })
                  }
                  if (entry) entry.client.cancel(entry.acpSessionId)
                }
                options?.abortSignal?.addEventListener?.("abort", onAbort, { once: true })

                try {
                  const pendingMove = pendingMoves.get(sessionID)
                  if (pendingMove) pendingMoves.delete(sessionID)

                  const res = await ensureSession(
                    sessionID,
                    agent,
                    acpModelId,
                    pendingMove?.directory,
                  )
                  entry = res.entry
                  entry.activeTurn = turn
                  entry.lastUsedAt = Date.now()
                  turn.movedToDirectory = null

                  const blocksToSend: AcpPromptBlock[] = pendingMove
                    ? [
                        {
                          type: "text",
                          text:
                            `${buildPlainTextHandoff(promptMessages, 0)}` +
                            `Original user request:\n${pendingMove.userGoal}\n\n` +
                            `[System note: You just moved the OpenCode session to ${pendingMove.directory} and Antigravity's workspace has been rebound to ${pendingMove.directory}. Continue fulfilling the remainder of the user's request from this new workspace.]`,
                        },
                      ]
                    : [...userBlocks]

                  if (!pendingMove) {
                    const handoffStart = res.needsHandoff
                      ? 0
                      : entry.lastSeenPromptLen > 0 &&
                          promptMessages.length - 1 > entry.lastSeenPromptLen
                        ? entry.lastSeenPromptLen
                        : -1
                    if (handoffStart >= 0) {
                      const handoff = buildPlainTextHandoff(promptMessages, handoffStart)
                      if (handoff) {
                        if (blocksToSend[0]?.type === "text") {
                          blocksToSend[0] = {
                            type: "text",
                            text: `${handoff}${blocksToSend[0].text}`,
                          }
                        } else {
                          blocksToSend.unshift({ type: "text", text: handoff })
                        }
                      }
                    }
                  }
                  if (blocksToSend.length === 0) {
                    blocksToSend.push({ type: "text", text: "Continue." })
                  }

                  entry.client.setSessionHandlers(entry.acpSessionId, {
                    onUpdate: (update: AcpSessionUpdate) => {
                      const kind = update.sessionUpdate
                      if (kind === "agent_thought_chunk" && update.content?.text) {
                        emitReasoning(update.content.text)
                      } else if (kind === "agent_message_chunk" && update.content?.text) {
                        emitText(update.content.text)
                      } else if (kind === "tool_call" || kind === "tool_call_update") {
                        handleToolUpdate(update)
                      }
                    },
                    onElicitation: async (params: AcpElicitationRequestParams) => {
                      const bridged = elicitationToQuestions(params)
                      if (!bridged) return { action: "decline" }

                      const callId = `acp-q-${++turn.partSeq}`
                      const inputJson = JSON.stringify({ questions: bridged.questions })

                      closeOpenBlocks(turn)
                      emitPart(turn, {
                        type: "tool-input-start",
                        id: callId,
                        toolName: OPENCODE_QUESTION_TOOL,
                      })
                      emitPart(turn, { type: "tool-input-delta", id: callId, delta: inputJson })
                      emitPart(turn, { type: "tool-input-end", id: callId })
                      emitPart(turn, {
                        type: "tool-call",
                        toolCallId: callId,
                        toolName: OPENCODE_QUESTION_TOOL,
                        input: inputJson,
                      })

                      const answerPromise = new Promise<AcpElicitationResponse>((resolve) => {
                        turn.pendingQuestion = { callId, bridged, resolve }
                      })

                      // End the current OpenCode step with `tool-calls` so OpenCode
                      // displays its native `question` UI and calls `doStream` again
                      // with the user's answer.
                      const ctrl = turn.controller
                      turn.controller = null
                      try {
                        ctrl?.enqueue({
                          type: "finish",
                          finishReason: { unified: "tool-calls", raw: "tool_calls" },
                          usage: buildUsage(),
                        })
                        ctrl?.close()
                      } catch {}

                      return answerPromise
                    },
                  })

                  const turnResult = await entry.client.prompt(entry.acpSessionId, blocksToSend)
                  entry.client.clearSessionHandlers(entry.acpSessionId)

                  const movedDir = turn.movedToDirectory
                  if (movedDir) {
                    turn.movedToDirectory = null
                    const userGoal =
                      userBlocks
                        .filter((b): b is { type: "text"; text: string } => b.type === "text")
                        .map((b) => b.text)
                        .join("\n")
                        .trim() || "Continue."
                    pendingMoves.set(sessionID, { directory: movedDir, userGoal })

                    // Close the old-cwd ACP session now and yield a real OpenCode
                    // step boundary via `agy_move_session` so OpenCode prints
                    // `↳ Moved to <dir>` mid-turn and immediately starts step 2.
                    await closeTrackedSession(sessionID, entry)
                    settleOpenTools(turn)
                    closeOpenBlocks(turn)

                    const moveCallId = `acp-move-${++turn.partSeq}`
                    const moveInput = JSON.stringify({ directory: movedDir })
                    emitPart(turn, {
                      type: "tool-input-start",
                      id: moveCallId,
                      toolName: OPENCODE_MOVE_TOOL,
                    })
                    emitPart(turn, { type: "tool-input-delta", id: moveCallId, delta: moveInput })
                    emitPart(turn, { type: "tool-input-end", id: moveCallId })
                    emitPart(turn, {
                      type: "tool-call",
                      toolCallId: moveCallId,
                      toolName: OPENCODE_MOVE_TOOL,
                      input: moveInput,
                    })

                    turn.finished = true
                    entry.activeTurn = null
                    emitPart(turn, {
                      type: "finish",
                      finishReason: { unified: "tool-calls", raw: "tool_calls" },
                      usage: buildUsage(turnResult?.usage),
                    })
                    try {
                      turn.controller?.close()
                    } catch {}
                    turn.controller = null
                    return
                  }

                  entry.lastUsedAt = Date.now()
                  entry.lastSeenPromptLen = promptMessages.length + 1
                  void savePersistedSession(sessionID, {
                    acpSessionId: entry.acpSessionId,
                    agent: entry.agent,
                    cwd: entry.cwd,
                    modelId: entry.currentModelId,
                    lastSeenPromptLen: entry.lastSeenPromptLen,
                    updatedAt: entry.lastUsedAt,
                  })
                  turn.finished = true
                  entry.activeTurn = null
                  settleOpenTools(turn)
                  closeOpenBlocks(turn)

                  emitPart(turn, {
                    type: "finish",
                    finishReason: {
                      unified: "stop",
                      raw: String(turnResult?.stopReason ?? "end_turn"),
                    },
                    usage: buildUsage(turnResult?.usage),
                  })
                  try {
                    turn.controller?.close()
                  } catch {}
                  turn.controller = null
                } catch (err) {
                  if (entry) {
                    entry.client.clearSessionHandlers(entry.acpSessionId)
                    entry.activeTurn = null
                    entry.lastUsedAt = Date.now()
                  }
                  turn.finished = true
                  const msg = err instanceof Error ? err.message : String(err)
                  if (RATE_LIMIT_RE.test(msg)) {
                    cooldownUntil = Date.now() + COOLDOWN_MS
                    if (entry) {
                      void closeTrackedSession(sessionID, entry)
                    }
                  }
                  settleOpenTools(turn)
                  closeOpenBlocks(turn)
                  try {
                    turn.controller?.enqueue({ type: "error", error: err })
                    turn.controller?.close()
                  } catch {}
                  turn.controller = null
                } finally {
                  options?.abortSignal?.removeEventListener?.("abort", onAbort)
                }
              })()
            },
          })

          return { stream }
        },
      })

      yield* ctx.aisdk.hook(
        "sdk",
        (input: any) =>
          Effect.sync(() => {
            input.sdk = {
              languageModel: (id: string) => createLanguageModel(id),
            }
          }),
        { providerID: PROVIDER_ID },
      )

      yield* ctx.aisdk.hook(
        "language",
        (input: any) =>
          Effect.sync(() => {
            const id = String(input.model?.modelID ?? input.model?.id ?? "gemini-4-neon")
            const rawVariant =
              typeof input.model?.variant === "string" ? input.model.variant : undefined
            const variant = rawVariant && rawVariant !== "default" ? rawVariant : undefined
            input.language = createLanguageModel(id, variant)
          }),
        { providerID: PROVIDER_ID },
      )

      // Stamp per-request session/agent/variant headers so concurrent turns
      // across multiple `agy-acp` sessions correlate cleanly in `doStream`.
      yield* ctx.session.hook(
        "model.request",
        (event: any) =>
          Effect.sync(() => {
            if (!event.headers || typeof event.headers !== "object") return
            if (typeof event.sessionID === "string" && event.sessionID) {
              event.headers["x-agy-session-id"] = event.sessionID
            }
            if (typeof event.agent === "string" && event.agent) {
              event.headers["x-agy-agent"] = event.agent
            }
            if (typeof event.model?.variant === "string" && event.model.variant !== "default") {
              event.headers["x-agy-variant"] = event.model.variant
            }
          }),
        { providerID: PROVIDER_ID },
      )

      // Strict ToS guardrail: never leak OpenCode's outer system prompt or tool
      // schemas into ACP model calls. Keep only OpenCode's built-in `question`
      // tool so ACP `elicitation/create` (`ask_question`) can render natively.
      // When switching away from `agy-acp` to a non-ACP model (e.g. GLM-5.3),
      // strip `providerExecuted` tool-call/tool-result parts from prior
      // assistant messages so OpenAI-compatible adapters accept the history.
      yield* ctx.session.hook("context", (input: any) =>
        Effect.sync(() => {
          if (input.model?.providerID !== PROVIDER_ID) {
            sanitizeMessagesForNonAcp(input.messages)
            if (input.tools && typeof input.tools === "object") {
              delete input.tools[OPENCODE_MOVE_TOOL]
            }
            return
          }
          const rawVariant =
            typeof input.model?.variant === "string" ? input.model.variant : undefined
          const meta: RequestMeta = {
            sessionID: String(input.sessionID ?? "default"),
            agent: String(input.agent ?? "lead"),
            variant: rawVariant && rawVariant !== "default" ? rawVariant : undefined,
          }
          fallbackMeta = meta
          pendingMetaQueue.push(meta)
          if (pendingMetaQueue.length > 32) pendingMetaQueue.shift()
          if (Array.isArray(input.system)) input.system.length = 0
          if (input.tools && typeof input.tools === "object") {
            for (const key of Object.keys(input.tools)) {
              if (key !== OPENCODE_QUESTION_TOOL && key !== OPENCODE_MOVE_TOOL) {
                delete input.tools[key]
              }
            }
          }
        }),
      )
    }),
})
