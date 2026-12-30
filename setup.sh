#!/usr/bin/env bash
# Set up this repo for the local pi agent:
#   1. decrypt secrets -> ~/.config/pi-config/config.env
#   2. render models.json.tmpl -> ~/.pi/agent/models.json (contains hostname + apiKey)
#   3. symlink AGENTS.md and skills/extensions/prompts into ~/.pi/agent/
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

# Render models.json from the decrypted secrets; the output holds the
# provider hostname and apiKey, so it lives outside the repo.
CONFIG_ENV="${PI_CONFIG_ENV:-$HOME/.config/pi-config/config.env}"
if [ -f "$REPO_DIR/models.json.tmpl" ] && [ -f "$CONFIG_ENV" ]; then
  set -a; . "$CONFIG_ENV"; set +a
  out="$AGENTS_DIR/models.json"
  sed -e "s|\${LLAMACPP_BASE_URL}|$LLAMACPP_BASE_URL|g" \
      -e "s|\${LLAMACPP_API_KEY}|$LLAMACPP_API_KEY|g" \
      "$REPO_DIR/models.json.tmpl" > "$out.tmp"
  mv "$out.tmp" "$out"
  chmod 600 "$out"
  echo "rendered $out"
fi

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
