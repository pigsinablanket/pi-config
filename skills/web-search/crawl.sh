#!/usr/bin/env bash
# crawl4ai-service client. Credentials come from the pi-config env file
# (see ~/.config/pi-config/config.env, created by decrypt.sh) or the
# environment.
set -euo pipefail

CONFIG_FILE="${PI_CONFIG_ENV:-$HOME/.config/pi-config/config.env}"
if [ -f "$CONFIG_FILE" ]; then
  # Load KEY=value lines; real environment variables always win (same
  # precedence as search.py — sourcing the file would clobber them).
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      ''|\#*) continue ;;
      *=*) ;;
      *) continue ;;
    esac
    key=${line%%=*}
    value=${line#*=}
    value=${value%\"}; value=${value#\"}
    value=${value%\'}; value=${value#\'}
    case "$key" in
      ''|*[!A-Za-z0-9_]*) continue ;;
    esac
    [ -n "${!key:-}" ] || export "$key=$value"
  done < "$CONFIG_FILE"
fi

: "${CRAWL4AI_API_TOKEN:?CRAWL4AI_API_TOKEN not set (run pi-config/decrypt.sh or export it)}"
BASE="${CRAWL4AI_BASE:-http://127.0.0.1:11500}"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/pi-config/web-search"

usage() {
  echo "usage: crawl.sh <url> [--format markdown|html|raw] [--wait-for SEL] [--wait MS]" >&2
  echo "                      [--timeout S] [--page-timeout MS] [--screenshot]" >&2
  echo "                      [--max-chars N] [--grep RE] [--full-page]" >&2
  echo "                      [--cache] [--cache-ttl S] [--screenshot-out FILE]" >&2
  echo "       crawl.sh --batch FILE   (FILE: one URL per line, # comments ok)" >&2
  exit 2
}

FORMAT=markdown
WAIT_FOR=""
WAIT=""
TIMEOUT=""
PAGE_TIMEOUT=""
SCREENSHOT=false
SCREENSHOT_OUT=""
MAX_CHARS=""
GREP_PAT=""
FULL_PAGE=false
CACHE=false
CACHE_TTL=3600
BATCH_FILE=""
URL=""

[ $# -ge 1 ] || usage

while [ $# -gt 0 ]; do
  case $1 in
    --format) FORMAT=$2; shift 2 ;;
    --wait-for) WAIT_FOR=$2; shift 2 ;;
    --wait) WAIT=$2; shift 2 ;;
    --timeout) TIMEOUT=$2; shift 2 ;;
    --page-timeout) PAGE_TIMEOUT=$2; shift 2 ;;
    --screenshot) SCREENSHOT=true; shift ;;
    --screenshot-out) SCREENSHOT_OUT=$2; SCREENSHOT=true; shift 2 ;;
    --max-chars) MAX_CHARS=$2; shift 2 ;;
    --grep) GREP_PAT=$2; shift 2 ;;
    --full-page) FULL_PAGE=true; shift ;;
    --cache) CACHE=true; shift ;;
    --cache-ttl) CACHE_TTL=$2; shift 2 ;;
    --batch) BATCH_FILE=$2; shift 2 ;;
    -*) usage ;;
    *) [ -z "$URL" ] || usage; URL=$1; shift ;;
  esac
done

# Validate excerpt flags before spending a crawl.
if [ -n "$MAX_CHARS" ]; then
  case "$MAX_CHARS" in
    ''|*[!0-9]*) echo "error: --max-chars expects a non-negative integer" >&2; exit 2 ;;
  esac
fi
if [ -n "$GREP_PAT" ]; then
  python3 -c 'import re, sys; re.compile(sys.argv[1])' "$GREP_PAT" 2>/dev/null || {
    echo "error: --grep expects a valid Python regex" >&2; exit 2; }
fi
if [ -n "$CACHE_TTL" ]; then
  case "$CACHE_TTL" in
    ''|*[!0-9]*) echo "error: --cache-ttl expects a non-negative integer (seconds)" >&2; exit 2 ;;
  esac
fi
if [ -n "$BATCH_FILE" ] && [ ! -f "$BATCH_FILE" ]; then
  echo "error: batch file not found: $BATCH_FILE" >&2; exit 2
fi
if [ -z "$BATCH_FILE" ] && [ -z "$URL" ]; then
  usage
fi

