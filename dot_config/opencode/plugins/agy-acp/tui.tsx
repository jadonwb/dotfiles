// Reports which OpenCode session is currently open in this TUI client so the
// `agy-acp` server keeps attached sessions warm indefinitely and reaps
// detached `antigravity acp --worker` processes shortly after you close or
// switch away from them.
import { Plugin } from "@opencode/plugin/tui"
import { createEffect } from "solid-js"
import { AgyAcpPresence } from "./rpc.ts"

const HEARTBEAT_MS = 30_000

export default Plugin.define({
  id: "personal.agy-acp",
  setup(context) {
    const clientID = `tui-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    let currentSessionID: string | null = null

    const getLocation = () => context.location ?? context.data.location.default()

    const sendHeartbeat = (sessionID: string | null) => {
      try {
        const rpc = context.client.rpc(AgyAcpPresence)
        void rpc.heartbeat({ clientID, sessionID }, { location: getLocation() }).catch(() => undefined)
      } catch {
        // Ignore transient RPC errors during server restart.
      }
    }

    createEffect(() => {
      const route = context.ui.router.current()
      const next = route?.type === "session" && typeof route.sessionID === "string"
        ? route.sessionID
        : null
      currentSessionID = next
      sendHeartbeat(next)
    })

    const timer = setInterval(() => {
      sendHeartbeat(currentSessionID)
    }, HEARTBEAT_MS)
    ;(timer as any).unref?.()

    return () => {
      clearInterval(timer)
      try {
        const rpc = context.client.rpc(AgyAcpPresence)
        void rpc.disconnect({ clientID }, { location: getLocation() }).catch(() => undefined)
      } catch {}
    }
  },
})
