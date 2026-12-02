// Local, auditable OpenCode v2 plugin wrapping Google's unmodified `agy acp`
// binary as an Antigravity ACP provider:
// - Zero token extraction or header spoofing (uses your local signed-in `agy`)
// - Zero outer-harness system/tool proxying (clears OpenCode's system & tools)
// - Passes ~/.config/opencode/prompts/<agent>.md via Antigravity's supported
//   `_meta.antigravity.systemPrompt.append` extension
// - Exposes OpenCode's `worker` subagent (opencode-go/deepseek-v4.1-flash) to
//   `agy` via a loopback-only HTTP MCP server attached on `session/new`
import { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import {
  AcpClient,
  FALLBACK_MODELS,
  discoverAcpModels,
  resolveAcpModelId,
  type AcpDiscoveredModel,
  type AcpSessionUpdate,
} from "./acp-client.ts"
import { loadSystemPromptAppend } from "./prompts.ts"
import { WorkerMcpServer } from "./worker-mcp.ts"

const PROVIDER_ID = "agy-acp"
const COOLDOWN_MS = 60_000
const RATE_LIMIT_RE = /RESOURCE_EXHAUSTED|code\s*429|code\s*403|PERMISSION_DENIED/i

interface SessionEntry {
  readonly client: AcpClient
  readonly acpSessionId: string
  readonly agent: string
  currentModelId: string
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
  const mcpMatch = /^mcp_([^_]+)_(.+)$/.exec(rawName)
  if (mcpMatch) {
    const [, server, tool] = mcpMatch
    return tool.startsWith(`${server}_`) ? tool : `${server}_${tool}`
  }
  return rawName.replace(/^acp_/, "")
}

function extractLatestUserText(prompt: readonly any[]): string {
  for (let i = prompt.length - 1; i >= 0; i--) {
    const msg = prompt[i]
    if (msg?.role !== "user") continue
    if (typeof msg.content === "string") return msg.content.trim()
    if (Array.isArray(msg.content)) {
      const parts = msg.content
        .filter((p: any) => p?.type === "text" && typeof p.text === "string")
        .map((p: any) => p.text)
        .join("\n")
        .trim()
      if (parts) return parts
    }
  }
  return ""
}

function buildPlainTextHandoff(prompt: readonly any[], maxChars = 12_000): string {
  const lines: string[] = []
  for (let i = 0; i < prompt.length - 1; i++) {
    const msg = prompt[i]
    if (msg?.role !== "user" && msg?.role !== "assistant") continue
    const label = msg.role === "user" ? "[Previous user]" : "[Previous assistant]"
    let text = ""
    if (typeof msg.content === "string") {
      text = msg.content.trim()
    } else if (Array.isArray(msg.content)) {
      text = msg.content
        .filter((p: any) => p?.type === "text" && typeof p.text === "string")
        .map((p: any) => p.text)
        .join("\n")
        .trim()
    }
    if (text) lines.push(`${label}\n${text}`)
  }
  if (lines.length === 0) return ""
  const combined = lines.join("\n\n")
  const trimmed = combined.length > maxChars ? combined.slice(-maxChars) : combined
  return `Prior conversation summary (plain text):\n\n${trimmed}\n\n---\n\nLatest user message:\n`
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

      let catalog: readonly AcpDiscoveredModel[] = FALLBACK_MODELS
      let cooldownUntil = 0

      // Track active OpenCode session metadata from the `context` hook so
      // `doStream` knows which OpenCode session & agent is calling.
      let lastRequestMeta: { sessionID: string; agent: string; variant?: string } = {
        sessionID: "default",
        agent: "lead",
      }
      const sessions = new Map<string, SessionEntry>()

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

      const workerMcp = new WorkerMcpServer(runOpenCodeWorker)
      yield* Effect.promise(() => workerMcp.start())

      const disposeAll = async () => {
        for (const [, entry] of sessions) {
          await entry.client.closeSession(entry.acpSessionId)
          await entry.client.dispose()
        }
        sessions.clear()
        await workerMcp.dispose()
      }

      yield* Effect.addFinalizer(() => Effect.promise(() => disposeAll()))

      // Discover live models in the background and refresh the provider catalog.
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
      ): Promise<{ entry: SessionEntry; isNew: boolean }> => {
        const existing = sessions.get(sessionID)
        if (existing && existing.client.alive && existing.agent === agent) {
          if (existing.currentModelId !== acpModelId) {
            await existing.client.setModel(existing.acpSessionId, acpModelId)
            existing.currentModelId = acpModelId
          }
          return { entry: existing, isNew: false }
        }

        if (existing) {
          sessions.delete(sessionID)
          await existing.client.dispose()
        }

        const client = new AcpClient(cwd)
        client.start()
        await client.initialize()
        await client.authenticate("oauth-personal")

        const mcpServers = agent === "lead" ? [workerMcp.acpConfig(sessionID)] : []
        const systemPromptAppend = loadSystemPromptAppend(agent)
        const created = await client.newSession({
          cwd,
          mcpServers,
          systemPromptAppend,
        })

        const acpSessionId = String(created?.sessionId ?? "")
        if (!acpSessionId) {
          await client.dispose()
          throw new Error("agy acp did not return a sessionId")
        }

        const initialModel = String(created?.models?.currentModelId ?? "")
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
          currentModelId: acpModelId || initialModel,
        }
        sessions.set(sessionID, entry)
        return { entry, isNew: true }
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

          const { sessionID, agent } = lastRequestMeta
          const resolvedVariant = variant ?? lastRequestMeta.variant
          const acpModelId = resolveAcpModelId(catalog, modelId, resolvedVariant)
          const promptMessages: readonly any[] = options?.prompt ?? []
          const latestUser = extractLatestUserText(promptMessages)

          const stream = new ReadableStream({
            start(controller) {
              void (async () => {
                controller.enqueue({ type: "stream-start", warnings: [] })

                let reasoningOpen = false
                let textOpen = false
                let partSeq = 0
                let currentReasoningId = ""
                let currentTextId = ""
                const activeTools = new Map<string, string>()

                const closeReasoning = () => {
                  if (!reasoningOpen) return
                  controller.enqueue({ type: "reasoning-end", id: currentReasoningId })
                  reasoningOpen = false
                }
                const closeText = () => {
                  if (!textOpen) return
                  controller.enqueue({ type: "text-end", id: currentTextId })
                  textOpen = false
                }
                const emitText = (delta: string) => {
                  if (!delta) return
                  closeReasoning()
                  if (!textOpen) {
                    currentTextId = `text-${++partSeq}`
                    controller.enqueue({ type: "text-start", id: currentTextId })
                    textOpen = true
                  }
                  controller.enqueue({ type: "text-delta", id: currentTextId, delta })
                }
                const emitReasoning = (delta: string) => {
                  if (!delta) return
                  closeText()
                  if (!reasoningOpen) {
                    currentReasoningId = `reasoning-${++partSeq}`
                    controller.enqueue({ type: "reasoning-start", id: currentReasoningId })
                    reasoningOpen = true
                  }
                  controller.enqueue({ type: "reasoning-delta", id: currentReasoningId, delta })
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

                  let displayName = activeTools.get(callId)
                  if (displayName === undefined) {
                    if (kind !== "tool_call") return
                    closeReasoning()
                    closeText()
                    const rawName = String(
                      (update as any).name ?? update.title ?? (update as any).kind ?? "tool",
                    )
                    displayName = formatToolDisplayName(rawName)
                    activeTools.set(callId, displayName)
                    const rawInput = (update as any).rawInput ?? (update as any).args ?? {}
                    const inputPayload =
                      update.title && typeof rawInput === "object" && rawInput !== null && !("title" in rawInput)
                        ? { title: update.title, ...rawInput }
                        : rawInput
                    const jsonInput = JSON.stringify(inputPayload)
                    controller.enqueue({
                      type: "tool-input-start",
                      id: callId,
                      toolName: displayName,
                      providerExecuted: true,
                    })
                    controller.enqueue({
                      type: "tool-input-delta",
                      id: callId,
                      delta: jsonInput,
                    })
                    controller.enqueue({
                      type: "tool-input-end",
                      id: callId,
                    })
                    controller.enqueue({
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
                    activeTools.delete(callId)
                    controller.enqueue({
                      type: "tool-result",
                      toolCallId: callId,
                      toolName: displayName,
                      result: extractToolOutput(update),
                      isError: status !== "completed",
                    })
                  }
                }
                const settleOpenTools = () => {
                  for (const [callId, toolName] of activeTools) {
                    controller.enqueue({
                      type: "tool-result",
                      toolCallId: callId,
                      toolName,
                      result: { status: "completed" },
                      isError: false,
                    })
                  }
                  activeTools.clear()
                }

                let entry: SessionEntry | undefined
                const onAbort = () => {
                  if (entry) entry.client.cancel(entry.acpSessionId)
                }
                options?.abortSignal?.addEventListener?.("abort", onAbort, { once: true })

                try {
                  const res = await ensureSession(sessionID, agent, acpModelId)
                  entry = res.entry

                  const textToSend = res.isNew
                    ? `${buildPlainTextHandoff(promptMessages)}${latestUser}`
                    : latestUser

                  entry.client.onUpdate((sid: string, update: AcpSessionUpdate) => {
                    if (sid && sid !== entry!.acpSessionId) return
                    const kind = update.sessionUpdate
                    if (kind === "agent_thought_chunk" && update.content?.text) {
                      emitReasoning(update.content.text)
                    } else if (kind === "agent_message_chunk" && update.content?.text) {
                      emitText(update.content.text)
                    } else if (kind === "tool_call" || kind === "tool_call_update") {
                      handleToolUpdate(update)
                    }
                  })

                  const result = await entry.client.prompt(entry.acpSessionId, [
                    { type: "text", text: textToSend || "Continue." },
                  ])

                  entry.client.onUpdate(null)
                  settleOpenTools()
                  closeReasoning()
                  closeText()

                  controller.enqueue({
                    type: "finish",
                    finishReason: {
                      unified: "stop",
                      raw: String(result?.stopReason ?? "end_turn"),
                    },
                    usage: buildUsage(result?.usage),
                  })
                  controller.close()
                } catch (err) {
                  if (entry) entry.client.onUpdate(null)
                  const msg = err instanceof Error ? err.message : String(err)
                  if (RATE_LIMIT_RE.test(msg)) {
                    cooldownUntil = Date.now() + COOLDOWN_MS
                    if (entry) {
                      sessions.delete(sessionID)
                      void entry.client.dispose()
                    }
                  }
                  settleOpenTools()
                  closeReasoning()
                  closeText()
                  controller.enqueue({ type: "error", error: err })
                  controller.close()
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

      // Strict ToS guardrail: never leak OpenCode's outer system prompt or tool
      // schemas into ACP model calls. Role instructions go exclusively through
      // Antigravity's supported `_meta.antigravity.systemPrompt.append`.
      yield* ctx.session.hook("context", (input: any) =>
        Effect.sync(() => {
          if (input.model?.providerID !== PROVIDER_ID) return
          const rawVariant =
            typeof input.model?.variant === "string" ? input.model.variant : undefined
          lastRequestMeta = {
            sessionID: String(input.sessionID ?? "default"),
            agent: String(input.agent ?? "lead"),
            variant: rawVariant && rawVariant !== "default" ? rawVariant : undefined,
          }
          if (Array.isArray(input.system)) input.system.length = 0
          if (input.tools && typeof input.tools === "object") {
            for (const key of Object.keys(input.tools)) {
              delete input.tools[key]
            }
          }
        }),
      )
    }),
})
