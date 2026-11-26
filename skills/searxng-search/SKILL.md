---
name: searxng-search
description: "Web search via a local SearXNG instance. Use when you need to search the web for documentation, facts, code examples, recent events, or any external information. Requires a running SearXNG instance (host configured via SEARXNG_HOST). Supports keyword queries, category filtering (general, it, science, news), and returns titles, URLs, and snippets."
---

# SearXNG Search Skill

Web search powered by a local [SearXNG](https://docs.searxng.org/) instance.

## Setup

No dependencies — the script uses only the Python standard library (Python 3.9+).

## Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `SEARXNG_HOST` | `http://127.0.0.1:8080` | Base URL of your SearXNG instance |

The host is read from the environment, or from the pi-config env file at
`~/.config/pi-config/config.env` (created by the pi-config repo's `decrypt.sh`).
Real environment variables take precedence over the file.

**Important:** Your SearXNG `settings.yml` must include `json` under `search.formats`:

```yaml
search:
  formats:
    - html
    - json
```

Without this, the API returns a 403 error.

## Usage

```bash
./search.py "query"
./search.py "query" --num 10
./search.py "query" --categories it
./search.py "query" --engines google,bing
./search.py "query" --time day   # day|week|month|year
./search.py "query" --page 2
./search.py "query" --lang fr
```

### Options

| Flag | Default | Description |
|------|---------|-------------|
| `--num N` | 10 | Number of results to display |
| `--categories` | general | Comma-separated SearXNG categories (general, it, science, images, news, files, music) |
| `--engines` | (all) | Comma-separated engine list (google, bing, duckduckgo, etc.) |
| `--time` | (none) | Time range filter: `day`, `week`, `month`, `year` |
| `--page N` | 1 | Page number |
| `--lang` | en | Language code |

## Output

Results are printed to stdout in a numbered format:

```
[1] Title of Result
    https://example.com
    Short snippet of the result content, truncated to ~150 characters...

[2] Another Result
    https://example.org
    Another snippet...

3 results from SearXNG (query: 'your query')
```

## Error Handling

- **403** → JSON format not enabled in SearXNG settings
- **ECONNREFUSED** → SearXNG instance unreachable — check it's running
- Other errors → HTTP status and response details
