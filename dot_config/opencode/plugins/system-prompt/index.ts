// Append per-agent delegation guidance after OpenCode's base prompt so built-in
// agents keep their provider prompt, tool guidance, and mode instructions.
// Scoped strictly to `plan` and `build` so subagents (`explore`, `general`)
// stay vanilla and never receive primary-agent delegation instructions.
import { readFileSync } from "node:fs"

const AGENTS = new Set(["plan", "build"])

function prompt(agent: string): string {
  const path = new URL(`../../prompts/${agent}.md`, import.meta.url)
  try {
    return readFileSync(path, "utf8").trim()
  } catch (error) {
    console.error(`system-prompt: cannot read ${path.pathname}`, error)
    return ""
  }
}

export default {
  id: "personal.system-prompt",
  async setup(ctx: any) {
    // "context" runs right before each model call with the assembled system parts.
    const registration = await ctx.session.hook("context", (event: any) => {
      if (!AGENTS.has(event.agent)) return
      const text = prompt(event.agent)
      if (!text) return
      event.system.splice(1, 0, { type: "text", text })
    })
    return () => {
      void registration.dispose()
    }
  },
}
