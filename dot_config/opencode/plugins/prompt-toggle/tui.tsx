import { Plugin } from "@opencode/plugin/tui"
import { TextareaRenderable, type BoxRenderable, type Renderable } from "@opentui/core"
import { createEffect, createSignal, onCleanup, onMount } from "solid-js"

const DEFAULT_TOGGLE_KEY = "alt+space"

function findFocusableInput(root: Renderable): Renderable | undefined {
  let fallback: Renderable | undefined
  const stack: Renderable[] = [...root.getChildren()].reverse()
  while (stack.length > 0) {
    const node = stack.pop()!
    if (!node.visible) continue
    if (node instanceof TextareaRenderable && node.focusable) return node
    if (!fallback && node.focusable) fallback = node
    const children = node.getChildren()
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push(children[i]!)
    }
  }
  return fallback
}

export default Plugin.define({
  id: "jadon.prompt-toggle",
  setup(context) {
    const [hidden, setHidden] = createSignal(false)

    const overrides = (context.options.keys ?? {}) as Record<string, string | false | undefined>
    const toggleKey = overrides.toggle !== undefined ? overrides.toggle : DEFAULT_TOGGLE_KEY

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "session.prompt.toggle",
          title: "Toggle prompt box",
          group: "Session",
          bind: toggleKey || undefined,
          palette: true,
          enabled: () => context.ui.router.current().type === "session",
          run: () => setHidden((prev) => !prev),
        },
      ],
    }))

    // Automatically restore the composer if a permission prompt or form arrives while hidden.
    const unhide = () => {
      if (hidden()) setHidden(false)
    }
    const stops = [
      context.data.on("permission.asked" as never, unhide),
      context.data.on("form.created" as never, unhide),
    ]

    context.ui.slot({
      append: "session.composer.top",
      render: () => {
        let anchor: BoxRenderable | undefined
        let composerBox: Renderable | null = null
        let wasHidden = false

        const apply = (isHidden: boolean) => {
          composerBox ??= anchor?.parent ?? null
          if (!composerBox) return
          composerBox.visible = !isHidden
          if (wasHidden && !isHidden) {
            const box = composerBox
            queueMicrotask(() => {
              if (!hidden() && box.visible) {
                findFocusableInput(box)?.focus()
              }
            })
          }
          wasHidden = isHidden
        }

        onMount(() => apply(hidden()))
        createEffect(() => apply(hidden()))
        onCleanup(() => {
          if (composerBox && wasHidden) {
            composerBox.visible = true
          }
        })

        return <box ref={(node) => { anchor = node }} visible={false} />
      },
    })

    return () => {
      for (const stop of stops) stop()
    }
  },
})
