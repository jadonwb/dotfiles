import { Plugin } from "@opencode/plugin/tui"
import type { Context, PanelInput } from "@opencode/plugin/tui/context"
import type { SessionMessageAssistantTool, SessionMessageInfo } from "@opencode/client"
import {
  SyntaxStyle,
  TextAttributes,
  type BoxRenderable,
  type ScrollBoxRenderable,
  type TextareaRenderable,
} from "@opentui/core"
import { createEffect, createSignal, For, on, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"

// Replaces the built-in opencode.btw plugin, which is disabled in cli.json.
const PANEL = "jadon.side-chat"
const MAX_HISTORY_TURNS = 8
const MAX_SUMMARY_CHARS = 3_000
const MAX_DIALOGUE_CHARS = 9_000
const MAX_MESSAGE_CHARS = 2_000
const MAX_ACTIVITY_ITEMS = 20
// Listed first in the model picker: the subscription that runs workers.
const PREFERRED_PROVIDER = "opencode-go"

// Global and navigation keybinds that can be overridden in cli.json via options.keys.
// Panel-local single-letter keys (a, m, f, x, g/G, esc/q) stay fixed.
const DEFAULT_KEYS = {
  ask: "alt+a",
  toggle: "alt+l",
  focus: "alt+f",
  model: "alt+m",
  resetWidth: "alt+0",
  scrollUp: "alt+k",
  scrollDown: "alt+j",
  messagePrevious: "alt+shift+k",
  messageNext: "alt+shift+j",
} as const
type ConfigurableKeys = Record<keyof typeof DEFAULT_KEYS, string | false>

type PermissionRule = { action: string; resource: string; effect: "allow" | "deny" | "ask" }

const INSTRUCTIONS = [
  "The user is asking a quick side question about their current session.",
  "Treat the provided main conversation context as reference only; the side question is your sole task.",
  "Answer directly and concisely in markdown.",
  "You may use read-only lookups (read, glob, grep, webfetch, websearch) when the answer depends on a current fact or a workspace file.",
  "Do not modify files, run shell commands, start subagents, or take any other action.",
  "Do not continue or complete work from the main conversation.",
].join(" ")

// Rules apply in order and the last match wins. Broad deny first, read-only
// allows next, and `.env` denies last so broad read cannot expose secrets.
const READ_ONLY_PERMISSIONS: PermissionRule[] = [
  { action: "*", resource: "*", effect: "deny" },
  { action: "read", resource: "*", effect: "allow" },
  { action: "glob", resource: "*", effect: "allow" },
  { action: "grep", resource: "*", effect: "allow" },
  { action: "webfetch", resource: "*", effect: "allow" },
  { action: "websearch", resource: "*", effect: "allow" },
  { action: "read", resource: "*.env", effect: "deny" },
  { action: "read", resource: "*.env.*", effect: "deny" },
  { action: "read", resource: "*.env.example", effect: "allow" },
  { action: "external_directory", resource: "*", effect: "deny" },
]

type Turn = { question: string; answer: string; at: number }
type SideModel = { providerID: string; id: string; variant?: string }
type StoredThread = {
  turns: Turn[]
  sessionID?: string
  model?: SideModel
}
type StoredState = { threads: Record<string, StoredThread> }
type LiveThread = {
  pending?: string
  streaming?: string
  error?: string
}

export default Plugin.define({
  id: "jadon.side-chat",
  setup(context) {
    const [stored, updateStored] = context.storage.store<StoredState>("aside", { initial: { threads: {} } })
    // Transient streaming/pending/error state stays in memory so streaming deltas
    // never hammer persisted storage and a restart cannot leave `/side` wedged.
    const [live, setLive] = createStore<Record<string, LiveThread>>({})
    const [panelFocused, setPanelFocused] = createSignal(false)
    const [dialogOpen, setDialogOpen] = createSignal(false)
    const [pickerOpen, setPickerOpen] = createSignal(false)
    let focusPanelAction: (() => void) | undefined
    let focusTimer: ReturnType<typeof setTimeout> | undefined

    const overrides = (context.options.keys ?? {}) as Record<string, string | false>
    const resolveKey = (name: keyof typeof DEFAULT_KEYS): string | false =>
      overrides[name] !== undefined ? overrides[name] : DEFAULT_KEYS[name]
    const keys: ConfigurableKeys = {
      ask: resolveKey("ask"),
      toggle: resolveKey("toggle"),
      focus: resolveKey("focus"),
      model: resolveKey("model"),
      resetWidth: resolveKey("resetWidth"),
      scrollUp: resolveKey("scrollUp"),
      scrollDown: resolveKey("scrollDown"),
      messagePrevious: resolveKey("messagePrevious"),
      messageNext: resolveKey("messageNext"),
    }

    const theme = context.theme
    const syntax = SyntaxStyle.fromStyles(
      {
        default: { fg: theme.text.base },
        comment: { fg: theme.syntax.comment },
        keyword: { fg: theme.syntax.keyword },
        function: { fg: theme.syntax.function },
        variable: { fg: theme.syntax.variable },
        string: { fg: theme.syntax.string },
        number: { fg: theme.syntax.number },
        type: { fg: theme.syntax.type },
        operator: { fg: theme.syntax.operator },
        punctuation: { fg: theme.syntax.punctuation },
      },
      context.renderer.nativeScene,
    )

    const resetPanelWidth = () => {
      const root = process.env.XDG_STATE_HOME ?? `${homedir()}/.local/state`
      const file = `${root}/opencode/${context.app.channel}/tui/layout.json`
      try {
        const data = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>
        delete data.paneWidth
        delete data.terminalWidth
        writeFileSync(`${file}.tmp`, JSON.stringify(data))
        renameSync(`${file}.tmp`, file)
      } catch {
        // No saved width; the panel already uses the default.
      }
    }

    // Each main session maps to at most one lightweight archived side session.
    const sideToMain = new Map<string, string>()
    for (const [mainSessionID, thread] of Object.entries(stored.threads)) {
      if (thread.sessionID) sideToMain.set(thread.sessionID, mainSessionID)
    }
    const streamParts = new Map<string, Map<number, string>>()

    type ModelEntry = NonNullable<ReturnType<Context["data"]["location"]["model"]["list"]>>[number]
    const [modelVersion, setModelVersion] = createSignal(0)
    let cachedModels: ModelEntry[] = []
    let cachedProviders = new Map<string, string>()

    const normalizeModel = (model: SideModel): SideModel => ({
      providerID: model.providerID,
      id: model.id,
      variant: model.variant && model.variant !== "default" ? model.variant : undefined,
    })

    const sessionModel = (sessionID: string): SideModel | undefined => {
      const model = context.data.session.get(sessionID)?.model
      if (model) return normalizeModel({ providerID: model.providerID, id: model.id, variant: model.variant })
      const current = context.ui.model.current()
      if (!current) return undefined
      return normalizeModel({ providerID: current.providerID, id: current.modelID, variant: current.variant })
    }

    const sessionDirectory = (sessionID: string) =>
      context.data.session.get(sessionID)?.location?.directory ?? context.location?.directory

    const sessionLocation = (sessionID: string) => {
      const directory = sessionDirectory(sessionID)
      return directory ? { directory } : undefined
    }

    const loadModelList = async (sessionID: string) => {
      const location = sessionLocation(sessionID) ?? context.location
      await Promise.all([
        context.data.location.model.sync(location),
        context.data.location.provider.sync(location),
      ])
      const models = context.data.location.model.list(location) ?? []
      const providers = new Map(
        (context.data.location.provider.list(location) ?? []).map((provider) => [provider.id, provider.name]),
      )
      cachedModels = models
      cachedProviders = providers
      setModelVersion((v) => v + 1)
      return { models, providers }
    }

    const modelLabel = (ref: SideModel | undefined) => {
      if (!ref) return undefined
      void modelVersion()
      const model = cachedModels.find((entry) => entry.providerID === ref.providerID && entry.id === ref.id)
      const name = model?.name ?? `${cachedProviders.get(ref.providerID) ?? ref.providerID}/${ref.id}`
      return ref.variant ? `${name} #${ref.variant}` : name
    }

    const sideModelLabel = (sessionID: string) =>
      modelLabel(stored.threads[sessionID]?.model ?? sessionModel(sessionID))

    const pickModel = async (
      sessionID: string,
      current: SideModel | undefined,
    ): Promise<SideModel | null | undefined> => {
      const { models, providers } = await loadModelList(sessionID)
      const available = models.filter(
        (model) => model.enabled && (model as ModelEntry & { type?: string }).type !== "image",
      )
      if (!available.length) {
        context.ui.toast.show({ message: "No models available", variant: "warning" })
        return undefined
      }

      const rank = (providerID: string) => (providerID === PREFERRED_PROVIDER ? 0 : 1)
      const options = available
        .toSorted(
          (a, b) =>
            rank(a.providerID) - rank(b.providerID) ||
            (providers.get(a.providerID) ?? a.providerID).localeCompare(
              providers.get(b.providerID) ?? b.providerID,
            ) ||
            a.name.localeCompare(b.name),
        )
        .map((model) => ({
          title: model.name,
          value: `${model.providerID}/${model.id}`,
          category: providers.get(model.providerID) ?? model.providerID,
        }))

      let reset = false
      const selected = await context.ui.dialog.select<string>({
        title: "Side chat model",
        placeholder: "Search",
        current: current ? `${current.providerID}/${current.id}` : undefined,
        options,
        actions: [
          {
            bind: "ctrl+d",
            title: "Use main model",
            side: "right",
            selection: "none",
            onTrigger: () => {
              reset = true
              context.ui.dialog.clear()
            },
          },
        ],
      })
      if (reset) return null
      if (!selected) return undefined

      const slash = selected.indexOf("/")
      const providerID = selected.slice(0, slash)
      const id = selected.slice(slash + 1)
      const model = models.find((entry) => entry.providerID === providerID && entry.id === id)
      if (!model) return undefined

      let variant: string | undefined
      if (model.variants?.length) {
        let resetVariant = false
        const currentVariant =
          current && current.providerID === providerID && current.id === id ? current.variant : undefined
        const chosen = await context.ui.dialog.select<string>({
          title: "Side chat variant",
          placeholder: "Search",
          current: currentVariant ?? "",
          options: [
            { title: "Default", value: "" },
            ...model.variants.map((entry) => ({ title: entry.id, value: entry.id })),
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
        if (resetVariant) variant = undefined
        else if (chosen === undefined) return undefined
        else variant = chosen || undefined
      }
      return { providerID, id, variant }
    }

    const setSideModel = async (sessionID: string, model: SideModel | null) => {
      const target = model ?? sessionModel(sessionID)
      const sideSessionID = stored.threads[sessionID]?.sessionID

      if (sideSessionID && target) {
        try {
          await context.client.session.switchModel({ sessionID: sideSessionID, model: target })
        } catch (cause) {
          context.ui.toast.show({
            title: "Side chat model",
            message: errorMessage(cause),
            variant: "error",
          })
          return
        }
      }

      await updateStored((draft) => {
        const thread = draft.threads[sessionID] ?? (draft.threads[sessionID] = { turns: [] })
        if (model) thread.model = model
        else delete thread.model
      })

      const label = modelLabel(target)
      context.ui.toast.show({
        message: model
          ? `Side chat model: ${label ?? `${model.providerID}/${model.id}`}`
          : `Side chat model: main session (${label ?? "session model"})`,
        variant: "success",
      })
    }

    const chooseModel = async (sessionID: string) => {
      setPickerOpen(true)
      try {
        return await pickModel(sessionID, stored.threads[sessionID]?.model)
      } finally {
        setPickerOpen(false)
      }
    }

    const pickSideModel = async (sessionID: string) => {
      try {
        const picked = await chooseModel(sessionID)
        if (picked === undefined) return
        await setSideModel(sessionID, picked)
      } catch (cause) {
        context.ui.toast.show({
          title: "Side chat model",
          message: errorMessage(cause),
          variant: "error",
        })
      }
    }

    const mergedStream = (sideSessionID: string) => {
      const parts = streamParts.get(sideSessionID)
      if (!parts) return ""
      return [...parts.entries()]
        .sort(([left], [right]) => left - right)
        .map(([, text]) => text)
        .join("\n\n")
    }

    const updateStream = (sideSessionID: string, ordinal: number, text: string, replace: boolean) => {
      const mainSessionID = sideToMain.get(sideSessionID)
      if (!mainSessionID || !live[mainSessionID]?.pending) return
      const parts = streamParts.get(sideSessionID) ?? new Map<number, string>()
      streamParts.set(sideSessionID, parts)
      parts.set(ordinal, replace ? text : (parts.get(ordinal) ?? "") + text)
      setLive(mainSessionID, "streaming", mergedStream(sideSessionID))
    }

    const finishSide = (sideSessionID: string, error?: string) => {
      const mainSessionID = sideToMain.get(sideSessionID)
      if (!mainSessionID) return
      const question = live[mainSessionID]?.pending
      const answer = mergedStream(sideSessionID).trim()
      streamParts.delete(sideSessionID)

      setLive(mainSessionID, {
        pending: undefined,
        streaming: undefined,
        error,
      })

      if (!error && question && answer) {
        void updateStored((draft) => {
          const thread = draft.threads[mainSessionID] ?? (draft.threads[mainSessionID] = { turns: [] })
          thread.turns.push({ question, answer, at: Date.now() })
        })
      }
    }

    const stops = [
      context.data.on("session.text.delta", (event) => {
        if (!sideToMain.has(event.data.sessionID)) return
        updateStream(event.data.sessionID, event.data.ordinal, event.data.delta, false)
      }),
      context.data.on("session.text.ended", (event) => {
        if (!sideToMain.has(event.data.sessionID)) return
        updateStream(event.data.sessionID, event.data.ordinal, event.data.text, true)
      }),
      context.data.on("session.execution.succeeded", (event) => {
        if (!sideToMain.has(event.data.sessionID)) return
        finishSide(event.data.sessionID)
      }),
      context.data.on("session.execution.failed", (event) => {
        if (!sideToMain.has(event.data.sessionID)) return
        finishSide(event.data.sessionID, errorMessage(event.data.error))
      }),
      context.data.on("session.execution.interrupted", (event) => {
        if (!sideToMain.has(event.data.sessionID)) return
        finishSide(event.data.sessionID, "Side question interrupted")
      }),
    ]

    const dropSide = async (sideSessionID: string | undefined) => {
      if (!sideSessionID) return
      sideToMain.delete(sideSessionID)
      streamParts.delete(sideSessionID)
      await context.client.session.interrupt({ sessionID: sideSessionID }).catch(() => undefined)
      await context.client.session.remove({ sessionID: sideSessionID }).catch(() => undefined)
    }

    // Create a fresh lightweight archived session with read-only permissions, or
    // reuse the existing side session for follow-up turns.
    const ensureSideSession = async (mainSessionID: string, model: SideModel | undefined) => {
      const currentSessionID = stored.threads[mainSessionID]?.sessionID
      if (currentSessionID) {
        const existing = await context.client.session.get({ sessionID: currentSessionID }).catch(
          () => undefined,
        )
        if (existing) {
          await context.client.session.update({
            sessionID: currentSessionID,
            permissions: READ_ONLY_PERMISSIONS,
          })
          sideToMain.set(currentSessionID, mainSessionID)
          return { id: currentSessionID, created: false as const }
        }
        sideToMain.delete(currentSessionID)
      }

      const title = `${context.data.session.get(mainSessionID)?.title ?? "Session"} - side chat`
      const created = await context.client.session.create({
        title,
        model,
        location: sessionLocation(mainSessionID),
        permissions: READ_ONLY_PERMISSIONS,
        metadata: { sideChat: true, mainSessionID },
      })
      await context.client.session
        .update({ sessionID: created.id, archived: true })
        .catch(() => undefined)
      sideToMain.set(created.id, mainSessionID)
      return { id: created.id, created: true as const }
    }

    const loadMainMessages = async (mainSessionID: string) => {
      let messages = context.data.session.message.list(mainSessionID) ?? []
      if (!messages.length) {
        await context.data.session.message.sync(mainSessionID).catch(() => undefined)
        messages = context.data.session.message.list(mainSessionID) ?? []
      }
      return messages
    }

    const closeSide = async (sessionID: string) => {
      const sideSessionID = stored.threads[sessionID]?.sessionID
      setLive(sessionID, { pending: undefined, streaming: undefined, error: undefined })
      await dropSide(sideSessionID)
      await updateStored((draft) => {
        delete draft.threads[sessionID]
      })
      context.ui.panel.close()
    }

    // The panel takes focus when it opens. Return focus to the session prompt so
    // the user can keep working while the side question stays visible.
    const focusSession = () => {
      if (focusTimer) clearTimeout(focusTimer)
      focusTimer = setTimeout(() => {
        focusTimer = undefined
        setPanelFocused(false)
        try {
          context.keymap.dispatch("pane.focus.left")
        } catch {
          // Unavailable on narrow fullscreen panels.
        }
      }, 50)
    }

    const openPanel = (focusPanel = false) => {
      if (!context.ui.panel.open(PANEL, { presentation: "panel" })) return false
      if (!focusPanel) focusSession()
      return true
    }

    const askQuestion = (title: string, placeholder: string, model?: string) =>
      new Promise<{ text: string; newChat: boolean } | undefined>((resolve) => {
        let settled = false
        const finish = (value?: { text: string; newChat: boolean }) => {
          if (settled) return
          settled = true
          context.ui.dialog.clear()
          resolve(value)
        }
        context.ui.dialog.show(
          () => (
            <AskDialog
              context={context}
              title={title}
              placeholder={placeholder}
              model={model}
              onSubmit={(text, newChat) => finish({ text, newChat })}
              onCancel={() => finish(undefined)}
            />
          ),
          () => finish(undefined),
        )
        // `show` resets dialog size and centering; apply after stack replacement.
        context.ui.dialog.set({ size: "large", centered: true })
      })

    const ask = async (input?: string) => {
      const route = context.ui.router.current()
      if (route.type !== "session") {
        context.ui.toast.show({ message: "Open a session first", variant: "warning" })
        return
      }

      const sessionID = route.sessionID
      const current = stored.threads[sessionID]
      if (live[sessionID]?.pending) {
        context.ui.toast.show({ message: "A side question is already running", variant: "warning" })
        return
      }

      const keepPanelFocus = panelFocused()
      const parsed = parseSideInput(input)
      if (parsed.error) {
        context.ui.toast.show({ message: parsed.error, variant: "error" })
        return
      }
      if (parsed.close) {
        await closeSide(sessionID)
        return
      }

      // `--model` without a value opens the picker before the question dialog.
      let picked: SideModel | null | undefined
      if (parsed.pick) {
        try {
          picked = await chooseModel(sessionID)
        } catch (cause) {
          context.ui.toast.show({ title: "Side chat model", message: errorMessage(cause), variant: "error" })
          return
        }
      }
      if (parsed.pick && picked === undefined) return
      const chosen = picked !== undefined ? picked : parsed.model

      if (!cachedModels.length) await loadModelList(sessionID).catch(() => undefined)

      const canContinue = !parsed.reset && Boolean(current?.turns.length)
      let question = parsed.question
      let newChat = false
      if (!question) {
        const previewPin = chosen !== undefined ? chosen : !parsed.reset ? current?.model : undefined
        const preview = modelLabel(
          chosen === null ? sessionModel(sessionID) : (previewPin ?? sessionModel(sessionID)),
        )
        setDialogOpen(true)
        try {
          const answer = await askQuestion(
            "/side",
            canContinue ? "Continue the side question" : "Ask anything",
            preview,
          )
          question = answer?.text
          newChat = answer?.newChat ?? false
        } finally {
          setDialogOpen(false)
        }
      }
      if (!question) return

      const continuing = canContinue && !newChat
      const startsNew = Boolean(parsed.reset || newChat)
      const prior = continuing ? (current?.turns ?? []) : []
      const previousSession = !continuing ? current?.sessionID : undefined
      const modelRef =
        chosen !== undefined
          ? (chosen ?? sessionModel(sessionID))
          : startsNew
            ? sessionModel(sessionID)
            : (current?.model ?? sessionModel(sessionID))

      setLive(sessionID, { pending: question, streaming: "", error: undefined })
      await updateStored((draft) => {
        const thread = draft.threads[sessionID] ?? (draft.threads[sessionID] = { turns: [] })
        if (!continuing) {
          thread.turns = []
          delete thread.sessionID
        }
        if (startsNew) delete thread.model
        if (chosen !== undefined) {
          if (chosen) thread.model = chosen
          else delete thread.model
        }
      })

      openPanel(keepPanelFocus)

      try {
        const side = await ensureSideSession(sessionID, modelRef)
        await updateStored((draft) => {
          const thread = draft.threads[sessionID]
          if (thread) thread.sessionID = side.id
        })
        if (previousSession && previousSession !== side.id) void dropSide(previousSession)

        // Apply model on reused sessions (fresh sessions already received `model`).
        if (!side.created && modelRef) {
          await context.client.session.switchModel({ sessionID: side.id, model: modelRef })
        }
        if (chosen !== undefined) {
          const label = modelLabel(modelRef)
          context.ui.toast.show({
            message: chosen
              ? `Side chat model: ${label ?? `${chosen.providerID}/${chosen.id}`}`
              : `Side chat model: main session (${label ?? "session model"})`,
            variant: "success",
          })
        }

        let prompt: string
        if (side.created) {
          const messages = await loadMainMessages(sessionID)
          const brief = buildContextBrief(messages, context)
          prompt = buildInitialPrompt(brief, prior, question)
        } else {
          prompt = buildFollowupPrompt(question)
        }

        await context.client.session.prompt({ sessionID: side.id, text: prompt })
        // Prompting unarchives a session, so hide it again while the turn runs.
        await context.client.session
          .update({ sessionID: side.id, archived: true })
          .catch(() => undefined)
      } catch (cause) {
        if (previousSession) void dropSide(previousSession)
        const message = errorMessage(cause)
        setLive(sessionID, { pending: undefined, streaming: undefined, error: message })
        context.ui.toast.show({ title: "Side question failed", message, variant: "error" })
      }
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "session.aside",
          title: "Ask side chat question",
          group: "Session",
          palette: true,
          bind: keys.ask,
          slash: { name: "side", arguments: true },
          enabled: () => !pickerOpen(),
          run: (input) => ask(input),
        },
        {
          id: "session.aside.model",
          title: "Set side chat model",
          group: "Session",
          palette: true,
          bind: keys.model,
          enabled: () => {
            if (pickerOpen()) return false
            const route = context.ui.router.current()
            return route.type === "session" && !live[route.sessionID]?.pending
          },
          run: () => {
            const route = context.ui.router.current()
            if (route.type !== "session") {
              context.ui.toast.show({ message: "Open a session first", variant: "warning" })
              return
            }
            void pickSideModel(route.sessionID)
          },
        },
        {
          id: "session.aside.toggle",
          title: "Toggle side chat panel",
          group: "Session",
          palette: true,
          bind: keys.toggle,
          enabled: () => !pickerOpen(),
          run: () => {
            const route = context.ui.router.current()
            if (route.type !== "session") {
              context.ui.toast.show({ message: "Open a session first", variant: "warning" })
              return
            }
            if (context.ui.panel.current()?.name === PANEL) {
              context.ui.panel.close()
              return
            }
            const thread = stored.threads[route.sessionID]
            const runtime = live[route.sessionID]
            if (!thread?.turns.length && !runtime?.pending && !runtime?.error) {
              context.ui.toast.show({ message: "Ask /side first", variant: "warning" })
              return
            }
            openPanel(true)
            void loadModelList(route.sessionID).catch(() => undefined)
          },
        },
        {
          id: "session.aside.resetwidth",
          title: "Reset panel width to default",
          group: "Session",
          bind: keys.resetWidth,
          palette: true,
          enabled: () => context.ui.panel.current()?.name === PANEL,
          run: resetPanelWidth,
        },
        {
          id: "session.aside.focus",
          title: "Toggle side chat focus",
          group: "Session",
          palette: true,
          bind: keys.focus,
          enabled: () => context.ui.panel.current()?.name === PANEL,
          run: () => {
            if (panelFocused()) {
              focusSession()
              return
            }
            if (focusPanelAction) {
              focusPanelAction()
              return
            }
            try {
              context.keymap.dispatch("pane.focus.right")
            } catch {
              // Unavailable on narrow fullscreen panels.
            }
          },
        },
      ],
    }))

    context.ui.slot({
      append: "prompt.footer.status",
      render: (input) => {
        const pending = () => (input.sessionID ? live[input.sessionID]?.pending : undefined)
        return (
          <Show when={pending()}>
            <text fg={theme.hue.interactive[200]}>/side</text>
          </Show>
        )
      },
    })

    context.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show when={panel.name === PANEL}>
          <AsidePanel
            context={context}
            panel={panel}
            stored={stored}
            live={live}
            syntax={syntax}
            theme={theme}
            onAsk={() => void ask()}
            onClose={() => void closeSide(panel.sessionID)}
            onFocus={setPanelFocused}
            onReady={(focus) => (focusPanelAction = focus)}
            onModel={() => void pickSideModel(panel.sessionID)}
            modelLabel={() => sideModelLabel(panel.sessionID)}
            dialogOpen={() => dialogOpen() || pickerOpen()}
            keys={keys}
          />
        </Show>
      ),
    })

    return () => {
      if (focusTimer) clearTimeout(focusTimer)
      for (const stop of stops) stop()
      syntax.destroy()
    }
  },
})

