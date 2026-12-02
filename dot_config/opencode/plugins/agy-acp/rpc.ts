// RPC contract between the server part (index.ts) and TUI part (tui.tsx) of
// `agy-acp` so the server knows which OpenCode sessions are currently open in
// an attached TUI client.

export const AgyAcpPresence = {
  id: "personal.agy-acp",
  methods: {
    heartbeat: {
      input: {
        type: "object",
        properties: {
          clientID: { type: "string" },
          sessionID: { type: ["string", "null"] },
        },
        required: ["clientID", "sessionID"],
        additionalProperties: false,
      },
      output: { type: "object", additionalProperties: false },
    },
    disconnect: {
      input: {
        type: "object",
        properties: {
          clientID: { type: "string" },
        },
        required: ["clientID"],
        additionalProperties: false,
      },
      output: { type: "object", additionalProperties: false },
    },
  },
  events: {},
} as const
