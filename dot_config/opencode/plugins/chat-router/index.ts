// Auto-route new top-level `chat` sessions on their first user message across
// complexity tiers (quick, standard, deep) using OpenCode's native decision
// model API, then keep the chosen model for the rest of the thread to preserve
// KV prompt caches and conversational consistency.
import {
  ChatRouter,
  DEFAULT_CLASSIFIER,
  DEFAULT_TIERS,
  FALLBACK_CLASSIFIER,
  isTier,
  type Tier,
  type TierModels,
} from "./rpc.ts"

const CONFIG_KEY = "config"
const PINS_KEY = "pinnedSessions"
const ROUTES_KEY = "routedSessions"
const CLASSIFY_TIMEOUT_MS = 5000

type StoredConfig = {
  tiers?: TierModels
  classifier?: string
}

type ModelRef = {
  providerID: string
  id: string
  variant?: string
}

type RouteRecord = {
  tier: Tier
  model: string
  confidence: number | null
}

function parseModelRef(ref: string): ModelRef | undefined {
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

function sameModel(a: ModelRef | undefined, b: ModelRef): boolean {
  if (!a) return false
  const av = a.variant && a.variant !== "default" ? a.variant : undefined
  const bv = b.variant && b.variant !== "default" ? b.variant : undefined
  return a.providerID === b.providerID && a.id === b.id && av === bv
}

function hasPriorTurns(session: any): boolean {
  const tokens = session?.tokens
  if (!tokens || typeof tokens !== "object") return false
  return Number(tokens.input ?? 0) > 0 || Number(tokens.output ?? 0) > 0
}

export default {
  id: "personal.chat-router",
  async setup(ctx: any) {
    const loadConfig = async (): Promise<StoredConfig> => {
      const value = await ctx.storage.get(CONFIG_KEY)
      return typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as StoredConfig)
        : {}
    }

    const loadPins = async (): Promise<Record<string, boolean>> => {
      const value = await ctx.storage.get(PINS_KEY)
      return typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, boolean>)
        : {}
    }

    const loadRoutes = async (): Promise<Record<string, RouteRecord>> => {
      const value = await ctx.storage.get(ROUTES_KEY)
      return typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, RouteRecord>)
        : {}
    }

    const resolvedTiers = async (): Promise<{
      tiers: Record<Tier, string>
      overrides: TierModels
      classifier: string
      classifierOverride: string | null
    }> => {
      const cfg = await loadConfig()
      const overrides = cfg.tiers ?? {}
      return {
        tiers: {
          quick: overrides.quick ?? DEFAULT_TIERS.quick,
          standard: overrides.standard ?? DEFAULT_TIERS.standard,
          deep: overrides.deep ?? DEFAULT_TIERS.deep,
        },
        overrides,
        classifier: cfg.classifier ?? DEFAULT_CLASSIFIER,
        classifierOverride: cfg.classifier ?? null,
      }
    }

    let modelsWarmed = false

    const warmDecisionModels = async () => {
      if (modelsWarmed) return
      modelsWarmed = true
      try {
        await ctx.model?.list?.({ types: ["decision"] })
      } catch {
        await ctx.model?.list?.().catch(() => undefined)
      }
    }

    // Warm lazily on plugin startup so the first chat turn after a server
    // restart or reload never hits an unhydrated decision model cache.
    void warmDecisionModels()

    const classify = async (
      text: string,
      classifierRef: string,
    ): Promise<{ tier: Tier; confidence: number | null } | undefined> => {
      await warmDecisionModels()
      const candidates = [classifierRef]
      if (classifierRef !== FALLBACK_CLASSIFIER) candidates.push(FALLBACK_CLASSIFIER)

      const promptInput = `User message:\n${text}`

      for (const ref of candidates) {
        const model = parseModelRef(ref)
        if (!model) continue

        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), CLASSIFY_TIMEOUT_MS)
        try {
          const raw = await ctx.experimental.generate.decisions(
            {
              model,
              input: [{ type: "text", text: promptInput }],
              questions: [
                {
                  type: "choice",
                  name: "tier",
                  instructions:
                    "Classify the complexity and reasoning depth needed for the user's message in a personal chat assistant.",
                  choices: [
                    {
                      value: "quick",
                      description:
                        "Simple factual lookup, recipe, unit conversion, definition, quick rewrite, short casual banter, or straightforward single-step question.",
                    },
                    {
                      value: "standard",
                      description:
                        "Multi-part explanation, how-to guide, product or option comparison, everyday web research, practical advice, or moderately nuanced follow-up.",
                    },
                    {
                      value: "deep",
                      description:
                        "Open-ended deep topic exploration, complex strategic or personal decision, hard math/science/philosophy, synthesis across conflicting sources, or explicit request to think deeply.",
                    },
                  ],
                },
              ],
            },
            { signal: controller.signal },
          )
          const result = raw?.data ?? raw
          const answer = Array.isArray(result?.answers) ? result.answers[0] : undefined
          const choice = answer?.choice
          if (isTier(choice)) {
            const confidence = typeof answer?.confidence === "number" ? answer.confidence : null
            return { tier: choice, confidence }
          }
        } catch {
          // Try fallback classifier, or silently keep current model.
        } finally {
          clearTimeout(timer)
        }
      }
      return undefined
    }

    const promptHook = await ctx.session.hook("prompt", async (event: any) => {
      const sessionID = event?.sessionID
      if (typeof sessionID !== "string" || !sessionID) return

      const rawSession = await ctx.session.get({ sessionID }).catch(() => undefined)
      const session = rawSession?.data ?? rawSession
      if (!session) return
      if (session.parentID) return
      if (session.agent !== "chat") return

      const [pins, routes] = await Promise.all([loadPins(), loadRoutes()])
      if (pins[sessionID]) return

      // Route only on the opening message of a chat session so follow-ups keep
      // the same model, preserve KV prompt caches, and avoid classifier latency.
      if (routes[sessionID] || hasPriorTurns(session)) return

      const text = typeof event?.prompt?.text === "string" ? event.prompt.text.trim() : ""
      if (!text) return

      const { tiers, classifier } = await resolvedTiers()
      const decision = await classify(text, classifier)
      if (!decision) return

      const targetRef = tiers[decision.tier]
      const targetModel = parseModelRef(targetRef)
      if (!targetModel) return

      const currentModel = session.model as ModelRef | undefined
      if (!sameModel(currentModel, targetModel)) {
        try {
          await ctx.session.switchModel({ sessionID, model: targetModel })
        } catch (error) {
          console.error(`chat-router: failed to switch to ${targetRef}`, error)
          return
        }
      }

      const nextRoutes: Record<string, RouteRecord> = {
        ...routes,
        [sessionID]: {
          tier: decision.tier,
          model: targetRef,
          confidence: decision.confidence,
        },
      }
      await ctx.storage.set(ROUTES_KEY, nextRoutes)
    })

    const rpc = await ctx.rpc.register(ChatRouter, {
      getConfig: async () => resolvedTiers(),
      setTier: async (input: { tier: Tier; model: string | null }) => {
        const cfg = await loadConfig()
        const nextTiers: TierModels = { ...(cfg.tiers ?? {}) }
        if (input.model) nextTiers[input.tier] = input.model
        else delete nextTiers[input.tier]
        await ctx.storage.set(CONFIG_KEY, { ...cfg, tiers: nextTiers })
        return {}
      },
      setClassifier: async (input: { model: string | null }) => {
        const cfg = await loadConfig()
        const next: StoredConfig = { ...cfg }
        if (input.model) next.classifier = input.model
        else delete next.classifier
        await ctx.storage.set(CONFIG_KEY, next)
        return {}
      },
      getSessionState: async (input: { sessionID: string }) => {
        const [pins, routes] = await Promise.all([loadPins(), loadRoutes()])
        const route = routes[input.sessionID]
        return {
          pinned: Boolean(pins[input.sessionID]),
          lastTier: route?.tier ?? null,
          lastModel: route?.model ?? null,
          confidence: route?.confidence ?? null,
        }
      },
      setPinned: async (input: { sessionID: string; pinned: boolean }) => {
        const pins = await loadPins()
        if (input.pinned) pins[input.sessionID] = true
        else delete pins[input.sessionID]
        await ctx.storage.set(PINS_KEY, pins)
        return { pinned: Boolean(pins[input.sessionID]) }
      },
    })

    return () => {
      void promptHook.dispose()
      void rpc.dispose()
    }
  },
}