// ---------------------------------------------------------------------------
// Deterministic context brief & prompt builders

function buildContextBrief(messages: readonly SessionMessageInfo[], context: Context): string {
  if (!messages.length) return ""

  // Start after the latest completed compaction so we don't repeat old history.
  let startIndex = 0
  let summary = ""
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.type === "compaction" && msg.status === "completed") {
      summary = trimBlock(msg.summary ?? "", MAX_SUMMARY_CHARS)
      startIndex = i + 1
      break
    }
  }

  const recent = messages.slice(startIndex)
  const dialogue: string[] = []
  let dialogueChars = 0
  const activity: string[] = []
  const seenActivity = new Set<string>()

  const pushActivity = (entry: string) => {
    if (!entry || seenActivity.has(entry) || activity.length >= MAX_ACTIVITY_ITEMS) return
    seenActivity.add(entry)
    activity.push(entry)
  }

  // Walk newest-first so the most recent turns and files always survive the cap.
  for (let i = recent.length - 1; i >= 0; i--) {
    const msg = recent[i]
    if (msg.type === "user") {
      const text = trimBlock(msg.text ?? "", MAX_MESSAGE_CHARS)
      if (!text) continue
      const block = `User: ${text}`
      if (dialogueChars + block.length <= MAX_DIALOGUE_CHARS) {
        dialogue.push(block)
        dialogueChars += block.length
      }
      continue
    }
    if (msg.type !== "assistant") continue

    const textParts: string[] = []
    for (const part of msg.content) {
      if (part.type === "text") {
        const trimmed = part.text.trim()
        if (trimmed) textParts.push(trimmed)
      } else if (part.type === "tool") {
        const line = briefToolActivity(part.name, part.state, context)
        if (line) pushActivity(line)
      }
    }

    const joined = trimBlock(textParts.join("\n\n"), MAX_MESSAGE_CHARS)
    if (!joined) continue
    const block = `Assistant: ${joined}`
    if (dialogueChars + block.length <= MAX_DIALOGUE_CHARS) {
      dialogue.push(block)
      dialogueChars += block.length
    }
  }

  dialogue.reverse()
  activity.reverse()

  const sections: string[] = []
  if (summary) sections.push(`## Earlier conversation summary\n${summary}`)
  if (dialogue.length) sections.push(`## Recent conversation\n${dialogue.join("\n\n")}`)
  if (activity.length) sections.push(`## Recent workspace activity\n${activity.map((item) => `- ${item}`).join("\n")}`)
  return sections.join("\n\n")
}

