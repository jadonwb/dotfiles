#!/usr/bin/env bash
set -euo pipefail

# Install personal-memory (local SQLite + sqlite-vec + fastembed MCP server and
# CLI) as a uv tool into ~/.local/bin.
uv=""
if command -v uv >/dev/null 2>&1; then
  uv="$(command -v uv)"
else
  for candidate in "$HOME/.local/bin/uv" "$HOME/.local/share/mise/shims/uv" \
    "$HOME/.local/share/mise/installs/uv/latest/.mise-bins/uv" /usr/bin/uv; do
    if [[ -x $candidate ]]; then
      uv="$candidate"
      break
    fi
  done
fi

if [[ -z $uv ]]; then
  echo "personal-memory: uv not found; skipping install" >&2
  exit 0
fi

if ! command -v personal-memory >/dev/null 2>&1 && [[ ! -e $HOME/.local/bin/personal-memory ]]; then
  if [[ -f "$HOME/c/personal-memory/pyproject.toml" ]]; then
    src=(-e "$HOME/c/personal-memory")
  else
    src=("git+ssh://git@github.com/jadonwb/personal-memory.git")
  fi
  if ! "$uv" tool install --python 3.13 "${src[@]}"; then
    echo "personal-memory: uv tool install failed; continuing without it" >&2
  fi
fi