# Batch mode: submit all URLs as one jobs-API job, poll until done, then emit
# per-URL status lines (stderr) and `--- <url> ---` content blocks (stdout).
if [ -n "$BATCH_FILE" ]; then
  [ "$SCREENSHOT" = true ] && \
    echo "warning: --screenshot is ignored in batch mode" >&2

  RESP_FILE=$(mktemp)
  trap 'rm -f "$RESP_FILE"' EXIT

  JOB_BODY=$(python3 - "$BATCH_FILE" "$FORMAT" "$WAIT_FOR" "$WAIT" "$PAGE_TIMEOUT" "$FULL_PAGE" <<'EOF'
import json, sys
path, fmt, wf, wait, pto, full = sys.argv[1:7]
urls = [l.strip() for l in open(path) if l.strip() and not l.strip().startswith("#")]
if not urls:
    sys.exit("error: no URLs in batch file")
options = {"format": fmt}
if wf:   options["wait_for"] = wf
if wait: options["wait_for_timeout"] = int(wait)
if pto:  options["page_timeout"] = int(pto)
if full == "true": options["scan_full_page"] = True
print(json.dumps({"urls": urls, "options": options}))
EOF
)
  N_URLS=$(python3 -c 'import json,sys; print(len(json.loads(sys.stdin.read())["urls"]))' <<<"$JOB_BODY")

  JOB_ID=$(curl -sS -m 60 -X POST "$BASE/v1/jobs" \
    -H "Authorization: Bearer $CRAWL4AI_API_TOKEN" \
    -H 'Content-Type: application/json' \
    -d "$JOB_BODY" | python3 -c 'import json,sys; print(json.load(sys.stdin)["job_id"])' 2>/dev/null || true)
  if [ -z "$JOB_ID" ]; then
    echo "error: job submission failed" >&2
    exit 1
  fi
  echo "batch: $N_URLS URLs, job $JOB_ID" >&2

  deadline=$((SECONDS + 600))
  while true; do
    curl -sS -m 60 "$BASE/v1/jobs/$JOB_ID" \
      -H "Authorization: Bearer $CRAWL4AI_API_TOKEN" -o "$RESP_FILE"
    STATUS=$(python3 -c 'import json,sys
try: print(json.load(open(sys.argv[1])).get("status", ""))
except Exception: print("parse-error")' "$RESP_FILE")
    case "$STATUS" in
      done) break ;;
      failed|error|cancelled)
        echo "FAIL batch job $JOB_ID: status=$STATUS" >&2
        exit 1 ;;
      parse-error)
        echo "FAIL batch job $JOB_ID: unparseable job response" >&2
        exit 1 ;;
    esac
    if [ "$SECONDS" -ge "$deadline" ]; then
      echo "FAIL batch job $JOB_ID: timed out after 600s (status=$STATUS)" >&2
      exit 1
    fi
    sleep 2
  done

  # Excerpts/failures mirror single-crawl mode; exit 1 if any URL failed.
  python3 - "$RESP_FILE" "$GREP_PAT" "$MAX_CHARS" <<'EOF'
import json, re, sys
d = json.load(open(sys.argv[1], encoding="utf-8", errors="replace"))
grep, maxchars = sys.argv[2], sys.argv[3]
failures = 0
for r in d.get("results") or []:
    url = r.get("redirected_url") or r.get("url")
    dur = r.get("duration_s")
    dur_s = f"{dur:.1f}s" if isinstance(dur, (int, float)) else "?"
    if r.get("success"):
        print(f"OK {r.get('status_code')} {dur_s} {url}", file=sys.stderr)
        content = r.get("content") or ""
    else:
        failures += 1
        err = r.get("error") or json.dumps(r)
        err = str(err).replace("\n", " ")
        print(f"FAIL status={r.get('status_code')} {dur_s}: {err[:300]}", file=sys.stderr)
        content = ""
    if grep:
        rx = re.compile(grep)
        lines = content.splitlines()
        matched = [ln for ln in lines if rx.search(ln)]
        if not matched:
            print(f"GREP: 0 matches of {len(lines)} lines (pattern: {grep})", file=sys.stderr)
        content = "\n".join(matched)
    if maxchars:
        n = int(maxchars)
        total = len(content)
        if total > n:
            content = content[:n] + f"\n[...truncated: {n} of {total} chars shown]"
    print(f"--- {url} ---")
    sys.stdout.write(content + "\n")
sys.exit(1 if failures else 0)
EOF
  exit 0
fi

# Build JSON body (values are constrained by the flags above; url is the only
# free-form field, escaped via python3).
BODY=$(python3 - "$URL" "$FORMAT" "$WAIT_FOR" "$WAIT" "$TIMEOUT" "$PAGE_TIMEOUT" "$SCREENSHOT" "$FULL_PAGE" <<'EOF'
import json, sys
url, fmt, wf, wait, to, pto, shot, full = sys.argv[1:9]
body = {"url": url, "format": fmt, "screenshot": shot == "true"}
if wf:   body["wait_for"] = wf
if wait: body["wait_for_timeout"] = int(wait)
if to:   body["timeout"] = float(to)
if pto:  body["page_timeout"] = int(pto)
if full == "true": body["scan_full_page"] = True
print(json.dumps(body))
EOF
)

# Response goes to a temp file, not an argv: a single argument is capped at
# 128KB (MAX_ARG_STRLEN), which large pages / base64 screenshots exceed.
RESP_FILE=$(mktemp)
trap 'rm -f "$RESP_FILE"' EXIT

# Opt-in cache: keyed by URL + rendering options; only successes are stored.
CACHE_KEY=$(python3 - "$URL" "$FORMAT" "$WAIT_FOR" "$WAIT" "$PAGE_TIMEOUT" "$FULL_PAGE" <<'EOF'
import hashlib, json, sys
print(hashlib.sha256(json.dumps(sys.argv[1:7]).encode()).hexdigest()[:32])
EOF
)
CACHE_FILE="$CACHE_DIR/$CACHE_KEY.json"

