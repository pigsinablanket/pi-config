#!/usr/bin/env bash
# Decrypt secrets/config.env.age -> ~/.config/pi-config/config.env (chmod 600)
set -euo pipefail

REPO_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
KEY="${AGE_KEY:-$HOME/.age/private.key}"
OUT="${PI_CONFIG_ENV:-$HOME/.config/pi-config/config.env}"

command -v age >/dev/null || {
  echo "error: 'age' not found in PATH. Install it, e.g.: nix profile install nixpkgs#age" >&2
  exit 1
}
[ -f "$KEY" ] || {
  echo "error: age private key not found at $KEY" >&2
  echo "create one with: age-keygen -o $KEY" >&2
  exit 1
}

mkdir -p "$(dirname "$OUT")"
age -d -i "$KEY" "$REPO_DIR/secrets/config.env.age" > "$OUT.tmp"
mv "$OUT.tmp" "$OUT"
chmod 600 "$OUT"
echo "decrypted config -> $OUT"
