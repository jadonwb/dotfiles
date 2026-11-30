# Side chat panel

Replaces the built-in `opencode.btw` dialog (disabled in `cli.json` with `"-opencode.btw"`).

## Commands

| Command | Behavior |
| --- | --- |
| `/side <question>` | Starts a temporary side thread, or continues the existing one. |
| `/side --new <question>` | Deletes the current side session and starts over, clearing the model pin. |
| `/side --close` | Interrupts and deletes the side session, clears the thread, and closes the panel. |
| `/side --model <provider/model#variant>` | Pins the side chat to that model and optional variant. |
| `/side --model` | Opens the side chat model picker before asking. |

## How it works

Each main session gets at most one fresh, lightweight archived side session (`session.create`) instead of forking the full main session:

- On the first side question, the plugin builds a small deterministic context brief (~3K tokens max) straight from the main session's messages already in memory: the latest compaction summary (if any), the most recent user/assistant text turns, and a short list of recently edited/read files and shell commands.
- Follow-up turns reuse that same lightweight side session, so you can switch models freely without breaking the main session's prompt cache, paying to re-send 150K+ tokens of old tool outputs, or fighting compaction limits.
- Side sessions are hidden from the session list (re-archived on each prompt) and interrupted before deletion on `--new` or `--close`.
- Transient streaming/pending/error state lives in memory rather than persisted storage, so streaming never hammers disk and restarting OpenCode mid-answer cannot leave `/side` stuck.

Each side chat starts unpinned and follows the main session model. Pinning is per side chat via `/side --model`, `alt+m`, or `m` inside the panel. Models are grouped by provider (`opencode-go` first) with a `ctrl+d` "Use main model" action, followed by a variant picker when the model defines variants. Starting a new side chat (`--new` or `ctrl+enter` in the popup) clears the pin.

## Tools

Side sessions are created with a read-only permission ruleset (re-applied before each reused prompt): `read`, `glob`, `grep`, `webfetch`, and `websearch` are allowed; everything else (edits, writes, shell, subagents, external directories) is denied. `read` is denied for `.env` and `.env.*`, with `.env.example` allowed.

## Keybinds

Global and scroll (`alt+*`) keybinds are configured under `options.keys` in `cli.json` (set any value to `false` to disable):

```json
{
  "package": "./plugins/side-chat",
  "options": {
    "keys": {
      "ask": "alt+a",
      "toggle": "alt+l",
      "focus": "alt+f",
      "model": "alt+m",
      "resetWidth": "alt+0",
      "scrollUp": "alt+k",
      "scrollDown": "alt+j",
      "messagePrevious": "alt+shift+k",
      "messageNext": "alt+shift+j"
    }
  }
}
```

Panel-local keys stay fixed while the panel is focused:

| Key | Action |
| --- | --- |
| `a` | Ask another side question |
| `m` | Set the side chat model |
| `f` | Toggle fullscreen |
| `g` / `home`, `shift+g` / `end` | Jump to top / bottom |
| `esc` / `q` | Hide the panel (keeps the thread) |
| `x` | Interrupt, delete the side chat, and close the panel |

In the question popup: `enter` sends, `ctrl+enter` starts a new side chat, `shift+enter` inserts a newline, and `esc` cancels.

## Files

- `tui.tsx` — plugin entrypoint.
- `tsconfig.json` — JSX runtime for OpenTUI's Solid renderer.
