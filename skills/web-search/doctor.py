#!/usr/bin/env python3
"""Health checks for the web-search skill's two services.

Checks: config file + required vars, SearXNG reachability, SearXNG JSON
format, crawl4ai health. Exit 0 if all pass, 1 otherwise.

Env vars win over the config file (same precedence as search.py / crawl.sh).
"""

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import search  # noqa: E402  (import side effect: loads config.env into os.environ)

CONFIG_FILE = os.environ.get(
    "PI_CONFIG_ENV",
    os.path.join(os.path.expanduser("~"), ".config", "pi-config", "config.env"),
)
SEARXNG_HOST = search.SEARXNG_HOST
CRAWL4AI_BASE = os.environ.get("CRAWL4AI_BASE", "http://127.0.0.1:11500")

problems = 0


def ok(msg):
    print(f"  OK    {msg}")


def warn(msg):
    print(f"  WARN  {msg}")


def fail(msg):
    global problems
    problems += 1
    print(f"  FAIL  {msg}")


def get(url, timeout=5):
    with urllib.request.urlopen(url, timeout=timeout) as res:
        return res.status, res.read().decode("utf-8", errors="replace")


def check_config():
    print("config:")
    if not os.path.isfile(CONFIG_FILE):
        fail(f"{CONFIG_FILE} missing — run pi-config/decrypt.sh (env vars may still work)")
    for var, default in (
        ("SEARXNG_HOST", None),
        ("CRAWL4AI_API_TOKEN", None),
        ("CRAWL4AI_BASE", "http://127.0.0.1:11500"),
    ):
        value = os.environ.get(var)
        if value:
            shown = value if var != "CRAWL4AI_API_TOKEN" else "<set>"
            ok(f"{var}={shown}")
        elif default:
            warn(f"{var} not set — using default {default}")
        else:
            fail(f"{var} not set (env or {CONFIG_FILE})")


def check_searxng_reach():
    print("searxng:")
    try:
        status, _ = get(SEARXNG_HOST.rstrip("/") + "/")
        ok(f"{SEARXNG_HOST} reachable (HTTP {status})")
        return True
    except urllib.error.HTTPError as e:
        # any HTTP response means the server is up
        ok(f"{SEARXNG_HOST} reachable (HTTP {e.code})")
        return True
    except Exception as e:
        fail(f"cannot reach {SEARXNG_HOST}: {e} — is SearXNG running?")
        return False


def check_searxng_json():
    params = urllib.parse.urlencode(
        {"q": "doctor", "format": "json", "pageno": 1, "language": "en"}
    )
    try:
        _, text = get(f"{SEARXNG_HOST.rstrip('/')}/search?{params}", timeout=20)
    except urllib.error.HTTPError as e:
        if e.code == 403:
            fail("search API returned 403 — add 'json' to search.formats in SearXNG settings.yml")
        else:
            fail(f"search API returned HTTP {e.code}")
        return
    except Exception as e:
        fail(f"search API request failed: {e}")
        return
    if text.lstrip().startswith(("<!", "<html")):
        fail("search API returned HTML — 'json' is not enabled in search.formats")
        return
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        fail("search API returned invalid JSON")
        return
    ok(f"search API OK (JSON, {len(data.get('results') or [])} results for 'doctor')")


def check_crawl4ai():
    print("crawl4ai:")
    try:
        _, text = get(f"{CRAWL4AI_BASE.rstrip('/')}/health")
    except urllib.error.HTTPError as e:
        fail(f"/health returned HTTP {e.code}")
        return
    except Exception as e:
        fail(f"cannot reach {CRAWL4AI_BASE}: {e} — is the crawl4ai service running?")
        return
    try:
        d = json.loads(text)
    except json.JSONDecodeError:
        fail(f"/health returned invalid JSON: {text[:100]}")
        return
    if d.get("ok"):
        ok(f"healthy (active={d.get('active_crawls')}, queued={d.get('queued_jobs')})")
    else:
        fail(f"/health reports not ok: {d}")


def main():
    print("web-search doctor")
    check_config()
    if check_searxng_reach():
        check_searxng_json()
    check_crawl4ai()
    print()
    if problems:
        print(f"{problems} problem(s) found")
        sys.exit(1)
    print("all checks passed")


if __name__ == "__main__":
    main()