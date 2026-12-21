// OpenCode TUI plugin for `nvim-bridge`: receives references, diagnostics,
// skills, and commands sent from Neovim (`<leader>ai`, `<leader>aI`,
// `<leader>ad`, `<leader>ao`, `<leader>ak`, `<leader>ac`) and appends them
// straight into the live TUI composer WITHOUT submitting.
import { Plugin } from "@opencode/plugin/tui"
import { TextareaRenderable, type BoxRenderable, type Renderable } from "@opentui/core"
import { onCleanup } from "solid-js"
import { NvimBridge } from "./rpc.ts"

function findComposerInput(root: Renderable | null | undefined): TextareaRenderable | undefined {
  if (!root) return undefined
  const stack: Renderable[] = [...root.getChildren()].reverse()
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node instanceof TextareaRenderable) return node
    const children = node.getChildren()
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push(children[i]!)
    }
  }
  return undefined
}

function normalizeDir(dir: string | undefined | null): string {
  return (dir ?? "").replace(/\/+$/, "")
}

export default Plugin.define({
  id: "nvim-bridge",
  setup(context) {
    // Track the live composer container for each mounted session composer.
    const composers = new Map<string, () => TextareaRenderable | undefined>()
    let lastComposer: (() => TextareaRenderable | undefined) | undefined

    const matchesTarget = (sessionID: string | null | undefined, cwd: string | null | undefined): boolean => {
      const route = context.ui.router.current()
      if (sessionID) {
        if (route.type === "session" && route.sessionID === sessionID) return true
        if (composers.has(sessionID)) return true
        return false
      }
      // No specific sessionID: accept if this TUI's directory matches cwd (or is a parent/child).
      if (!cwd) return true
      const loc = context.location ?? context.data.location.default()
      const tuiDir = normalizeDir((loc as { directory?: string } | undefined)?.directory)
      const nvimDir = normalizeDir(cwd)
      if (!tuiDir || !nvimDir) return true
      return tuiDir === nvimDir || nvimDir.startsWith(tuiDir + "/") || tuiDir.startsWith(nvimDir + "/")
    }

    const resolveInput = (sessionID: string | null | undefined): TextareaRenderable | undefined => {
      if (sessionID) {
        const direct = composers.get(sessionID)?.()
        if (direct) return direct
      }
      const route = context.ui.router.current()
      if (route.type === "session") {
        const active = composers.get(route.sessionID)?.()
        if (active) return active
      }
      return lastComposer?.()
    }

    const applyAppend = (input: TextareaRenderable, text: string, mode: string) => {
      const existing = input.plainText ?? ""
      if (mode === "replace_command") {
        const rest = existing.replace(/^\/\S*\s*/, "")
        input.setText(text + rest)
        input.gotoBufferEnd()
        return
      }
      const multiline = text.includes("\n")
      let prefix = ""
      if (existing.length > 0) {
        if (multiline) {
          prefix = existing.endsWith("\n") ? "" : "\n"
        } else if (!/\s$/.test(existing)) {
          prefix = " "
        }
      }
      const suffix = multiline ? (text.endsWith("\n") ? "" : "\n") : text.endsWith(" ") ? "" : " "
      input.gotoBufferEnd()
      input.insertText(prefix + text + suffix)
    }

    const stopSlot = context.ui.slot({
      append: "session.composer.top",
      render: (props) => {
        let anchor: BoxRenderable | undefined
        const lookup = () => findComposerInput(anchor?.parent)
        composers.set(props.sessionID, lookup)
        lastComposer = lookup
        onCleanup(() => {
          if (composers.get(props.sessionID) === lookup) {
            composers.delete(props.sessionID)
          }
        })
        return <box ref={(node) => { anchor = node }} visible={false} />
      },
    })

    const rpc = context.client.rpc(NvimBridge)
    const stopEvents = rpc.events.on("promptAppend", (event) => {
      const payload = event.data as {
        text?: string
        mode?: string
        sessionID?: string | null
        cwd?: string | null
      }
      const text = typeof payload?.text === "string" ? payload.text : ""
      if (!text) return
      if (!matchesTarget(payload.sessionID, payload.cwd)) return
      const textarea = resolveInput(payload.sessionID)
      if (!textarea) return
      applyAppend(textarea, text, payload.mode ?? "append")
      const preview = text.split("\n")[0]?.slice(0, 60) ?? ""
      context.ui.toast.show({
        title: "Neovim",
        message: `Added ${preview}`,
        variant: "info",
        duration: 2000,
      })
    })

    return () => {
      stopEvents()
      stopSlot()
    }
  },
})
