# OpenCode configuration

UPDATEME

## Agents

- `nvim` (`agents/nvim.md`) is a primary editor-native assistant for internal
  Neovim sessions. It has exclusive access to `nvim_control` (gated by
  `plugins/nvim-bridge` via `control_sessions`). External TUI sessions never
  receive `nvim_control`; instead, Neovim's context keys append references,
  diagnostics, skills, and commands directly into the TUI composer via
  `plugins/nvim-bridge/tui.tsx` without sending.
- `chat` is a second primary agent for everyday Q&A, research, brainstorming,
  and personal memory. Its permissions deny file edits, shell, and subagents,
  allowing only `websearch`, `webfetch`, `browse_*`, `pdf_*`, and `memory_*`.

Shared safety, shell, dotfiles, and anti-slop guidance live in `AGENTS.md`.

## Skills, plugins, and memory

- `desktop` covers desktop work and `run-as-root` covers privileged operations.
- **Two-tier memory:**
  - **Tier 1 (semantic personal memory):** the `personal-memory` stdio MCP
    server (`~/c/personal-memory`, installed via `uv tool` into `~/.local/bin`)
    stores deduplicated, contradiction-resolved personal facts, preferences,
    interests, and curiosities in `~/.local/share/personal-memory/memory.db`
    (`0600`, SQLite + `sqlite-vec` + `FTS5` + local CPU ONNX `fastembed`). The
    `personal-memory` plugin injects a compact Core Profile Card into `chat`
    sessions only via `ctx.session.hook("context", ...)`.
  - **Tier 2 (raw episodic archive):** `past-conversations` queries
    `~/.local/share/opencode/opencode.db` for verbatim project decisions and
    subagent transcripts. Keep project decisions in the repository.
- **`chat-router` plugin:** hooks `ctx.session.hook("prompt", ...)` on new
  top-level `chat` sessions and classifies the opening message with OpenCode's
  native decision model (`opencode-go/gemini-decision-1`, fallback
  `opencode-go/gpt-6-luna-decision`) across `quick`, `standard`, and `deep`
  tiers, calling `ctx.session.switchModel(...)` before execution and keeping
  that model for follow-ups to preserve KV prompt caches. Use `/chat-models` to
  configure tier/classifier models and `/chat-pin` to disable turn-1 routing on
  a session.
- `opencode.jsonc` configures MCP servers (`pdf`, `browse`, `memory`), plugins,
  and background compaction. `cli.json` holds terminal preferences. The Neovim
  bridge provides editor control and transcript access for connected sessions.

## Context and compaction

- Start with the current settings in [`opencode.jsonc`](opencode.jsonc):
  automatic background compaction, a 30% buffer, and a 32,000-token recent tail.
  OpenCode's defaults are a 15% buffer (at least 16,000 tokens) and a
  15,000-token tail. The compaction model selects who writes the summary. See
  the [OpenCode compaction guide](https://opencode.ai/docs/compaction).

## Verification

From the chezmoi repository:

```sh
chezmoi apply
opencode plugin list
opencode api get "/api/agent?directory=$(pwd)"
opencode mcp list
personal-memory stats
```
