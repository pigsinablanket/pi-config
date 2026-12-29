#!/usr/bin/env python3
"""vram-juggler: free the VRAM held by a llama-swap-served model, run a task, reload.

Part of the vram-juggler pi skill. Standard library only (Python 3.9+).

Cycle: unload the loaded model -> wait for VRAM to be released -> run the task
(output streamed, exit code preserved) -> reload the model (always, even if the
task fails or is interrupted).

Exit codes:
  0            task ran and the model was reloaded
  task's code  task failed (the model was still reloaded)
  2            unload failed; the task was NOT started
  5            task finished but the model could not be reloaded
               (pi's next request lazy-loads it via swap anyway)
"""

import argparse
import contextlib
import fcntl
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_SWAP_URL = "http://127.0.0.1:8080"
CONFIG_ENV_PATH = os.path.expanduser("~/.config/pi-config/config.env")
MODELS_JSON_PATH = os.path.expanduser("~/.pi/agent/models.json")
LOCK_PATH = "/tmp/vram-juggler.lock"

EXIT_OK = 0
EXIT_CONFIG = 1        # swap unreachable, lock held, ambiguous model, bad usage
EXIT_UNLOAD = 2        # model could not be unloaded; task not started
EXIT_RELOAD = 5        # task finished but the model could not be reloaded


def log(msg):
    print("[vram-juggler] %s" % msg, flush=True)


def warn(msg):
    print("[vram-juggler] WARNING: %s" % msg, file=sys.stderr, flush=True)


def die(msg, code):
    print("[vram-juggler] ERROR: %s" % msg, file=sys.stderr, flush=True)
    sys.exit(code)


# --------------------------------------------------------------------------
# configuration discovery
# --------------------------------------------------------------------------

def _read_config_env():
    cfg = {}
    try:
        with open(CONFIG_ENV_PATH) as fh:
            for line in fh:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, val = line.split("=", 1)
                cfg[key.strip()] = val.strip().strip('"').strip("'")
    except OSError:
        pass
    return cfg


def resolve_swap():
    """Return (base_url, api_key, source_note).

    Order: LLAMA_SWAP_URL / LLAMA_SWAP_API_KEY env vars, then the same names
    in ~/.config/pi-config/config.env, then auto-discovery from pi's
    models.json (llamacpp provider baseUrl minus /v1, and its apiKey),
    then the llama-swap default.
    """
    cfg = _read_config_env()
    url = os.environ.get("LLAMA_SWAP_URL") or cfg.get("LLAMA_SWAP_URL")
    key = os.environ.get("LLAMA_SWAP_API_KEY") or cfg.get("LLAMA_SWAP_API_KEY")
    src = "env/config.env"
    if not url or not key:
        try:
            with open(MODELS_JSON_PATH) as fh:
                prov = json.load(fh).get("providers", {}).get("llamacpp", {})
            base = prov.get("baseUrl", "")
            if not url and base:
                url = re.sub(r"/v\d+/?$", "", base)
            if not key and prov.get("apiKey"):
                key = prov["apiKey"]
            if url and key:
                src = "~/.pi/agent/models.json (llamacpp provider)"
        except (OSError, ValueError, AttributeError):
            pass
    if not url:
        url = DEFAULT_SWAP_URL
        src = "default"
    return url.rstrip("/"), key or "", src


# --------------------------------------------------------------------------
# small helpers
# --------------------------------------------------------------------------

