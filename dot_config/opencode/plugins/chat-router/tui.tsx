// `/chat-models` and `/chat-pin`: configure chat auto-router tier models and
// pin/unpin the active chat session, with a subtle footer status indicator.
import { Plugin } from "@opencode/plugin/tui"
import { Show, createEffect, createSignal } from "solid-js"
import {
  ChatRouter,
  DEFAULT_CLASSIFIER,
  DEFAULT_TIERS,
  tiers,
  type Tier,
} from "./rpc.ts"

const PREFERRED_PROVIDER = "opencode-go"

const LABELS: Record<Tier, string> = {
  quick: "Quick",
  standard: "Standard",
  deep: "Deep",
}

const SHORT_TIER: Record<Tier, string> = {
  quick: "quick",
  standard: "std",
  deep: "deep",
}

type SessionRouteState = {
  pinned: boolean
  lastTier: Tier | null
  lastModel: string | null
  confidence: number | null
}

function splitModelRef(ref: string): { base: string; variant?: string } {
  const hash = ref.indexOf("#")
  if (hash === -1) return { base: ref }
  return { base: ref.slice(0, hash), variant: ref.slice(hash + 1) || undefined }
}

export default Plugin.define({
  id: "personal.chat-router",
  setup(context) {
    const [statusBySession, setStatusBySession] = createSignal<Record<string, SessionRouteState>>({})

    const refreshStatus = async (sessionID: string) => {
      const location = context.location ?? context.data.location.default()
      const rpc = context.client.rpc(ChatRouter)
      try {
        const state = (await rpc.getSessionState({ sessionID }, { location })) as SessionRouteState
        setStatusBySession((prev) => ({ ...prev, [sessionID]: state }))
      } catch {
        // Ignore transient RPC errors when server reloads.
      }
    }

    const stops = [
      context.data.on("session.execution.succeeded", (event) => {
        const id = event.data?.sessionID
        if (typeof id === "string" && context.data.session.get(id)?.agent === "chat") {
          void refreshStatus(id)
        }
      }),
      context.data.on("session.model.switched", (event: any) => {
        const id = event.data?.sessionID
        if (typeof id === "string" && context.data.session.get(id)?.agent === "chat") {
          void refreshStatus(id)
        }
      }),
    ]

    const pickChatModels = async () => {
      const location = context.location ?? context.data.location.default()
      const rpc = context.client.rpc(ChatRouter)
      const config = (await rpc.getConfig({}, { location })) as {
        tiers: Record<Tier, string>
        overrides: Partial<Record<Tier, string>>
        classifier: string
        classifierOverride: string | null
      }

      const target = await context.ui.dialog.select<Tier | "classifier">({
        title: "Chat router models",
        options: [
          ...tiers.map((tier) => ({
            title: LABELS[tier],
            value: tier,
            description: config.tiers[tier] + (config.overrides[tier] ? "" : " (default)"),
          })),
          {
            title: "Classifier (decision model)",
            value: "classifier",
            description: config.classifier + (config.classifierOverride ? "" : " (default)"),
          },
        ],
      })
      if (!target) return

      await Promise.all([
        context.data.location.model.sync(location),
        context.data.location.provider.sync(location),
      ])
      const providers = new Map(
        (context.data.location.provider.list(location) ?? []).map((p) => [p.id, p.name]),
      )
      const rank = (providerID: string) => (providerID === PREFERRED_PROVIDER ? 0 : 1)
      const allModels = context.data.location.model.list(location) ?? []

      if (target === "classifier") {
        const decisionModels = allModels.filter(
          (m) => m.enabled && (m as { type?: string }).type === "decision",
        )
        const pool = decisionModels.length
          ? decisionModels
          : allModels.filter((m) => m.enabled && (m as { type?: string }).type !== "image")

        const options = pool
          .toSorted(
            (a, b) =>
              rank(a.providerID) - rank(b.providerID) ||
              (providers.get(a.providerID) ?? a.providerID).localeCompare(
                providers.get(b.providerID) ?? b.providerID,
              ) ||
              a.name.localeCompare(b.name),
          )
          .map((m) => ({
            title: m.name,
            value: `${m.providerID}/${m.id}`,
            category: providers.get(m.providerID) ?? m.providerID,
          }))

        let reset = false
        const selected = await context.ui.dialog.select<string>({
          title: "Chat classifier model",
          placeholder: "Search",
          current: config.classifier,
          options,
          actions: [
            {
              bind: "ctrl+d",
              title: "Reset default",
              side: "right",
              selection: "none",
              onTrigger: () => {
                reset = true
                context.ui.dialog.clear()
              },
            },
          ],
        })
        if (!selected && !reset) return
        await rpc.setClassifier({ model: reset ? null : selected }, { location })
        context.ui.toast.show({
          title: "Chat router",
          message: `Classifier: ${reset ? `${DEFAULT_CLASSIFIER} (default)` : selected}`,
          variant: "success",
        })
        return
      }

      const currentRef = splitModelRef(config.tiers[target])
      const chatModels = allModels.filter(
        (m) => m.enabled && (m as { type?: string }).type !== "image" && (m as { type?: string }).type !== "decision",
      )
      const options = chatModels
        .toSorted(
          (a, b) =>
            rank(a.providerID) - rank(b.providerID) ||
            (providers.get(a.providerID) ?? a.providerID).localeCompare(
              providers.get(b.providerID) ?? b.providerID,
            ) ||
            a.name.localeCompare(b.name),
        )
        .map((m) => ({
          title: m.name,
          value: `${m.providerID}/${m.id}`,
          category: providers.get(m.providerID) ?? m.providerID,
        }))

      let reset = false
      const selected = await context.ui.dialog.select<string>({
        title: `${LABELS[target]} tier model`,
        placeholder: "Search",
        current: currentRef.base,
        options,
        actions: [
          {
            bind: "ctrl+d",
            title: "Reset default",
            side: "right",
            selection: "none",
            onTrigger: () => {
              reset = true
              context.ui.dialog.clear()
            },
          },
        ],
      })
      if (!selected && !reset) return

      if (reset) {
        await rpc.setTier({ tier: target, model: null }, { location })
        context.ui.toast.show({
          title: "Chat router",
          message: `${LABELS[target]}: ${DEFAULT_TIERS[target]} (default)`,
          variant: "success",
        })
        return
      }

      const slash = selected!.indexOf("/")
      const providerID = selected!.slice(0, slash)
      const id = selected!.slice(slash + 1)
      const entry = chatModels.find((m) => m.providerID === providerID && m.id === id)
      let finalRef = selected!

      if (entry?.variants?.length) {
        let resetVariant = false
        const chosenVariant = await context.ui.dialog.select<string>({
          title: `${LABELS[target]} tier variant`,
          placeholder: "Search",
          current: currentRef.base === selected ? (currentRef.variant ?? "") : "",
          options: [
            { title: "Default", value: "" },
            ...entry.variants.map((v) => ({ title: v.id, value: v.id })),
          ],
          actions: [
            {
              bind: "ctrl+d",
              title: "Model default",
              side: "right",
              selection: "none",
              onTrigger: () => {
                resetVariant = true
                context.ui.dialog.clear()
              },
            },
          ],
        })
        if (!resetVariant && chosenVariant === undefined) return
        if (!resetVariant && chosenVariant) finalRef = `${selected}#${chosenVariant}`
      }

      await rpc.setTier({ tier: target, model: finalRef }, { location })
      context.ui.toast.show({
        title: "Chat router",
        message: `${LABELS[target]}: ${finalRef}`,
        variant: "success",
      })
    }

    const togglePin = async () => {
      const route = context.ui.router.current()
      if (route.type !== "session") {
        context.ui.toast.show({ message: "Open a chat session first", variant: "warning" })
        return
      }
      const session = context.data.session.get(route.sessionID)
      if (session?.agent !== "chat") {
        context.ui.toast.show({ message: "/chat-pin only applies to chat sessions", variant: "warning" })
        return
      }
      const location = context.location ?? context.data.location.default()
      const rpc = context.client.rpc(ChatRouter)
      const current = (await rpc.getSessionState({ sessionID: route.sessionID }, { location })) as SessionRouteState
      const next = await rpc.setPinned(
        { sessionID: route.sessionID, pinned: !current.pinned },
        { location },
      )
      await refreshStatus(route.sessionID)
      context.ui.toast.show({
        title: "Chat router",
        message: next.pinned
          ? "Session pinned: auto-routing disabled"
          : "Session unpinned: auto-routing active",
        variant: "success",
      })
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "personal.chat-router.models",
          title: "Configure chat router tier models",
          group: "Agent",
          palette: true,
          slash: { name: "chat-models" },
          run: () => {
            void pickChatModels().catch((error: unknown) =>
              context.ui.toast.show({
                title: "Chat router",
                message: error instanceof Error ? error.message : String(error),
                variant: "error",
              }),
            )
          },
        },
        {
          id: "personal.chat-router.pin",
          title: "Toggle chat auto-routing pin",
          group: "Agent",
          palette: true,
          slash: { name: "chat-pin" },
          run: () => {
            void togglePin().catch((error: unknown) =>
              context.ui.toast.show({
                title: "Chat router",
                message: error instanceof Error ? error.message : String(error),
                variant: "error",
              }),
            )
          },
        },
      ],
    }))

    context.ui.slot({
      append: "prompt.footer.status",
      render: (input) => {
        createEffect(() => {
          const id = input.sessionID
          if (id && context.data.session.get(id)?.agent === "chat" && !statusBySession()[id]) {
            void refreshStatus(id)
          }
        })

        const label = () => {
          const id = input.sessionID
          if (!id) return undefined
          if (context.data.session.get(id)?.agent !== "chat") return undefined
          const state = statusBySession()[id]
          if (state?.pinned) return "pinned"
          if (state?.lastTier) return `auto·${SHORT_TIER[state.lastTier]}`
          return "auto"
        }

        return (
          <Show when={label()}>
            {(text) => <text fg={context.theme.text.muted}>{text()}</text>}
          </Show>
        )
      },
    })

    return () => {
      for (const stop of stops) stop()
    }
  },
})
