---
name: vram-juggler
description: "Free the VRAM held by pi's own llama-swap-served model, run a GPU-heavy task (training, rendering, CUDA builds, video encoding, running another local model), then reload the model automatically. Use whenever the user asks to run something that needs the GPU/VRAM while the local LLM is occupying it. Works with any llama-swap setup; nothing model-specific is hardcoded."
---

# VRAM juggler

pi's model runs in VRAM through llama-swap. This skill frees that VRAM, runs a
task that needs the GPU, and restores the model — in one command, automatically.

Scripts live in `scripts/` relative to this skill directory.

## Quick start

```bash
SKILL=~/.pi/agent/skills/vram-juggler

# What is loaded right now, and how much VRAM is in use?
python3 "$SKILL/scripts/vram_juggler.py" status

# Free VRAM, run a task, reload the model:
python3 "$SKILL/scripts/vram_juggler.py" run -- <command...>
```

## Choosing the task form

- **Simple one-liners** (a quick `nvidia-smi` check, a single encode): pass the
  command directly after `--`.
- **Anything non-trivial**: write a script to `/tmp/vram-task.sh` first, then
  run `vram_juggler.py run -- bash /tmp/vram-task.sh`. Prefer this — the task
  is reviewable, re-runnable, and immune to quoting problems.

The cycle: unload the loaded model → wait for VRAM to be released → run the
task (output streamed through, exit code preserved) → reload the model. The
reload happens **even if the task fails or is interrupted**.

## Rules

- The task runs **synchronously**; the model is only reloaded after the task
  exits. Never background the task from inside the script — the reload would
  race the GPU work.
- Long tasks (training, rendering): pass a generous `timeout` to the bash tool
  call. The script waits for the task, and reloading a large model can take
  minutes (`--load-timeout`, default 300s).
- Only one loaded model is assumed. If swap reports several and none matches
  `$PI_MODEL`, pass `--model <id>`.
- If nothing is loaded, `run` simply executes the task (nothing to free).
- `--no-reload` leaves the model unloaded; pi's next request lazy-loads it via
  swap anyway.

## Exit codes

| Code | Meaning |
|------|---------|
| 0 | task ran and the model was reloaded |
| task's own code | task failed (the model was still reloaded) |
| 2 | unload failed — the task was **not** started |
| 5 | reload failed — the task finished; pi's next request self-heals via swap's lazy-load, but verify with `status` or `reload` |

## Flags (must come before `--`)

`--model ID` · `--task-timeout SECS` · `--load-timeout SECS` (300) ·
`--unload-timeout SECS` (120) · `--idle-mib N` (1024; VRAM settle threshold) ·
`--vram-timeout SECS` (60, warn-only) · `--no-reload`

## Configuration

Swap endpoint and API key, in resolution order:

1. `LLAMA_SWAP_URL` / `LLAMA_SWAP_API_KEY` environment variables
2. the same names in `~/.config/pi-config/config.env`
3. auto-discovered from `~/.pi/agent/models.json`: the `llamacpp` provider's
   `baseUrl` minus its `/v1` suffix, and its `apiKey`
4. default `http://127.0.0.1:8080`

The model to restore: `--model`, else `$PI_MODEL` if it is loaded in swap,
else the single loaded model.

## Safety notes

- Unloading the serving model mid-session is safe: the bash tool runs between
  generations (no tokens are needed while the model is down), and pi talks to
  swap, so even a failed reload recovers on the next request.
- A lockfile (`/tmp/vram-juggler.lock`) prevents concurrent juggles.
- `unload` and `reload` subcommands exist for manual/debug use.