function briefToolActivity(
  name: string,
  state: SessionMessageAssistantTool["state"],
  context: Context,
): string | undefined {
  const input = typeof state.input === "object" && state.input !== null ? (state.input as Record<string, unknown>) : {}
  const metadata = state.status === "streaming" ? undefined : state.metadata
  const statusTag = state.status === "error" ? " (error)" : ""
  const formatPath = (raw: unknown) => (typeof raw === "string" && raw ? context.ui.format.path(raw) : undefined)

  switch (name) {
    case "edit":
    case "apply_patch":
    case "patch": {
      const files = Array.isArray(metadata?.files) ? metadata.files : []
      const first = files[0] as Record<string, unknown> | undefined
      const path = formatPath(first?.file ?? first?.relativePath ?? input.path)
      return path ? `edited ${path}${statusTag}` : undefined
    }
    case "write": {
      const path = formatPath(input.path)
      return path ? `wrote ${path}${statusTag}` : undefined
    }
    case "read": {
      const path = formatPath(input.path)
      return path ? `read ${path}` : undefined
    }
    case "bash":
    case "shell": {
      const cmd = typeof input.command === "string" ? input.command.replace(/\s+/g, " ").trim() : ""
      if (!cmd) return undefined
      return `ran \`${cmd.length > 80 ? `${cmd.slice(0, 77)}…` : cmd}\`${statusTag}`
    }
    default:
      return undefined
  }
}