cache_hit=false
if [ "$CACHE" = true ] && [ -f "$CACHE_FILE" ]; then
  if python3 - "$CACHE_FILE" "$CACHE_TTL" "$URL" "$RESP_FILE" <<'EOF'
import json, sys, time
path, ttl, url, out = sys.argv[1:5]
try:
    d = json.load(open(path, encoding="utf-8"))
except Exception:
    sys.exit(1)
age = time.time() - float(d.get("cached_at") or 0)
if age > float(ttl):
    sys.exit(1)
json.dump({"success": True, "status_code": d.get("status_code") or 200,
           "duration_s": 0.0, "url": url, "content": d.get("content"),
           "screenshot": d.get("screenshot"), "error": None,
           "cached_age_s": age}, open(out, "w"))
EOF
  then
    cache_hit=true
  fi
fi

if [ "$cache_hit" = false ]; then
  # Retry on rate-limit / transient overload (429, 503), exponential backoff.
  attempt=0
  while true; do
    HTTP_CODE=$(curl -sS -m 320 -X POST "$BASE/v1/crawl" \
      -H "Authorization: Bearer $CRAWL4AI_API_TOKEN" \
      -H 'Content-Type: application/json' \
      -d "$BODY" -o "$RESP_FILE" -w '%{http_code}') || HTTP_CODE=000
    case "$HTTP_CODE" in
      429|503)
        attempt=$((attempt + 1))
        if [ "$attempt" -gt 3 ]; then
          echo "error: HTTP $HTTP_CODE after 3 retries" >&2
          exit 1
        fi
        backoff=$((2 ** attempt))
        echo "retrying in ${backoff}s (HTTP $HTTP_CODE, attempt $attempt/3)" >&2
        sleep "$backoff"
        continue ;;
      *) break ;;
    esac
  done

  if [ "$CACHE" = true ]; then
    mkdir -p "$CACHE_DIR"
    python3 - "$RESP_FILE" "$CACHE_FILE" <<'EOF' || true
import json, sys, time
src, dst = sys.argv[1:3]
try:
    r = json.load(open(src, encoding="utf-8"))
except Exception:
    sys.exit(0)  # unparseable response -> cache nothing
if not r.get("success"):
    sys.exit(0)  # only cache successes
json.dump({"cached_at": time.time(), "status_code": r.get("status_code"),
           "content": r.get("content"), "screenshot": r.get("screenshot")},
          open(dst, "w"))
EOF
  fi
fi

python3 - "$RESP_FILE" "$GREP_PAT" "$MAX_CHARS" "$SCREENSHOT_OUT" <<'EOF'
import json, sys
raw = open(sys.argv[1], encoding="utf-8", errors="replace").read()
try:
    r = json.loads(raw)
except json.JSONDecodeError:
    r = None
if not isinstance(r, dict):
    # Non-standard response (proxy error page, FastAPI 422 detail, etc.)
    print(f"FAIL: non-JSON or unexpected response: {raw[:300]}", file=sys.stderr)
    sys.exit(1)
dur = r.get("duration_s")
dur_s = f"{dur:.1f}s" if isinstance(dur, (int, float)) else "?"
if r.get("success"):
    # Prefer the final URL after redirects, if the service reports one.
    url = r.get("redirected_url") or r.get("url")
    cached_age = r.get("cached_age_s")
    if cached_age is not None:
        print(f"OK cached (age {cached_age:.0f}s) {url}", file=sys.stderr)
    else:
        print(f"OK {r.get('status_code')} {dur_s} {url}", file=sys.stderr)
    if r.get("screenshot"):
        shot_out = sys.argv[4]
        if shot_out:
            import base64
            try:
                data = base64.b64decode(r["screenshot"])
            except Exception as e:
                print(f"FAIL: could not decode screenshot: {e}", file=sys.stderr)
                sys.exit(1)
            with open(shot_out, "wb") as f:
                f.write(data)
            print(f"SCREENSHOT saved to {shot_out} ({len(data)} bytes)", file=sys.stderr)
        else:
            print(f"SCREENSHOT:{r['screenshot']}")
    # Excerpt filters apply to page content only, never to the screenshot.
    content = r.get("content") or ""
    grep, maxchars = sys.argv[2], sys.argv[3]
    if grep:
        import re
        rx = re.compile(grep)
        lines = content.splitlines()
        matched = [ln for ln in lines if rx.search(ln)]
        if not matched:
            print(f"GREP: 0 matches of {len(lines)} lines (pattern: {grep})", file=sys.stderr)
        content = "\n".join(matched)
    if maxchars:
        n = int(maxchars)
        total = len(content)
        if total > n:
            content = content[:n] + f"\n[...truncated: {n} of {total} chars shown]"
    sys.stdout.write(content)
    sys.stdout.write("\n")
else:
    err = r.get("error") or json.dumps(r)
    err = str(err).replace("\n", " ")
    print(f"FAIL status={r.get('status_code')} {dur_s}: {err[:300]}", file=sys.stderr)
    sys.exit(1)
EOF
