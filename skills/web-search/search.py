#!/usr/bin/env python3
"""SearXNG Search CLI — stdlib only (Python 3.9+)."""

import json
import os
import socket
import sys
import time
import urllib.error
import urllib.parse
import urllib.request


def load_env_file():
    """Load config from the pi-config env file (created by pi-config/decrypt.sh).

    Real environment variables always win.
    """
    path = os.environ.get(
        "PI_CONFIG_ENV",
        os.path.join(os.path.expanduser("~"), ".config", "pi-config", "config.env"),
    )
    try:
        with open(path) as f:
            lines = f.readlines()
    except OSError:
        return
    for line in lines:
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        value = value.strip().strip("\"'")
        if key and key not in os.environ:
            os.environ[key] = value


load_env_file()

SEARXNG_HOST = os.environ.get("SEARXNG_HOST", "http://127.0.0.1:8080")

USAGE = (
    'Usage: search.py "query" [--num N] '
    "[--engines e1,e2] [--time day|week|month|year] [--page N] [--lang en] "
    '[--categories c1,c2] [--json]'
)


def parse_args(argv):
    opts = {
        "query": "",
        "num": 10,
        "engines": "",
        "time": "",
        "page": 1,
        "lang": "en",
        "categories": "",
        "json": False,
    }
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg == "--json":  # boolean flag: never consume the next arg
            opts["json"] = True
            i += 1
            continue
        if arg.startswith("--"):
            key = arg[2:]
            if i + 1 < len(argv) and not argv[i + 1].startswith("--"):
                opts[key] = argv[i + 1]
                i += 2
            else:
                opts[key] = ""
                i += 1
        else:
            opts["query"] = (opts["query"] + " " if opts["query"] else "") + arg
            i += 1
    return opts


def main():
    opts = parse_args(sys.argv[1:])
    if not opts["query"]:
        print(USAGE, file=sys.stderr)
        sys.exit(1)

    params = {
        "q": opts["query"],
        "format": "json",
        "pageno": str(opts["page"]),
        "language": opts["lang"],
    }
    if opts["engines"]:
        params["engines"] = opts["engines"]
    if opts["categories"]:
        params["categories"] = opts["categories"]
    if opts["time"]:
        params["time_range"] = opts["time"]

    url = f"{SEARXNG_HOST}/search?{urllib.parse.urlencode(params)}"

    attempt = 0
    while True:
        try:
            with urllib.request.urlopen(url, timeout=30) as res:
                status = res.status
                text = res.read().decode("utf-8", errors="replace")
            break
        except urllib.error.HTTPError as e:
            status = e.code
            if status in (429, 503) and attempt < 3:
                attempt += 1
                wait_s = 2 ** attempt
                print(
                    f"HTTP {status} from SearXNG — retrying in {wait_s}s ({attempt}/3)",
                    file=sys.stderr,
                )
                time.sleep(wait_s)
                continue
            if status == 403:
                print("Error: HTTP 403 — JSON format not enabled.", file=sys.stderr)
                print("Add 'json' to search.formats in your SearXNG settings.yml:", file=sys.stderr)
                print("  search:", file=sys.stderr)
                print("    formats:", file=sys.stderr)
                print("      - html", file=sys.stderr)
                print("      - json", file=sys.stderr)
            else:
                print(f"Error: HTTP {status} from SearXNG at {SEARXNG_HOST}", file=sys.stderr)
            sys.exit(1)
        except urllib.error.URLError as e:
            reason = e.reason
            if isinstance(reason, ConnectionRefusedError) or "refused" in str(reason).lower():
                print(f"Error: Cannot reach SearXNG at {SEARXNG_HOST}. Is it running?", file=sys.stderr)
            elif isinstance(reason, socket.gaierror) or "resolve" in str(reason).lower() or "name or service not known" in str(reason).lower():
                print(f"Error: Cannot resolve hostname for {SEARXNG_HOST}.", file=sys.stderr)
            else:
                print(f"Error: {reason}", file=sys.stderr)
            sys.exit(1)

    # Detect HTML response (JSON format not enabled in settings.yml)
    if text.lstrip().startswith("<!") or text.lstrip().startswith("<html"):
        print("Error: SearXNG returned HTML instead of JSON.", file=sys.stderr)
        print("JSON format is likely not enabled. Add 'json' to search.formats in settings.yml:", file=sys.stderr)
        print("  search:", file=sys.stderr)
        print("    formats:", file=sys.stderr)
        print("      - html", file=sys.stderr)
        print("      - json", file=sys.stderr)
        sys.exit(1)

    try:
        data = json.loads(text)
    except json.JSONDecodeError as e:
        print(f"Error: Invalid JSON from SearXNG: {e}", file=sys.stderr)
        sys.exit(1)

    results = data.get("results") or []
    num = min(int(opts["num"] or 10), len(results))
    q = opts["query"]

    if opts["json"]:
        out = {
            "query": q,
            "count": num,
            "total_results": data.get("number_of_results"),
            "results": [
                {
                    "title": r.get("title"),
                    "url": r.get("url"),
                    "snippet": " ".join((r.get("content") or "").split()).strip(),
                }
                for r in results[:num]
            ],
            "unresponsive_engines": data.get("unresponsive_engines") or [],
        }
        print(json.dumps(out, ensure_ascii=False))
        sys.exit(0)

    unresponsive = data.get("unresponsive_engines") or []
    if unresponsive:
        names = ", ".join(
            str(e[0]) if isinstance(e, (list, tuple)) and e else str(e)
            for e in unresponsive
        )
        print(f"warning: unresponsive engines: {names}", file=sys.stderr)

    if num == 0:
        print(f"No results found (query: '{q}')")
        sys.exit(0)

    for n in range(num):
        r = results[n]
        snippet = " ".join((r.get("content") or "").split()).strip()
        if len(snippet) > 150:
            snippet = snippet[:147] + "..."
        print(f"[{n + 1}] {r.get('title') or 'Untitled'}")
        print(f"    {r.get('url') or '(no URL)'}")
        print(f"    {snippet}")
        if n < num - 1:
            print()

    print(f"\n{num} result{'s' if num > 1 else ''} from SearXNG (query: '{q}')")


if __name__ == "__main__":
    main()
