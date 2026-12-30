#!/usr/bin/env bash
# Set up this repo for the local pi agent:
#   1. decrypt secrets -> ~/.config/pi-config/config.env
#   2. symlink AGENTS.md and skills/extensions/prompts into ~/.pi/agent/
set -euo pipefail

# Prefer the checkout we were invoked from (e.g. `nix run .#setup` from the
# repo dir, which runs a store copy of this script) so symlinks point at the
# live repo; fall back to the script's own directory.
if [ -f "$PWD/setup.sh" ] && [ -d "$PWD/secrets" ]; then
  REPO_DIR="$PWD"
else
  REPO_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
fi
AGENTS_DIR="$HOME/.pi/agent"

"$REPO_DIR/decrypt.sh"

if [ -f "$REPO_DIR/AGENTS.md" ]; then
  dest="$AGENTS_DIR/AGENTS.md"
  if [ -e "$dest" ] && [ ! -L "$dest" ]; then
    echo "error: $dest exists and is not a symlink; remove it, then re-run setup" >&2
    exit 1
  fi
  ln -sfn "$REPO_DIR/AGENTS.md" "$dest"
  echo "linked $dest -> $REPO_DIR/AGENTS.md"
fi

for dir in skills extensions prompts; do
  [ -d "$REPO_DIR/$dir" ] || continue
  mkdir -p "$AGENTS_DIR/$dir"
  for item in "$REPO_DIR/$dir"/*; do
    [ -e "$item" ] || continue
    name=$(basename "$item")
    dest="$AGENTS_DIR/$dir/$name"
    if [ -e "$dest" ] && [ ! -L "$dest" ]; then
      # pi scans this directory, so backup copies must not live here; stop
      # instead of moving the conflict aside
      echo "error: $dest exists and is not a symlink; remove it, then re-run setup" >&2
      exit 1
    fi
    ln -sfn "$item" "$dest"
    echo "linked $dest -> $item"
  done
done

echo "done."