function trimBlock(text: string, maxChars: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= maxChars) return trimmed
  return `${trimmed.slice(0, maxChars - 1).trimEnd()}…`
}

function buildInitialPrompt(brief: string, prior: Turn[], question: string): string {
  const history = prior
    .slice(-MAX_HISTORY_TURNS)
    .map(
      (turn, index) =>
        `Side question ${index + 1}: ${turn.question}\nSide answer ${index + 1}: ${turn.answer}`,
    )
    .join("\n\n")

  return [
    INSTRUCTIONS,
    brief ? `<main-session-context>\n${brief}\n</main-session-context>` : undefined,
    history ? `Prior side conversation:\n\n${history}` : undefined,
    `${history ? "Follow-up side question" : "Side question"}: ${question}`,
  ]
    .filter((part): part is string => Boolean(part))
    .join("\n\n")
}

function buildFollowupPrompt(question: string): string {
  return `Follow-up side question (keep read-only and concise): ${question}`
}

// ---------------------------------------------------------------------------
// Slash input parsing

type SideParse = {
  question?: string
  reset?: boolean
  close?: boolean
  pick?: boolean
  model?: SideModel
  error?: string
}

function parseSideInput(input?: string): SideParse {
  const text = input?.trim()
  if (!text) return {}
  const tokens = text.split(/\s+/)
  let close = false
  let reset = false
  let pick = false
  let model: SideModel | undefined
  let index = 0
  while (index < tokens.length && tokens[index].startsWith("--")) {
    const token = tokens[index]
    if (token === "--close") {
      close = true
      index++
      continue
    }
    if (token === "--new") {
      reset = true
      index++
      continue
    }
    if (token === "--model") {
      const value = tokens[index + 1]
      if (value && !value.startsWith("--")) {
        const ref = parseModelRef(value)
        if (!ref) return { error: `Invalid model reference: ${value}` }
        model = ref
        index += 2
        continue
      }
      pick = true
      index++
      continue
    }
    return { error: `Unknown flag: ${token}. Use --new, --close, or --model.` }
  }
  return {
    close: close || undefined,
    reset: reset || undefined,
    pick: pick || undefined,
    model,
    question: tokens.slice(index).join(" ").trim() || undefined,
  }
}

