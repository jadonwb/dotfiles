import { execFile } from "node:child_process"
import { readdir, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

// Neovim control channel.
//
// The editor publishes `{ server, cwd, pid, updated, sessions, control_sessions,
// control_opt_in }` in a runtime directory (see lua/features/bridge/registry.lua)
// and is driven with `nvim --server … --remote-expr`, using the editor's own
// documented API (`NVBridge.call_json` with fallback to legacy `NVBridge.*`).
//
// Separation between internal Neovim sessions and external sessions:
// - `sessions` lists every session the editor tracks (including external TUI
//   sessions for context/snippet sending).
// - `control_sessions` lists sessions authorized for Neovim RPC control
//   (internal sessions created by Neovim, plus explicitly opted-in external
//   sessions listed in `control_opt_in`).
// - The `context` hook exposes `nvim_control` ONLY when a live editor binds
//   the session AND either:
//     (a) `event.agent === "nvim"` on a control-enabled session, OR
//     (b) the session is explicitly opted in (`control_opt_in`), OR
//     (c) legacy fallback for pre-Phase-3 editors that do not publish
//         `control_sessions`.
//
// Why the registry exists: a plugin runs in the OpenCode *server*, which does
// not inherit the environment of the editor that started a run. `$NVIM` is
// therefore unavailable, but the socket path is stable for the editor's life.

const exec = promisify(execFile)

type Editor = {
  server: string
  cwd: string
  pid: number
  profile?: string
  updated: number
  sessions: string[]
  control_sessions?: string[]
  control_opt_in?: string[]
}

/** The tool's effective name: namespace `nvim`, name `control`. */
const TOOL = "nvim_control"
const INTERNAL_AGENT = "nvim"

/** A killed editor leaves its entry behind; only live processes count. */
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
  // The editor falls back to its cache directory when XDG_RUNTIME_DIR is unset.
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
        // Liveness, not age: an editor left idle for an hour is still the
        // user's editor. A dead one is skipped (and pruned by the next editor).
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
          control_opt_in: hasControlField ? (stringList(parsed.control_opt_in) ?? []) : undefined,
        })
      } catch {
        // A half-written entry is ignored; the next refresh picks it up.
      }
    }
  }

  return editors
}

/** True when `editor` authorizes RPC control for `(sessionID, agent)`. */
function allowsControl(editor: Editor, sessionID: string, agent?: string): boolean {
  if (editor.control_sessions === undefined) {
    // Legacy editor without control_sessions: preserve existing bound check.
    return editor.sessions.includes(sessionID)
  }
  if (!editor.control_sessions.includes(sessionID)) return false
  if (editor.control_opt_in?.includes(sessionID)) return true
  return agent === undefined || agent === INTERNAL_AGENT
}

/** The most recently active editor authorizing control for `sessionID`. */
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

