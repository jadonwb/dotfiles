#!/usr/bin/env bash
set -euo pipefail

# Install desktop-cli (`desktop` + `desktop-input`) as a uv tool on Hyprland hosts.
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
  echo "desktop-cli: uv not found; skipping install" >&2
  exit 0
fi

if ! command -v hyprctl >/dev/null 2>&1 || ! command -v cargo >/dev/null 2>&1; then
  echo "desktop-cli: Hyprland or cargo not found; skipping install" >&2
  exit 0
fi

python_bin="/usr/bin/python3"
if [[ ! -x $python_bin ]]; then
  python_bin="python3"
fi

if ! command -v desktop >/dev/null 2>&1 && [[ ! -e $HOME/.local/bin/desktop ]]; then
  if [[ -f "$HOME/c/desktop-cli/pyproject.toml" ]]; then
    src=(-e "$HOME/c/desktop-cli")
  else
    src=("git+ssh://git@github.com/jadonwb/desktop-cli.git")
  fi
  if ! "$uv" tool install --python "$python_bin" "${src[@]}"; then
    echo "desktop-cli: uv tool install failed; continuing without it" >&2
  fi
fi
