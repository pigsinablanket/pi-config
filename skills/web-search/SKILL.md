---
name: web-search
description: Web research via two local services. SearXNG for keyword search (documentation, facts, code examples, recent events, any external info) and crawl4ai headless Chromium for fetching pages as clean markdown/HTML, rendering JS-heavy or anti-bot sites, batch-crawling URLs, and capturing screenshots. Use when you need to search the web, read a webpage's content, or capture a page screenshot.
---

# Web Search

Two local services, one workflow: **search to find URLs, crawl to read pages.**

Credentials and hosts come from `~/.config/pi-config/config.env` (created by
the pi-config repo's `decrypt.sh`): `SEARXNG_HOST`, `CRAWL4AI_BASE`,
`CRAWL4AI_API_TOKEN`. Real environment variables take precedence over the file.

## Workflow

1. **Search** for candidate URLs — snippets (~150 chars) are often enough for
   simple facts.
2. **Crawl** the promising results to read full pages. Crawl when you need
   page content, or when the site is JS-heavy / anti-bot.

### Which mode?

| Need | Use |
|------|-----|
| Quick fact, name, version | `search.py` — snippets are often enough |
| Full page content | `crawl.sh <url>` |
| JS-heavy / anti-bot site | `crawl.sh` + `--wait-for` (+ `--full-page` for scroll-lazy pages) |
| Many URLs at once | `crawl.sh --batch FILE` |
| Few lines only / limit context | `crawl.sh` + `--grep` / `--max-chars` |
| Structured data (prices, dates, meta) | `crawl.sh --format html`, then grep `<meta>` / JSON-LD |
| Same page fetched repeatedly | `crawl.sh --cache` |
| First setup / services misbehaving | `doctor.py` |

Rules of thumb:

- Verify important facts against a **primary source** (official docs, the
  paper, the source repo), not aggregators or search snippets — reported
  numbers often vary by measurement setup.
- Cross-check surprising numbers against a second independent source.

## Search (SearXNG)

No dependencies — the script uses only the Python standard library (3.9+).

```bash
~/.pi/agent/skills/web-search/search.py "query"
~/.pi/agent/skills/web-search/search.py "query" --num 10
~/.pi/agent/skills/web-search/search.py "query" --engines google,bing
~/.pi/agent/skills/web-search/search.py "query" --time day   # day|week|month|year
~/.pi/agent/skills/web-search/search.py "query" --page 2
~/.pi/agent/skills/web-search/search.py "query" --lang fr
~/.pi/agent/skills/web-search/search.py "query" --categories science
~/.pi/agent/skills/web-search/search.py "query" --json    # machine-readable
```

| Flag | Default | Meaning |
|------|---------|---------|
| `--num N` | 10 | Number of results to display |
| `--engines` | (all) | Comma-separated engine list (google, bing, duckduckgo, ...) |
| `--time` | (none) | Time range: `day`, `week`, `month`, `year` |
| `--page N` | 1 | Page number |
| `--lang` | en | Language code |
| `--categories` | (all) | Comma-separated: general, news, it, science, images, videos, music, files, maps, social media |
| `--json` | off | Compact JSON on stdout: `query`, `count`, `total_results`, `results[{title,url,snippet}]`, `unresponsive_engines` |

Output is numbered `[n] Title / URL / snippet`, ending with a result count.
If some engines fail, a one-line `warning: unresponsive engines: ...` goes to
stderr (useful when results look thin or hijacked by recency). HTTP 429/503
responses are retried automatically (up to 3 attempts, exponential backoff).

**Requirement:** the SearXNG `settings.yml` must include `json` under
`search.formats`, or the API returns 403:

```yaml
search:
  formats:
    - html
    - json
```

## Crawl (crawl4ai)

FastAPI service wrapping crawl4ai's headless Chromium. Renders JS, then
returns clean markdown (default), HTML, or raw HTML.

```bash
~/.pi/agent/skills/web-search/crawl.sh <url> [options]
```

Options:
- `--format markdown|html|raw` (default: markdown)
- `--wait-for <css-selector>` wait for this element before extracting
- `--wait <ms>` extra wait after load
- `--timeout <s>` overall crawl timeout (default 60, max 300)
- `--page-timeout <ms>` page load timeout
- `--screenshot` include base64 PNG (printed as `SCREENSHOT:<b64>` line; pipe to `base64 -d` to save)
- `--grep <regex>` print only content lines matching a Python regex (applied before `--max-chars`; 0 matches → stderr note, exit 0)
- `--max-chars N` truncate page content to N chars (marker appended; screenshots unaffected)
- `--full-page` scan the full page — maps to the service's `scan_full_page`; helps scroll-lazy pages, but **not** XHR infinite-scroll feeds (reddit stayed at 3 posts even with the flag)
- `--cache` / `--cache-ttl <s>` — opt-in on-disk cache at `~/.cache/pi-config/web-search/` (default TTL 3600s), keyed by URL + format + wait options; only successful responses are stored; hits print `OK cached (age Ns)`
- `--screenshot-out <file>` — write the PNG directly to a file (confirmation on stderr) instead of the `SCREENSHOT:` stdout line
- `--batch <file>` — batch mode via the jobs API; takes a file of URLs instead of `<url>` (see below)

Rate limits: HTTP 429/503 are retried automatically (3 attempts, 2s/4s/8s
backoff).

Examples:

```bash
# Simple page to markdown
~/.pi/agent/skills/web-search/crawl.sh https://example.com

# JS-heavy / anti-bot site: wait for the real content element
~/.pi/agent/skills/web-search/crawl.sh https://www.reddit.com/top/ \
  --wait-for shreddit-post --page-timeout 30000 --wait 5000

# Screenshot to file
~/.pi/agent/skills/web-search/crawl.sh https://example.com --screenshot \
  | sed -n 's/^SCREENSHOT://p' | base64 -d > shot.png

# Excerpt mode: only the lines you need (no /tmp round-trip, less context)
~/.pi/agent/skills/web-search/crawl.sh https://news.ycombinator.com/ --grep 'points by'

# Lazy-loaded feed: full-page scan + line filter
~/.pi/agent/skills/web-search/crawl.sh "https://www.reddit.com/r/programming/top/?t=day" \
  --wait-for shreddit-post --full-page --grep 'comments/'
```

The script prints a small status line (`OK <status_code> <duration>s` or
`FAIL ...`) on stderr and the page content on stdout.

### Batch crawling

`crawl.sh --batch FILE` wraps the async jobs API (submit once, poll until
done, 10-minute cap):

```bash
printf '%s\n' https://a.com https://b.com > urls.txt  # one URL per line; # comments ok
~/.pi/agent/skills/web-search/crawl.sh --batch urls.txt --grep 'pricing'
```

Per URL: an `OK`/`FAIL` status line on stderr and a `--- <url> ---` content
block on stdout. `--grep`/`--max-chars` apply per block; exit code 1 if any
URL failed. `--screenshot*` is ignored in batch mode.

Under the hood it's the jobs API (for anything the wrapper doesn't cover):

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
- **Verify rendering by content, not by tag names**: markdown output strips
  custom element tags (e.g. reddit's `<shreddit-post>`), so grepping the
  markdown for tag names gives false negatives. Check for real titles/links.
- **Error pages are inconsistent**: 404 → `success:true` with the 404 body;
  403/500 → `success:false` with empty content. Always check the status line.
- **Validation errors return HTTP 422** (bad url/format/timeout ranges), not 400.
- Error strings from crawl4ai can be very verbose (embedded source context);
  truncate when quoting them.
- **`--wait` doesn't seem to add delay** (a crawl with `--wait 10000`
  finished in ~1.3s). Don't rely on it for hydration — use a `--wait-for`
  selector that only exists after hydration.
