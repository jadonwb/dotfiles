// Shared RPC contract between the server plugin (index.ts) and TUI plugin
// (tui.tsx) for `nvim-bridge`. Plain objects keep this file import-free.

export const NvimBridge = {
  id: "nvim-bridge",
  methods: {
    appendPrompt: {
      input: {
        type: "object",
        properties: {
          text: { type: "string" },
          mode: { enum: ["append", "replace_command"] },
          sessionID: { type: ["string", "null"] },
          cwd: { type: ["string", "null"] },
        },
        required: ["text"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
        },
        required: ["ok"],
        additionalProperties: false,
      },
    },
  },
  events: {
    promptAppend: {
      schema: {
        type: "object",
        properties: {
          text: { type: "string" },
          mode: { type: "string" },
          sessionID: { type: ["string", "null"] },
          cwd: { type: ["string", "null"] },
        },
        required: ["text"],
        additionalProperties: false,
      },
    },
  },
} as const
