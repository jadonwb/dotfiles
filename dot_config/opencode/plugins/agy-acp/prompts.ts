// Loads role instructions from ~/.config/opencode/prompts/<agent>.md so
// OpenCode and Antigravity ACP share a single source of truth, delivered via
// Antigravity's supported `_meta.antigravity.systemPrompt.append` extension.
import { readFileSync } from "node:fs"

const SUPPORTED_AGENTS = new Set(["lead", "chat"])

const LEAD_ACP_ADDENDUM = `
## Antigravity ACP runtime note

You are running inside Antigravity (\`agy acp\`) as the \`lead\` agent for OpenCode:

- For direct lead work (targeted reads, localized edits, git diff review, and
  focused checks), use Antigravity's native file and shell tools.
- To delegate to \`worker\` (which runs \`opencode-go/deepseek-v4.1-flash\` inside
  OpenCode with your \`worker\` prompt), call the \`opencode_worker\` MCP tool
  instead of Antigravity's built-in subagent tools:
  - Pass \`prompt\` (your implementation or research brief) and an optional
    short \`title\`.
  - Omit \`model\` to use \`worker\`'s default (\`opencode-go/deepseek-v4.1-flash\`),
    or pass \`opencode-go/deepseek-v4.1-flash#low\` / \`#high\` when warranted.
  - Pass \`sessionID\` to resume an existing worker session for follow-up fixes.
  - \`opencode_worker\` always runs asynchronously in the background and returns
    immediately with \`sessionID\`. Continue other independent work or end your
    turn to wait for OpenCode's \`<background-result>\` notification; do not poll.
- To move the OpenCode session to another directory or git worktree, call
  \`opencode_move_session\` with the target absolute \`directory\`.
`.trim()

export function loadSystemPromptAppend(agent: string): string | undefined {
  if (!SUPPORTED_AGENTS.has(agent)) return undefined
  const path = new URL(`../../prompts/${agent}.md`, import.meta.url)
  let base = ""
  try {
    base = readFileSync(path, "utf8").trim()
  } catch (err) {
    console.error(`agy-acp: cannot read ${path.pathname}`, err)
    return undefined
  }
  if (!base) return undefined
  if (agent === "lead") {
    return `${base}\n\n${LEAD_ACP_ADDENDUM}`
  }
  return base
}