function parseModelRef(value: string): SideModel | undefined {
  const [ref, rawVariant] = value.split("#")
  const slash = ref.indexOf("/")
  if (slash <= 0 || slash === ref.length - 1) return undefined
  const providerID = ref.slice(0, slash)
  const id = ref.slice(slash + 1)
  if (!providerID || !id) return undefined
  return {
    providerID,
    id,
    variant: rawVariant && rawVariant !== "default" ? rawVariant : undefined,
  }
}

// ---------------------------------------------------------------------------
// UI components

function AskDialog(props: {
  context: Context
  title: string
  placeholder: string
  model?: string
  onSubmit: (value: string, newChat: boolean) => void
  onCancel: () => void
}) {
  const dialogTheme = () => props.context.theme.surface("dialog")
  let textarea: TextareaRenderable | undefined
  const submit = (newChat: boolean) => {
    const text = textarea?.plainText.trim() ?? ""
    if (!text) return
    props.onSubmit(text, newChat)
  }

  onMount(() => {
    const timer = setTimeout(() => {
      if (!textarea || textarea.isDestroyed) return
      textarea.focus()
    }, 1)
    onCleanup(() => clearTimeout(timer))
  })

  props.context.keymap.layer(() => ({
    mode: "modal",
    target: () => textarea,
    priority: 10,
    enabled: () => Boolean(textarea) && !textarea!.isDestroyed,
    commands: [
      {
        id: "session.aside.dialog.new",
        bind: "ctrl+return",
        title: "Ask in a new side chat",
        group: "/side",
        run: () => submit(true),
      },
      {
        id: "session.aside.dialog.cancel",
        bind: "escape",
        title: "Cancel side question",
        group: "/side",
        run: () => props.onCancel(),
      },
    ],
  }))

  return (
    <box flexDirection="column" gap={1}>
      <box flexDirection="row" flexShrink={0} paddingLeft={3} paddingRight={3} gap={1}>
        <text attributes={TextAttributes.BOLD} fg={dialogTheme().text.base} flexGrow={1} wrapMode="none">
          {props.title}
        </text>
        <text fg={dialogTheme().text.muted} onMouseUp={() => props.onCancel()}>
          esc
        </text>
      </box>
      <box paddingLeft={3} paddingRight={3}>
        <textarea
          ref={(value) => (textarea = value)}
          width="100%"
          minHeight={6}
          maxHeight={12}
          wrapMode="word"
          placeholder={props.placeholder}
          placeholderColor={dialogTheme().text.muted}
          textColor={dialogTheme().text.formfield.base}
          focusedTextColor={dialogTheme().text.formfield.base}
          cursorColor={dialogTheme().text.base}
          onSubmit={() => submit(false)}
        />
      </box>
      <box
        flexDirection="row"
        flexShrink={0}
        paddingLeft={3}
        paddingRight={3}
        paddingTop={1}
        paddingBottom={1}
        gap={1}
        backgroundColor={dialogTheme().background.raised.high}
      >
        <text wrapMode="none" truncate flexGrow={1} flexShrink={1}>
          <span style={{ fg: dialogTheme().text.base }}>enter</span>
          <span style={{ fg: dialogTheme().text.muted }}> send   </span>
          <span style={{ fg: dialogTheme().text.base }}>ctrl+enter</span>
          <span style={{ fg: dialogTheme().text.muted }}> new   </span>
          <span style={{ fg: dialogTheme().text.base }}>shift+enter</span>
          <span style={{ fg: dialogTheme().text.muted }}> newline</span>
        </text>
        <Show when={props.model}>
          <text fg={dialogTheme().text.muted} wrapMode="none" truncate flexShrink={1}>
            {props.model}
          </text>
        </Show>
      </box>
    </box>
  )
}