def request(method, url, key=None, data=None, ctype=None, timeout=15):
    """Return (status, body); status is None on connection errors."""
    headers = {}
    if key:
        headers["Authorization"] = "Bearer " + key
    if ctype:
        headers["Content-Type"] = ctype
    req = urllib.request.Request(url, method=method, data=data, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode("utf-8", "replace")
    except urllib.error.URLError as exc:
        return None, str(exc.reason)


def list_models(base, key):
    """Return {model_id: status} from swap's /models."""
    status, body = request("GET", base + "/models", key=key, timeout=15)
    if status != 200:
        die("GET %s/models failed (HTTP %s): %s" % (base, status, body[:200]),
            EXIT_CONFIG)
    try:
        data = json.loads(body).get("data", [])
    except ValueError:
        die("GET %s/models returned non-JSON: %s" % (base, body[:200]),
            EXIT_CONFIG)
    out = {}
    for m in data:
        mid = m.get("id")
        if mid:
            out[mid] = (m.get("status") or {}).get("value", "unknown")
    return out


def gpu_usage():
    """Return [(index, name, used_mib, total_mib)] or None if unavailable."""
    if not shutil.which("nvidia-smi"):
        return None
    try:
        proc = subprocess.run(
            ["nvidia-smi", "--query-gpu=index,name,memory.used,memory.total",
             "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=15)
    except (subprocess.SubprocessError, OSError):
        return None
    if proc.returncode != 0:
        return None
    rows = []
    for line in proc.stdout.strip().splitlines():
        parts = [p.strip() for p in line.split(",")]
        if len(parts) == 4:
            try:
                rows.append((parts[0], parts[1], int(parts[2]), int(parts[3])))
            except ValueError:
                pass
    return rows


@contextlib.contextmanager
def _lock():
    fh = open(LOCK_PATH, "w")
    try:
        fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        fh.close()
        die("another vram-juggler process holds %s; refusing to run "
            "concurrently" % LOCK_PATH, EXIT_CONFIG)
    try:
        yield
    finally:
        fcntl.flock(fh, fcntl.LOCK_UN)
        fh.close()


def pick_model(models, args):
    """Pick the model to unload/reload. Returns None if nothing is loaded."""
    loaded = sorted(mid for mid, state in models.items() if state == "loaded")
    if getattr(args, "model", None):
        if args.model not in models:
            die("model %r not known to swap (known: %s)"
                % (args.model, ", ".join(sorted(models))), EXIT_CONFIG)
        if models[args.model] != "loaded":
            die("model %r is not loaded (state: %s)"
                % (args.model, models[args.model]), EXIT_CONFIG)
        return args.model
    pi_model = os.environ.get("PI_MODEL", "")
    if pi_model in loaded:
        return pi_model
    if len(loaded) == 1:
        return loaded[0]
    if not loaded:
        return None
    die("multiple models loaded (%s); pass --model to pick one"
        % ", ".join(loaded), EXIT_CONFIG)


# --------------------------------------------------------------------------
# the cycle
# --------------------------------------------------------------------------

def unload_model(base, key, model_id, timeout):
    """Ask swap to unload, then confirm via /models. True once not loaded."""
    quoted = urllib.parse.quote(model_id, safe="")
    deadline = time.time() + timeout
    attempts = (
        ("GET", base + "/unload?model=" + quoted),
        ("POST", base + "/api/models/unload/" + quoted),
    )
    for method, url in attempts:
        status, _body = request(method, url, key=key, timeout=30)
        log("unload request %s %s -> HTTP %s" % (method, url, status))
        while time.time() < deadline:
            if list_models(base, key).get(model_id) != "loaded":
                log("model %s is no longer loaded" % model_id)
                return True
            time.sleep(2)
        warn("model still loaded after the %s attempt; trying the next method"
             % method)
    return False


def wait_vram(idle_mib, timeout):
    """Best-effort: wait until total GPU memory used drops under idle_mib."""
    if gpu_usage() is None:
        log("nvidia-smi unavailable; skipping the VRAM settle check")
        return True
    deadline = time.time() + timeout
    while True:
        total = sum(row[2] for row in (gpu_usage() or []))
        if total <= idle_mib:
            log("VRAM settled: %d MiB used in total (<= %d MiB)"
                % (total, idle_mib))
            return True
        if time.time() >= deadline:
            return False
        time.sleep(2)


def reload_model(base, key, model_id, load_timeout):
    """Trigger swap's lazy-load with a 1-token request, then confirm via /models."""
    payload = json.dumps({
        "model": model_id,
        "messages": [{"role": "user", "content": "ping"}],
        "max_tokens": 1,
        "stream": False,
    }).encode()
    log("triggering reload of %s (weights load from disk; this can take "
        "minutes)..." % model_id)
    status, body = request("POST", base + "/v1/chat/completions", key=key,
                           data=payload, ctype="application/json",
                           timeout=load_timeout + 60)
    log("reload trigger -> HTTP %s" % status)
    if status is None or status >= 400:
        warn("reload trigger returned %s: %s" % (status, body[:200]))
    deadline = time.time() + load_timeout
    while time.time() < deadline:
        if list_models(base, key).get(model_id) == "loaded":
            log("model %s is loaded and healthy" % model_id)
            return True
        time.sleep(3)
    return False


def run_task(cmd, task_timeout):
    log("running task: %s" % " ".join(cmd))
    try:
        if task_timeout:
            return subprocess.run(cmd, timeout=task_timeout).returncode
        return subprocess.run(cmd).returncode
    except subprocess.TimeoutExpired:
        warn("task exceeded --task-timeout %ss; killed" % task_timeout)
        return 124
    except OSError as exc:
        warn("could not start task: %s" % exc)
        return 127


# --------------------------------------------------------------------------
# subcommands
# --------------------------------------------------------------------------

def cmd_status(args):
    base, key, src = resolve_swap()
    log("swap: %s (discovered via %s)" % (base, src))
    models = list_models(base, key)
    pi_model = os.environ.get("PI_MODEL", "")
    for mid in sorted(models):
        mark = "*" if mid == pi_model else " "
        log("  %s %-50s %s" % (mark, mid, models[mid]))
    rows = gpu_usage()
    if rows:
        for idx, name, used, total in rows:
            log("  GPU %s (%s): %d/%d MiB used" % (idx, name, used, total))
    else:
        log("  nvidia-smi unavailable")


def cmd_unload(args):
    base, key, _src = resolve_swap()
    models = list_models(base, key)
    victim = pick_model(models, args)
    if not victim:
        die("no model is loaded", EXIT_CONFIG)
    if not unload_model(base, key, victim, args.unload_timeout):
        die("could not unload %s within %ss" % (victim, args.unload_timeout),
            EXIT_UNLOAD)


def cmd_reload(args):
    base, key, _src = resolve_swap()
    models = list_models(base, key)
    victim = args.model or os.environ.get("PI_MODEL")
    if not victim or victim not in models:
        die("specify --model (known: %s)" % ", ".join(sorted(models)),
            EXIT_CONFIG)
    if models[victim] == "loaded":
        log("%s is already loaded" % victim)
        return
    if not reload_model(base, key, victim, args.load_timeout):
        die("reload failed for %s within %ss" % (victim, args.load_timeout),
            EXIT_RELOAD)


def cmd_run(args):
    cmd = list(args.cmd)
    while cmd and cmd[0] == "--":
        cmd = cmd[1:]
    if not cmd:
        die("no task command given; usage: vram_juggler.py run [flags] -- "
            "<cmd...>", EXIT_CONFIG)

    base, key, src = resolve_swap()
    log("swap: %s (via %s)" % (base, src))

    with _lock():
        models = list_models(base, key)
        victim = pick_model(models, args)

        task_rc = None
        reload_ok = None

        if victim:
            log("phase 1/3: unloading %s" % victim)
            if not unload_model(base, key, victim, args.unload_timeout):
                die("could not unload %s; the task was NOT started (VRAM may "
                    "still be held)" % victim, EXIT_UNLOAD)
            if not wait_vram(args.idle_mib, args.vram_timeout):
                warn("VRAM still above %d MiB after %ss; continuing anyway"
                     % (args.idle_mib, args.vram_timeout))
        else:
            log("phase 1/3: no model loaded; nothing to free")

        try:
            log("phase 2/3: task")
            task_rc = run_task(cmd, args.task_timeout)
            log("task exited with %d" % task_rc)
        finally:
            if args.no_reload:
                log("phase 3/3: skipped (--no-reload); the next request to "
                    "swap will lazy-load the model")
            elif victim:
                log("phase 3/3: reloading %s" % victim)
                reload_ok = reload_model(base, key, victim,
                                         args.load_timeout)

    if victim and not args.no_reload and not reload_ok:
        warn("RELOAD FAILED for %s. pi's next request will lazy-load it via "
             "swap (self-healing), but verify with: vram_juggler.py status"
             % victim)
        sys.exit(EXIT_RELOAD)
    if task_rc not in (None, 0):
        sys.exit(task_rc)
    sys.exit(EXIT_OK)


def main(argv=None):
    ap = argparse.ArgumentParser(
        prog="vram_juggler.py", description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="command", required=True)

    sp = sub.add_parser("status", help="show loaded models and GPU VRAM")
    sp.set_defaults(func=cmd_status)

    sp = sub.add_parser("unload", help="unload the serving model (manual)")
    sp.add_argument("--model", help="model id (default: $PI_MODEL or the "
                                    "single loaded model)")
    sp.add_argument("--unload-timeout", type=int, default=120)
    sp.set_defaults(func=cmd_unload)

    sp = sub.add_parser("reload", help="reload the model (manual)")
    sp.add_argument("--model", help="model id (default: $PI_MODEL)")
    sp.add_argument("--load-timeout", type=int, default=300)
    sp.set_defaults(func=cmd_reload)

    sp = sub.add_parser("run", help="unload -> run task -> reload")
    sp.add_argument("--model", help="model id to unload/reload (default: "
                                    "$PI_MODEL or the single loaded model)")
    sp.add_argument("--idle-mib", type=int, default=1024,
                    help="VRAM counts as freed when total used <= this "
                         "(default 1024)")
    sp.add_argument("--unload-timeout", type=int, default=120)
    sp.add_argument("--vram-timeout", type=int, default=60,
                    help="warn-only wait for VRAM to settle (default 60)")
    sp.add_argument("--load-timeout", type=int, default=300,
                    help="max wait for the reload (default 300; swap's "
                         "healthCheckTimeout is 300)")
    sp.add_argument("--task-timeout", type=int,
                    help="kill the task after N seconds (default: no limit)")
    sp.add_argument("--no-reload", action="store_true",
                    help="leave the model unloaded afterwards")
    sp.add_argument("cmd", nargs=argparse.REMAINDER,
                    help="task command after -- (flags must come before --)")
    sp.set_defaults(func=cmd_run)

    args = ap.parse_args(argv)
    args.func(args)


if __name__ == "__main__":
    main()