- Reddit's `.json` API and old.reddit.com are blocked from this host; use the
  rendered `www.reddit.com` with `--wait-for shreddit-post`. Limitations:
  scores/comment counts live in shadow DOM and are not extracted (titles,
  URLs, authors, and age only), and the feed lazy-loads via XHR (one test
  extracted ~3 posts; `--full-page`/`scan_full_page` did not increase the
  count).
- **Next.js sites can return the `__NEXT_DATA__` JSON blob instead of the
  article** (`success:true`, 200, hundreds of KB of nav JSON, no prose).
  Fall back to search snippets, try `--format raw/html`, or another source.
- **Some JS apps simply don't render**: e.g. search.nixos.org options pages
  timed out even with `--wait-for`. For NixOS option metadata, crawl the
  nixpkgs module source instead (`raw.githubusercontent.com/NixOS/nixpkgs`).
- **Search has recency bias**: queries can be hijacked by recent unrelated
  releases. Rephrase with canonical paper/benchmark names to reach primary
  sources.
- **Don't trust recalled arXiv IDs** (one was off by a digit → a different
  paper → 404). Resolve IDs via search first.
- **SearXNG 403** → JSON format not enabled in settings (see above).
  **Connection refused** → SearXNG instance is not running.
- Health checks: `~/.pi/agent/skills/web-search/doctor.py` checks config,
  SearXNG reachability + JSON format, and crawl4ai in one go (exit 0/1).
  Manually: `curl -s "$CRAWL4AI_BASE/health"` (no auth) and
  `curl -sI "$SEARXNG_HOST"`.