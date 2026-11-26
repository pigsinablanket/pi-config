#!/usr/bin/env bash
# crawl4ai-service client. Credentials come from the pi-config env file
# (see ~/.config/pi-config/config.env, created by decrypt.sh) or the
# environment.
set -euo pipefail

CONFIG_FILE="${PI_CONFIG_ENV:-$HOME/.config/pi-config/config.env}"
if [ -f "$CONFIG_FILE" ]; then
  # shellcheck disable=SC1090
  . "$CONFIG_FILE"
fi

: "${CRAWL4AI_API_TOKEN:?CRAWL4AI_API_TOKEN not set (run pi-config/decrypt.sh or export it)}"
BASE="${CRAWL4AI_BASE:-http://127.0.0.1:11500}"

usage() {
  echo "usage: crawl.sh <url> [--format markdown|html|raw] [--wait-for SEL] [--wait MS]" >&2
  echo "                      [--timeout S] [--page-timeout MS] [--screenshot]" >&2
  exit 2
}

[ $# -ge 1 ] || usage
URL=$1; shift

FORMAT=markdown
WAIT_FOR=""
WAIT=""
TIMEOUT=""
PAGE_TIMEOUT=""
SCREENSHOT=false

while [ $# -gt 0 ]; do
  case $1 in
    --format) FORMAT=$2; shift 2 ;;
    --wait-for) WAIT_FOR=$2; shift 2 ;;
    --wait) WAIT=$2; shift 2 ;;
    --timeout) TIMEOUT=$2; shift 2 ;;
    --page-timeout) PAGE_TIMEOUT=$2; shift 2 ;;
    --screenshot) SCREENSHOT=true; shift ;;
    *) usage ;;
  esac
done

# Build JSON body (values are constrained by the flags above; url is the only
# free-form field, escaped via python3).
BODY=$(python3 - "$URL" "$FORMAT" "$WAIT_FOR" "$WAIT" "$TIMEOUT" "$PAGE_TIMEOUT" "$SCREENSHOT" <<'EOF'
import json, sys
url, fmt, wf, wait, to, pto, shot = sys.argv[1:8]
body = {"url": url, "format": fmt, "screenshot": shot == "true"}
if wf:   body["wait_for"] = wf
if wait: body["wait_for_timeout"] = int(wait)
if to:   body["timeout"] = float(to)
if pto:  body["page_timeout"] = int(pto)
print(json.dumps(body))
EOF
)

RESP=$(curl -sS -m 320 -X POST "$BASE/v1/crawl" \
  -H "Authorization: Bearer $CRAWL4AI_API_TOKEN" \
  -H 'Content-Type: application/json' \
  -d "$BODY")

python3 - "$RESP" <<'EOF'
import json, sys
r = json.loads(sys.argv[1])
if r.get("success"):
    print(f"OK {r.get('status_code')} {r['duration_s']:.1f}s {r.get('url')}", file=sys.stderr)
    if r.get("screenshot"):
        print(f"SCREENSHOT:{r['screenshot']}")
    sys.stdout.write(r.get("content") or "")
    sys.stdout.write("\n")
else:
    err = (r.get("error") or "unknown error").replace("\n", " ")
    print(f"FAIL status={r.get('status_code')} {r['duration_s']:.1f}s: {err[:300]}", file=sys.stderr)
    sys.exit(1)
EOF