function AsidePanel(props: {
  context: Context
  panel: PanelInput
  stored: StoredState
  live: Record<string, LiveThread>
  syntax: SyntaxStyle
  theme: Context["theme"]
  onAsk: () => void
  onClose: () => void
  onFocus: (focused: boolean) => void
  onReady: (focus: (() => void) | undefined) => void
  onModel: () => void
  modelLabel: () => string | undefined
  dialogOpen: () => boolean
  keys: ConfigurableKeys
}) {
  const thread = () => props.stored.threads[props.panel.sessionID]
  const runtime = () => props.live[props.panel.sessionID]
  const turns = () => thread()?.turns ?? []
  const [ready, setReady] = createSignal(false)
  const focused = () => props.panel.focused
  const keyColor = () => (focused() ? props.theme.text.base : props.theme.text.action.primary.disabled)
  const labelColor = () => (focused() ? props.theme.text.muted : props.theme.text.action.primary.disabled)
  const dim = () => (focused() ? undefined : TextAttributes.DIM)

  createEffect(() => props.onFocus(props.panel.focused))
  onMount(() => props.onReady(props.panel.focus))
  onCleanup(() => props.onReady(undefined))

  const header = () =>
    `${props.context.data.session.get(props.panel.sessionID)?.title ?? "Session"} - side chat`

  let scroll: ScrollBoxRenderable | undefined
  const maxScroll = () => Math.max(0, (scroll?.scrollHeight ?? 0) - (scroll?.viewport.height ?? 0))
  const resetScrollSettling = () => {
    const target = scroll as unknown as {
      resetScrollAccumulators?: () => void
      scrollAccel?: { reset?: () => void }
    }
    target?.resetScrollAccumulators?.()
    target?.scrollAccel?.reset?.()
  }
  const clampScrollBy = (delta: number) => {
    if (!scroll || scroll.isDestroyed) return
    const limit = maxScroll()
    const next = Math.max(0, Math.min(limit, scroll.scrollTop + delta))
    scroll.scrollTo(next)
    if (next === 0 || next === limit) resetScrollSettling()
  }

  let settleInterval: ReturnType<typeof setInterval> | undefined
  let settleFallback: ReturnType<typeof setTimeout> | undefined
  const clearSettle = () => {
    if (settleInterval) clearInterval(settleInterval)
    if (settleFallback) clearTimeout(settleFallback)
    settleInterval = undefined
    settleFallback = undefined
  }
  const settleBottom = () => {
    clearSettle()
    setReady(false)
    let tries = 0
    let settled = 0
    settleInterval = setInterval(() => {
      if (!scroll || scroll.isDestroyed) return
      if (scroll.scrollHeight <= 0 && tries < 30) {
        tries++
        return
      }
      scroll.scrollTo(maxScroll())
      if (settled++ < 2) return
      setReady(true)
      clearSettle()
    }, 16)
    settleFallback = setTimeout(() => {
      setReady(true)
      clearSettle()
    }, 800)
  }

  onMount(settleBottom)
  onCleanup(clearSettle)
  createEffect(
    on(
      () => props.panel.sessionID,
      () => {
        turnRows.clear()
        settleBottom()
      },
      { defer: true },
    ),
  )

  const turnRows = new Map<number, BoxRenderable>()
  let pendingRow: BoxRenderable | undefined
  const jumpMessage = (direction: 1 | -1) => {
    if (!scroll || scroll.isDestroyed) return
    const positions = [...turnRows.values(), pendingRow]
      .filter((row): row is BoxRenderable => Boolean(row) && !row.isDestroyed)
      .map((row) => scroll.scrollTop + row.y - scroll.viewport.y)
      .sort((left, right) => left - right)
    if (positions.length === 0) return
    const current = scroll.scrollTop
    const target =
      direction > 0
        ? positions.find((position) => position > current + 1)
        : [...positions].reverse().find((position) => position < current - 1)
    scroll.scrollTo(target ?? (direction > 0 ? scroll.scrollHeight : 0))
  }

  props.context.keymap.layer(() => ({
    mode: "global",
    priority: 10,
    enabled: () => props.panel.focused && !props.dialogOpen(),
    commands: [
      {
        id: "session.aside.ask",
        bind: "a",
        title: "Ask another side question",
        group: "/side",
        run: () => props.onAsk(),
      },
      {
        id: "session.aside.model.panel",
        bind: "m",
        title: "Set side chat model",
        group: "/side",
        enabled: () => !runtime()?.pending,
        run: () => props.onModel(),
      },
      {
        id: "session.aside.hide",
        bind: "escape,q",
        title: "Hide the side question panel",
        group: "/side",
        run: () => props.panel.close(),
      },
      {
        id: "session.aside.close",
        bind: "x",
        title: "Close permanently and delete side chat",
        group: "/side",
        run: () => props.onClose(),
      },
      {
        id: "session.aside.fullscreen",
        bind: "f",
        title: "Toggle side question fullscreen",
        group: "/side",
        run: () => props.panel.toggleFullscreen(),
      },
      {
        id: "session.aside.line.down",
        bind: props.keys.scrollDown,
        title: "Scroll side chat down",
        group: "/side",
        run: () => clampScrollBy(1),
      },
      {
        id: "session.aside.line.up",
        bind: props.keys.scrollUp,
        title: "Scroll side chat up",
        group: "/side",
        run: () => clampScrollBy(-1),
      },
      {
        id: "session.aside.message.next",
        bind: props.keys.messageNext,
        title: "Jump to next side question",
        group: "/side",
        run: () => jumpMessage(1),
      },
      {
        id: "session.aside.message.previous",
        bind: props.keys.messagePrevious,
        title: "Jump to previous side question",
        group: "/side",
        run: () => jumpMessage(-1),
      },
      {
        id: "session.aside.home",
        bind: "g,home",
        title: "Jump to top of side chat",
        group: "/side",
        run: () => {
          if (!scroll || scroll.isDestroyed) return
          scroll.scrollTo(0)
          resetScrollSettling()
        },
      },
      {
        id: "session.aside.end",
        bind: "shift+g,end",
        title: "Jump to bottom of side chat",
        group: "/side",
        run: () => {
          if (!scroll || scroll.isDestroyed) return
          scroll.scrollTo(scroll.scrollHeight)
          resetScrollSettling()
        },
      },
    ],
  }))

  return (
    <box
      flexDirection="column"
      flexGrow={1}
      minHeight={0}
      marginTop={-1}
      backgroundColor={props.theme.background.base}
    >
      <box flexDirection="row" flexShrink={0} paddingLeft={2} paddingRight={2} gap={1}>
        <text
          attributes={focused() ? TextAttributes.BOLD : TextAttributes.BOLD | TextAttributes.DIM}
          fg={keyColor()}
          flexGrow={1}
          wrapMode="none"
          truncate
        >
          {header()}
        </text>
      </box>

      <scrollbox
        ref={(value) => {
          scroll = value
          if (value) {
            value.handleKeyPress = () => false
            value.verticalScrollBar.handleKeyPress = () => false
            value.horizontalScrollBar.handleKeyPress = () => false
          }
        }}
        flexGrow={1}
        minHeight={0}
        focusable={false}
        stickyScroll
        stickyStart="bottom"
        opacity={ready() ? 1 : 0}
        verticalScrollbarOptions={{
          paddingLeft: 1,
          visible: true,
          trackOptions: {
            backgroundColor: "transparent",
            foregroundColor: props.theme.hue.neutral[700],
          },
        }}
      >
        <box
          flexDirection="column"
          gap={1}
          paddingLeft={2}
          paddingRight={2}
          paddingTop={1}
          backgroundColor={props.theme.background.base}
        >
          <For each={turns()}>
            {(turn, index) => (
              <TurnRow
                turn={turn}
                first={index() === 0}
                theme={props.theme}
                syntax={props.syntax}
                register={(node) => {
                  if (node) turnRows.set(turn.at, node)
                  else turnRows.delete(turn.at)
                }}
              />
            )}
          </For>
          <Show when={runtime()?.pending}>
            <box
              ref={(node) => (pendingRow = node)}
              flexDirection="column"
              gap={1}
              marginTop={turns().length ? 1 : 0}
            >
              <SideQuestion theme={props.theme} question={runtime()!.pending!} />
              <box paddingLeft={1} paddingRight={1}>
                <Show
                  when={runtime()?.streaming}
                  fallback={<text fg={props.theme.text.feedback.warning.base}>Thinking…</text>}
                >
                  <markdown
                    syntaxStyle={props.syntax}
                    content={runtime()!.streaming!}
                    streaming
                    conceal
                    internalBlockMode="top-level"
                    tableOptions={{ style: "grid", cellPaddingX: 1 }}
                    fg={props.theme.markdown.text}
                    bg={props.theme.background.base}
                  />
                </Show>
              </box>
            </box>
          </Show>
          <Show when={runtime()?.error}>
            <box paddingLeft={1}>
              <text fg={props.theme.text.feedback.error.base}>{runtime()!.error}</text>
            </box>
          </Show>
          <box height={1} flexShrink={0} />
        </box>
      </scrollbox>

      <box
        flexDirection="row"
        flexShrink={0}
        paddingLeft={2}
        paddingRight={2}
        paddingTop={1}
        paddingBottom={1}
        gap={1}
        backgroundColor={props.theme.decrease(props.theme.background.base)}
      >
        <text wrapMode="none" truncate flexGrow={1} flexShrink={1} attributes={dim()}>
          <span style={{ fg: keyColor() }}>a</span>
          <span style={{ fg: labelColor() }}> ask · </span>
          <span style={{ fg: keyColor() }}>m</span>
          <span style={{ fg: labelColor() }}> model · </span>
          {props.panel.presentation === "fullscreen" && (
            <>
              <span style={{ fg: keyColor() }}>f</span>
              <span style={{ fg: labelColor() }}> fullscreen · </span>
            </>
          )}
          <span style={{ fg: keyColor() }}>esc</span>
          <span style={{ fg: labelColor() }}> hide · </span>
          <span style={{ fg: keyColor() }}>x</span>
          <span style={{ fg: labelColor() }}> close</span>
        </text>
        <Show when={props.modelLabel()}>
          <text fg={labelColor()} attributes={dim()} wrapMode="none" truncate flexShrink={1}>
            {props.modelLabel()}
          </text>
        </Show>
      </box>
    </box>
  )
}