/** Call the audited `NVBridge.call_json` dispatcher when available on the target editor. */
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
    // Only the internal `nvim` agent (or explicitly opted-in external sessions)
    // connected to a live Neovim see `nvim_control`. The hook sees direct tools
    // only, so the tool is not part of Code Mode's catalog.
    await ctx.session.hook("context", async (event: any) => {
      if (!event.tools || !(TOOL in event.tools)) return
      const agent = typeof event.agent === "string" ? event.agent : undefined
      if (!boundTo(await readEditors(), event.sessionID, agent)) {
        delete event.tools[TOOL]
      }
    })

    await ctx.tool.transform((editor: any) => {
      editor.namespace({
        name: "nvim",
        description: "Inspect and drive the Neovim instance attached to this project",
      })

      editor.add({
        name: "control",
        description:
          "Inspect and drive the user's Neovim editor: read active file/cursor/diagnostics (`context`, `diagnostics`), jump to a file/line (`open`), show a read-only buffer (`show`), open the transcript (`transcript`), point a layout slot at a provider (`slot`), or inspect layout state (`layout`, `status`).",
        input: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["open", "transcript", "slot", "layout", "status", "append", "show", "context", "diagnostics"],
              description:
                "open: show a file (needs path, optional line). transcript: show the agent transcript buffer. slot: point a layout slot at a provider (needs slot, provider). layout: current layout state as JSON. status: live slot windows as JSON. append: add a note line to the transcript (needs text). show: display read-only markdown text (needs text, optional title). context: active file, cursor, open buffers, and current-buffer diagnostics. diagnostics: buffer (optional path) or workspace diagnostics.",
            },
            path: { type: "string", description: "File path, absolute or relative to the project (for `open` or `diagnostics`)" },
            line: { type: "integer", description: "1-based line to jump to after opening" },
            slot: {
              type: "string",
              enum: ["left", "right_top", "right_mid", "right_bottom", "bottom"],
            },
            provider: {
              type: "string",
              description:
                "Provider to show in the slot, for example changes, session, prompt, terminal, quickfix, problems, explorer, preview",
            },
            text: { type: "string", description: "Note to append to the transcript, or the content for `show`" },
            title: { type: "string", description: "Title for the `show` surface" },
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
              content:
                "No Neovim authorizes control for this session. Use the internal `nvim` agent from Neovim, or opt in with `:NVAgent control on`.",
            }
          }

          await context.progress({ status: `nvim ${action}` })

          try {
            const params: Record<string, unknown> = {}
            if (input.path !== undefined) params.path = String(input.path)
            if (Number.isInteger(input.line)) params.line = input.line
            if (input.slot !== undefined) params.slot = String(input.slot)
            if (input.provider !== undefined) params.provider = String(input.provider)
            if (input.text !== undefined) params.text = String(input.text)
            if (input.title !== undefined) params.title = String(input.title)

            const structured = await callStructured(target, action, params)
            if (structured) {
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
              if (action === "slot") {
                return { content: `Slot ${input.slot} now shows ${input.provider}` }
              }
              if (action === "transcript") return { content: "Showing the agent transcript in Neovim" }
              if (action === "show") return { content: "Shown in Neovim" }
              if (action === "append") return { content: "Appended to the transcript" }
              return { content: JSON.stringify(structured) }
            }

            // Legacy fallback for pre-Phase-3 Neovim instances without NVBridge.call_json.
            switch (action) {
              case "open": {
                if (!input.path) return { content: "open needs a path" }
                const line = Number.isInteger(input.line) ? String(input.line) : "nil"
                const ok = await remote(target, `v:lua.NVBridge.open_file(${quote(String(input.path))}, ${line})`)
                return {
                  content:
                    ok === "true"
                      ? `Opened ${input.path}${input.line ? `:${input.line}` : ""} in Neovim`
                      : `Neovim could not open ${input.path}`,
                }
              }
              case "transcript": {
                await remote(target, "v:lua.NVBridge.open()")
                return { content: "Showing the agent transcript in Neovim" }
              }
              case "slot": {
                if (!input.slot || !input.provider) return { content: "slot needs slot and provider" }
                const ok = await remote(
                  target,
                  `v:lua.NVSlots.set_provider(${quote(String(input.slot))}, ${quote(String(input.provider))})`,
                )
                return {
                  content:
                    ok === "true"
                      ? `Slot ${input.slot} now shows ${input.provider}`
                      : `Neovim rejected ${input.provider} for slot ${input.slot}`,
                }
              }
              case "layout": {
                const json = await remote(target, 'luaeval("vim.json.encode(NVSlots.state())")')
                return { content: json || "{}" }
              }
              case "status": {
                const json = await remote(target, 'luaeval("vim.json.encode(NVSlots.status())")')
                return { content: json || "{}" }
              }
              case "show": {
                if (!input.text) return { content: "show needs text" }
                const ok = await remote(
                  target,
                  `v:lua.NVBridge.show_text(${quote(String(input.title ?? "Text"))}, ${quote(String(input.text))})`,
                )
                return { content: ok === "true" ? "Shown in Neovim" : "Neovim could not show the content" }
              }
              case "append": {
                if (!input.text) return { content: "append needs text" }
                await remote(target, `v:lua.NVBridge.append(${quote(String(input.text))})`)
                return { content: "Appended to the transcript" }
              }
              default:
                return { content: `Action "${action}" requires an updated Neovim config (NVBridge.call_json)` }
            }
          } catch (error) {
            return { content: `Neovim call failed: ${String(error)}` }
          }
        },
      })
    })
  },
}
