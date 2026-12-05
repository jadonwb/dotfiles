# Chezmoi Dotfiles

Dotfiles managed by chezmoi across Linux (Omarchy/Arch and Ubuntu `work`), WSL,
and Windows. Host and OS scoping lives in `.chezmoiignore` (via `.chezmoi.os`,
WSL detection, and `.machine.type`).

- `~/.config/<app>` deploys from `dot_config/<app>`.
- Neovim is a separate git-repo external in `.chezmoiexternal.toml.tmpl`
  (`~/.config/nvim` on Linux/WSL, `AppData/Local/nvim` on Windows).
- Add retired paths to `.chezmoiremove` when deleting tracked files so
  `chezmoi apply` cleans up live targets across machines.
- Repo-only tests live in `tests/` (ignored by chezmoi); run from the repo root
  (e.g. `tests/diffview-diff/matrix.sh`).

## Scripts (`.chezmoiscripts/`)

Every file in `.chezmoiscripts/` is executed by chezmoi—keep notes out of that
directory.

- Install user tools into `~/.local/bin` without `sudo`; skip optional
  integrations with a warning when prerequisites are absent.
- Shell scripts use `#!/usr/bin/env bash` and `set -euo pipefail`; Windows-only
  scripts use `.ps1` (excluded on non-Windows in `.chezmoiignore`).
- For downloaded release binaries, pin version + SHA-256 in
  `.chezmoidata/<tool>.toml`, render from a `.sh.tmpl`, cache under
  `${XDG_CACHE_HOME:-$HOME/.cache}/<tool>`, and clean up temp dirs with `trap`.

## Applying and Publishing

Run `chezmoi apply` (or target specific paths) after edits so live files match
source. Only commit and push after explicit user confirmation:

1. Commit and push `~/.config/nvim` first if Neovim changed.
2. Stage and commit only the files this task changed in the chezmoi repo, then
   push. Preserve unrelated local edits; never amend or force-push unless asked.
