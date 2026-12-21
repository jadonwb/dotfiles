import { execFile } from "node:child_process"
import { readdir, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { NvimBridge } from "./rpc.ts"

// Neovim bridge (server plugin).
//
// Two strictly separated responsibilities:
// 1. Internal Neovim agent → editor (`nvim_control` tool):
//    Only internal Neovim sessions running the dedicated `nvim` agent get
//    `nvim_control` (gated by `control_sessions` in the editor registry).
//    External sessions NEVER receive `nvim_control`.
// 2. Editor → external OpenCode TUI (`NvimBridge.appendPrompt` RPC):
//    Neovim calls `POST /api/rpc/nvim-bridge/appendPrompt` to append file
//    references, diagnostics, skills, or commands straight into the external
//    OpenCode TUI composer without submitting (handled by `tui.tsx`).

const exec = promisify(execFile)

type Editor = {
  server: string
  cwd: string
  pid: number
  profile?: string
  updated: number
  sessions: string[]
  control_sessions?: string[]
}

/** The tool's effective name: namespace `nvim`, name `control`. */
const TOOL = "nvim_control"
const INTERNAL_AGENT = "nvim"

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

function registryDirs(): string[] {
  const dirs: string[] = []
  const runtime = process.env.XDG_RUNTIME_DIR
  if (runtime) dirs.push(join(runtime, "nvim-bridge"))
  dirs.push(join(homedir(), ".cache", "nvim", "nvim-bridge"))
  return dirs
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter((s): s is string => typeof s === "string")
}

async function readEditors(): Promise<Editor[]> {
  const editors: Editor[] = []

  for (const dir of registryDirs()) {
    let names: string[]
    try {
      names = await readdir(dir)
    } catch {
      continue
    }

    for (const name of names) {
      if (!name.endsWith(".json")) continue
      try {
        const parsed = JSON.parse(await readFile(join(dir, name), "utf8")) as Record<string, unknown>
        if (typeof parsed.server !== "string" || !parsed.server) continue
        if (typeof parsed.cwd !== "string") continue
        const updated = typeof parsed.updated === "number" ? parsed.updated : 0
        if (typeof parsed.pid !== "number" || !alive(parsed.pid)) continue
        const hasControlField = "control_sessions" in parsed
        editors.push({
          server: parsed.server,
          cwd: parsed.cwd,
          pid: parsed.pid,
          profile: typeof parsed.profile === "string" ? parsed.profile : undefined,
          updated,
          sessions: stringList(parsed.sessions) ?? [],
          control_sessions: hasControlField ? (stringList(parsed.control_sessions) ?? []) : undefined,
        })
      } catch {
        // Ignore half-written entries.
      }
    }
  }

  return editors
}

/** Strict gate: ONLY internal `nvim` agent sessions listed in `control_sessions`. */
function allowsControl(editor: Editor, sessionID: string, agent?: string): boolean {
  if (agent !== undefined && agent !== INTERNAL_AGENT) return false
  if (editor.control_sessions === undefined) {
    return agent === INTERNAL_AGENT && editor.sessions.includes(sessionID)
  }
  return editor.control_sessions.includes(sessionID)
}

function boundTo(editors: Editor[], sessionID: string | undefined, agent?: string): Editor | undefined {
  if (!sessionID) return undefined
  return editors
    .filter((editor) => allowsControl(editor, sessionID, agent))
    .sort((a, b) => b.updated - a.updated)[0]
}

async function remote(editor: Editor, expression: string): Promise<string> {
  const { stdout } = await exec("nvim", ["--server", editor.server, "--remote-expr", expression], {
    timeout: 5_000,
    maxBuffer: 1024 * 1024,
  })
  return stdout.trim()
}

function quote(value: string): string {
  return JSON.stringify(value)
}

type BridgeResult = { ok: boolean; error?: string; data?: unknown }

async function callStructured(editor: Editor, action: string, params: Record<string, unknown>): Promise<BridgeResult | null> {
  const expr = `luaeval("NVBridge and NVBridge.call_json and NVBridge.call_json(_A[1], _A[2]) or ''", [${quote(action)}, ${quote(JSON.stringify(params))}])`
  const raw = await remote(editor, expr)
  if (!raw) return null
  try {
    return JSON.parse(raw) as BridgeResult
  } catch {
    return null
  }
}

export default {
  id: "nvim-bridge",
  async setup(ctx: any) {
    // RPC bridge for Neovim -> OpenCode TUI prompt append (without sending).
    const rpc = await ctx.rpc.register(NvimBridge, {
      appendPrompt: async (input: {
        text: string
        mode?: "append" | "replace_command"
        sessionID?: string | null
        cwd?: string | null
      }) => {
        await rpc.events.emit("promptAppend", {
          text: input.text,
          mode: input.mode ?? "append",
          sessionID: input.sessionID ?? null,
          cwd: input.cwd ?? null,
        })
        return { ok: true }
      },
    })

    // External sessions NEVER see `nvim_control`. Only the internal `nvim`
    // agent on a session listed in `control_sessions` receives it.
    const contextHook = await ctx.session.hook("context", async (event: any) => {
      if (!event.tools || !(TOOL in event.tools)) return
      const agent = typeof event.agent === "string" ? event.agent : undefined
      if (!boundTo(await readEditors(), event.sessionID, agent)) {
        delete event.tools[TOOL]
      }
    })

    await ctx.tool.transform((editor: any) => {
      editor.namespace({
        name: "nvim",
        description: "Inspect and drive the attached Neovim instance (internal nvim agent only)",
      })

      editor.add({
        name: "control",
        description:
          "Inspect and drive the user's Neovim editor: read active file/cursor/selection/diagnostics (`context`, `diagnostics`), jump to a file/line (`open`), push searchable file/line results for the user's picker (`results`), show a read-only explanation or report (`show`), open the transcript (`transcript`), or inspect/update layout slots (`slot`, `layout`, `status`).",
        input: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["open", "results", "show", "context", "diagnostics", "transcript", "append", "slot", "layout", "status"],
              description:
                "context: active file, cursor, selection, open buffers, and buffer diagnostics. diagnostics: file (optional path) or workspace diagnostics. open: jump to file (needs path, optional line). results: push matching file/line items so Neovim notifies the user and populates their picker (needs items, optional title). show: display read-only markdown text in Neovim (needs text, optional title). transcript: show internal transcript. append: add a note line. slot/layout/status: panel layout.",
            },
            path: { type: "string", description: "File path, absolute or relative to the project (for `open` or `diagnostics`)" },
            line: { type: "integer", description: "1-based line number (for `open`)" },
            items: {
              type: "array",
              description: "Result locations for `results`: each item has `path`, optional 1-based `line`, and optional `text` summary.",
              items: {
                type: "object",
                properties: {
                  path: { type: "string" },
                  line: { type: "integer" },
                  col: { type: "integer" },
                  text: { type: "string" },
                },
                required: ["path"],
                additionalProperties: false,
              },
            },
            slot: {
              type: "string",
              enum: ["left", "right_top", "right_mid", "right_bottom", "bottom"],
            },
            provider: {
              type: "string",
              description: "Provider to show in the slot (e.g. changes, session, lsp, terminal, quickfix, explorer)",
            },
            text: { type: "string", description: "Note to append to the transcript, or markdown content for `show`" },
            title: { type: "string", description: "Title for `show` or `results`" },
          },
          required: ["action"],
          additionalProperties: false,
        },
        options: { namespace: "nvim", codemode: false },
        execute: async (input: any, context: any) => {
          const action = String(input.action ?? "")
          const agent = typeof context?.agent === "string" ? context.agent : undefined

          const target = boundTo(await readEditors(), context.sessionID, agent)
          if (!target) {
            return {
              content: "Neovim control is only available to internal Neovim (`nvim`) agent sessions.",
            }
          }

          await context.progress({ status: `nvim ${action}` })

          try {
            const params: Record<string, unknown> = {}
            if (input.path !== undefined) params.path = String(input.path)
            if (Number.isInteger(input.line)) params.line = input.line
            if (Array.isArray(input.items)) params.items = input.items
            if (input.slot !== undefined) params.slot = String(input.slot)
            if (input.provider !== undefined) params.provider = String(input.provider)
            if (input.text !== undefined) params.text = String(input.text)
            if (input.title !== undefined) params.title = String(input.title)

            const structured = await callStructured(target, action, params)
            if (!structured) {
              return { content: `Neovim did not return a structured response for ${action}` }
            }
            if (!structured.ok) {
              return { content: `Neovim ${action} failed: ${structured.error ?? "unknown error"}` }
            }
            if (action === "layout" || action === "status" || action === "context" || action === "diagnostics") {
              return { content: JSON.stringify(structured.data ?? {}) }
            }
            if (action === "open") {
              const d = (structured.data ?? {}) as { path?: string; line?: number }
              return { content: `Opened ${d.path ?? input.path}${d.line ? `:${d.line}` : ""} in Neovim` }
            }
            if (action === "results") {
              const d = (structured.data ?? {}) as { count?: number; title?: string }
              return { content: `Published ${d.count ?? 0} results (${d.title ?? "Results"}) to Neovim picker and notified user` }
            }
            if (action === "slot") {
              return { content: `Slot ${input.slot} now shows ${input.provider}` }
            }
            if (action === "transcript") return { content: "Showing the agent transcript in Neovim" }
            if (action === "show") return { content: "Shown in Neovim" }
            if (action === "append") return { content: "Appended to the transcript" }
            return { content: JSON.stringify(structured) }
          } catch (error) {
            return { content: `Neovim call failed: ${String(error)}` }
          }
        },
      })
    })

    return () => {
      void contextHook.dispose()
      void rpc.dispose()
    }
  },
}