function TurnRow(props: {
  turn: Turn
  first: boolean
  theme: Context["theme"]
  syntax: SyntaxStyle
  register: (node: BoxRenderable | undefined) => void
}) {
  onCleanup(() => props.register(undefined))
  return (
    <box
      ref={(node) => props.register(node)}
      flexDirection="column"
      gap={1}
      marginTop={props.first ? 0 : 1}
    >
      <SideQuestion theme={props.theme} question={props.turn.question} />
      <box paddingLeft={1} paddingRight={1}>
        <markdown
          syntaxStyle={props.syntax}
          content={props.turn.answer}
          conceal
          internalBlockMode="top-level"
          tableOptions={{ style: "grid", cellPaddingX: 1 }}
          fg={props.theme.markdown.text}
          bg={props.theme.background.base}
        />
      </box>
    </box>
  )
}

function SideQuestion(props: { theme: Context["theme"]; question: string }) {
  return (
    <box
      border={["left"]}
      borderColor={props.theme.hue.interactive[200]}
      backgroundColor={props.theme.background.raised.base}
      paddingTop={1}
      paddingBottom={1}
      paddingLeft={2}
      paddingRight={2}
    >
      <text fg={props.theme.text.base}>{props.question}</text>
    </box>
  )
}

function errorMessage(cause: unknown) {
  if (cause instanceof Error) return cause.message
  if (typeof cause === "object" && cause !== null && "message" in cause) {
    const message = (cause as { message?: unknown }).message
    if (typeof message === "string" && message) return message
  }
  return String(cause)
}
