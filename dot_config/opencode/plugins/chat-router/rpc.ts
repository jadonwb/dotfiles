// RPC contract between the server part (index.ts) and TUI part (tui.tsx) of
// the `chat-router` plugin. Plain objects keep this file free of runtime imports.

export const tiers = ["quick", "standard", "deep"] as const
export type Tier = (typeof tiers)[number]
export type TierModels = Partial<Record<Tier, string>>

export const DEFAULT_TIERS: Record<Tier, string> = {
  quick: "opencode-go/deepseek-v4.1-flash#low",
  standard: "opencode-go/glm-5.3#high",
  deep: "opencode/gemini-4-neon#high",
}

export const DEFAULT_CLASSIFIER = "opencode-go/gemini-decision-1"
export const FALLBACK_CLASSIFIER = "opencode-go/gpt-6-luna-decision"

export function isTier(value: unknown): value is Tier {
  return typeof value === "string" && (tiers as readonly string[]).includes(value)
}

export const ChatRouter = {
  id: "personal.chat-router",
  methods: {
    getConfig: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: {
          tiers: { type: "object", additionalProperties: { type: "string" } },
          overrides: { type: "object", additionalProperties: { type: "string" } },
          classifier: { type: "string" },
          classifierOverride: { type: ["string", "null"] },
        },
        required: ["tiers", "overrides", "classifier", "classifierOverride"],
        additionalProperties: false,
      },
    },
    setTier: {
      input: {
        type: "object",
        properties: {
          tier: { enum: [...tiers] },
          model: { type: ["string", "null"] },
        },
        required: ["tier", "model"],
        additionalProperties: false,
      },
      output: { type: "object", additionalProperties: false },
    },
    setClassifier: {
      input: {
        type: "object",
        properties: {
          model: { type: ["string", "null"] },
        },
        required: ["model"],
        additionalProperties: false,
      },
      output: { type: "object", additionalProperties: false },
    },
    getSessionState: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          pinned: { type: "boolean" },
          lastTier: { type: ["string", "null"] },
          lastModel: { type: ["string", "null"] },
          confidence: { type: ["number", "null"] },
        },
        required: ["pinned", "lastTier", "lastModel", "confidence"],
        additionalProperties: false,
      },
    },
    setPinned: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          pinned: { type: "boolean" },
        },
        required: ["sessionID", "pinned"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          pinned: { type: "boolean" },
        },
        required: ["pinned"],
        additionalProperties: false,
      },
    },
  },
  events: {},
} as const
