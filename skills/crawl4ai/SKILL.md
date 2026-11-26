---
name: crawl4ai
description: Crawl web pages to markdown/HTML/screenshot via the local crawl4ai headless-browser service (http://127.0.0.1:11500). Use when you need to fetch a webpage as clean markdown, render JavaScript-heavy or anti-bot-challenged sites, capture screenshots, or batch-crawl multiple URLs.
---

# crawl4ai

Local FastAPI service wrapping crawl4ai's headless Chromium. Renders JS, then
returns clean markdown (default), HTML, or raw HTML.

Credentials (API token, base URL) come from `~/.config/pi-config/config.env`
(`CRAWL4AI_API_TOKEN`, `CRAWL4AI_BASE`), created by the pi-config repo's
`decrypt.sh`.

## Usage

```bash
~/.pi/agent/skills/crawl4ai/crawl.sh <url> [options]
```

Options:
- `--format markdown|html|raw` (default: markdown)
- `--wait-for <css-selector>` wait for this element before extracting
- `--wait <ms>` extra wait after load
- `--timeout <s>` overall crawl timeout (default 60, max 300)
- `--page-timeout <ms>` page load timeout
- `--screenshot` include base64 PNG (printed as `SCREENSHOT:<b64>` line; pipe to `base64 -d` to save)

Examples:

```bash
# Simple page to markdown
~/.pi/agent/skills/crawl4ai/crawl.sh https://example.com

# JS-heavy / anti-bot site: wait for the real content element
~/.pi/agent/skills/crawl4ai/crawl.sh https://www.reddit.com/top/ \
  --wait-for shreddit-post --page-timeout 30000 --wait 5000

# Screenshot to file
~/.pi/agent/skills/crawl4ai/crawl.sh https://example.com --screenshot \
  | sed -n 's/^SCREENSHOT://p' | base64 -d > shot.png
```

The script prints a small status line (`OK <status_code> <duration>s` or
`FAIL ...`) on stderr and the page content on stdout.

## Batch crawling (jobs API)

For many URLs, use the async jobs API directly:

```bash
source ~/.config/pi-config/config.env
JID=$(curl -s -X POST "$CRAWL4AI_BASE/v1/jobs" \
  -H "Authorization: Bearer $CRAWL4AI_API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"urls":["https://a.com","https://b.com"],"options":{"format":"markdown"}}' \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["job_id"])')
curl -s "$CRAWL4AI_BASE/v1/jobs/$JID" -H "Authorization: Bearer $CRAWL4AI_API_TOKEN"
```

Jobs run URLs sequentially; max 32 queued; results kept 1 hour.

## Gotchas (learned from testing)

- **`success:true` + `status_code:200` does not guarantee useful content** on
  JS-heavy sites. If the output looks like a shell/nav menu with no real
  content, retry with `--wait-for <selector>` targeting the main content
  element and a larger `--page-timeout`.
- **Error pages are inconsistent**: 404 → `success:true` with the 404 body;
  403/500 → `success:false` with empty content. Always check the status line.
- **Validation errors return HTTP 422** (bad url/format/timeout ranges), not 400.
- Error strings from crawl4ai can be very verbose (embedded source context);
  truncate when quoting them.
- Reddit's `.json` API and old.reddit.com are blocked from this host; use the
  rendered `www.reddit.com` with `--wait-for shreddit-post`.
- Service health check (no auth): `curl -s "$CRAWL4AI_BASE/health"`
