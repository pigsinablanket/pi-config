---
name: nix
description: "Nix/NixOS toolkit: search packages, options, and wiki articles (search.nixos.org Elasticsearch + wiki.nixos.org MediaWiki), plus bundled pinned references for NixOS system management (rebuild, deployment, installation, LUKS, impermanence, anti-patterns), the Nix language, and nixpkgs package development. Use for finding Nix packages or configuration options, managing NixOS/Home Manager systems, writing or reviewing Nix expressions, or nixpkgs packaging work."
---

# Nix Skill

Four layers:

| Layer | What | Where |
|---|---|---|
| Search | packages, options, wiki articles | `search.js`, `wiki.js` (docs below) |
| Management | NixOS system administration | `management/` |
| Language | Nix expressions, built-ins | `nix-language/` |
| Packaging | nixpkgs package development | `nixpkgs-development/` |

## Behavioral rules

### 1. Execution context — ask first

Before suggesting any commands, establish where they will run. NixOS management
involves multiple machines; commands that work on the NixOS host fail on macOS
or non-NixOS Linux. If unsure, ask: *"Where are you editing configs, and where
does nixos-rebuild run?"*

| Machine | `nixos-rebuild` / `nixos-option` | `nix eval` | search.nixos.org |
|---|---|---|---|
| NixOS host | yes | yes | yes |
| macOS / non-NixOS Linux with Nix | `--target-host` only; no `nixos-option` | yes | yes |
| Any machine (web) | — | — | yes (`./search.js`) |

### 2. Option verification — always verify before suggesting

**Never suggest a NixOS or Home Manager option from memory alone.** Option
names change between versions; wrong options fail silently or produce confusing
errors. Verify first:

1. `./search.js "<option.path>" --type options --channel <your-channel>` (works from anywhere — see below)
2. `nixos-option <option.path>` on the NixOS host
3. `man configuration.nix | grep -A3 <name>` on the host

### 3. Nix style

- Never search `/nix/store` (e.g. `find /nix/store/*foo-* -name libfoo.so`)
  and never copy a literal store path. Find the providing package with
  `nix-locate`, and refer to it through Nix: `${pkgs.foo}/lib` or
  `lib.makeLibraryPath [ pkgs.foo ]`.
- Do not quote attribute names that are valid identifiers
  (`[A-Za-z_][A-Za-z0-9_'-]*`, dashes included). Write `pkgs.foo-bar` and
  `packages.x86_64-linux`, not `pkgs."foo-bar"`.

## Routing

| Task | Go to |
|---|---|
| Find a package: name, version, source file | `./search.js` (docs below) |
| Look up a NixOS / Home Manager option | `./search.js --type options` (docs below) |
| Wiki article / how-to guide | `./wiki.js` (docs below) |
| Rebuild / activate / rollback / test VM | `management/vm-management.md` |
| Install NixOS on a new machine | `management/installation.md` |
| Build ISO / disk image / VM image | `management/image-building.md` |
| Configure modules, flakes, packages, services | `management/configuration.md` |
| Ephemeral root / wipe on boot / impermanence | `management/impermanence.md` |
| LUKS encryption / remote unlock (SSH, Tailscale) | `management/luks.md` |
| Host health checks / webhook alerts | `management/monitoring.md` |
| Something isn't working / weird behavior | `management/anti-patterns.md` |
| Write, explain, debug, review Nix expressions | `nix-language/README.md` first |
| nixpkgs packaging, overrides, overlays, lib APIs, PRs | `nixpkgs-development/README.md` first |

---

# Search

## Package & option search (`search.js`)

Search [search.nixos.org](https://search.nixos.org) data via its Elasticsearch backend.

### Setup

```bash
cd ~/.pi/agent/skills/nix
npm init -y  # only needed once; no deps required
```

No npm dependencies — uses native `fetch` (Node 18+).

### Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `NIX_ES_URL` | `https://nixos-search-7-1733963800.us-east-1.bonsaisearch.net` | Elasticsearch host |
| `NIX_ES_USER` | `aWVSALXpZv` | Read-only username |
| `NIX_ES_PASS` | `X8gPHnzL52wFEekuxsfQ9cSh` | Read-only password |
| `NIX_ES_SCHEMA` | `48` | Schema version for index alias |
| `NIX_ES_CHANNEL` | `unstable` | Default NixOS channel |

### Usage

```bash
./search.js "hello"
./search.js "nginx" --type packages
./search.js "networking.firewall" --type options
./search.js "docker" --num 5
./search.js "wireguard" --channel stable
./search.js "hello" --fetch
```

| Flag | Default | Description |
|------|---------|-------------|
| `--type` | `packages` | Search type: `packages`, `options`, `all` |
| `--num N` | 10 | Max results to display |
| `--channel` | `unstable` | NixOS channel (`unstable`, `24.05`, `25.11`, etc.) |
| `--fetch` | off | Download `.nix` source files to `/tmp` |

### Output

Packages show name, version, description, attribute, supported systems, and
the exact nixpkgs source file/line. Options show type, default, and
description. With `--fetch`, the raw `.nix` file is downloaded from GitHub to
`/tmp/nix-{attr}.nix` (channel maps to branch: `unstable` → `master`,
`25.11` → `release-25.11`).

### Errors

- **Network error** → Check ES_URL and connectivity
- **401/403** → Check credentials
- **404 index** → Index may have rotated; check `NIX_ES_INDEX`

## Wiki search (`wiki.js`)

Search [wiki.nixos.org](https://wiki.nixos.org) via the MediaWiki API.

### Usage

```bash
./wiki.js "search query"                    # Search wiki articles
./wiki.js --page "Page Title"               # Get page details
./wiki.js --page "Page Title" --sections    # Show table of contents
./wiki.js --page "Page Title" --info        # Show description, categories, last edit
./wiki.js --page "Page Title" --wikitext    # Show raw wikitext source
```

| Flag | Default | Description |
|------|---------|-------------|
| `--num N` | 10 | Max search results |
| `--page TITLE` | — | Look up a specific page by title |
| `--sections` | off | Show page sections (table of contents) |
| `--info` | off | Show page info (description, categories, last edit) |
| `--wikitext` / `--wt` | off | Show raw wikitext source |

`WIKI_API_URL` (default `https://wiki.nixos.org/w/api.php`) overrides the endpoint.

### Notes

- The wiki uses the **Translate extension** — many pages have `<translate>` tags
  and language variants (e.g., `Page/zh`, `Page/ru`). Search results include
  translated variants.
- Page extracts from the API are often empty due to the Translate extension;
  use `--wikitext` for full content.

---

# Bundled references

The `management/`, `nix-language/`, and `nixpkgs-development/` directories hold
generated/hand-written reference knowledge. Each `sources.json` pins the exact
upstream revision the references were produced from — check it before making
version-specific claims; the pinned revision may not match the user's install.

## `management/` — NixOS system management

From [michalzubkowicz/nixos-management-skill](https://github.com/michalzubkowicz/nixos-management-skill)
(MIT — see `management/LICENSE`). Covers flakes vs channels, `nixos-rebuild`
workflows, remote deployment tooling (deploy-rs, colmena, nixos-anywhere), and
secret management (agenix vs sops-nix). Route via the table above; when
something is misbehaving, read `anti-patterns.md` before debugging further.

## `nix-language/` — Nix language

From [olafkfreund/nix-skills](https://github.com/olafkfreund/nix-skills)
(`nix-language` skill): generated from the Nix manual, pinned to NixOS/nix
revision `2c73b59da29606068c0c98db015dd3a66955525d` (see
`nix-language/sources.json`). LGPL-2.1 (`nix-language/COPYING`).

**Read `nix-language/README.md` first** — it defines the version-discipline,
section-routing, verification, and style rules for using
`nix-language/references/{language,builtins}.md`.

## `nixpkgs-development/` — nixpkgs package development

From olafkfreund/nix-skills (`nixpkgs-development` skill): generated from
NixOS/nixpkgs documentation, pinned to nixpkgs revision `4593931c855e7cf2ab412b659dd2841030f753df`
/ source version 26.11 (see `nixpkgs-development/sources.json`). MIT
(`nixpkgs-development/COPYING`).

**Read `nixpkgs-development/README.md` first** — it routes to
`references/{packaging,customization,helpers,library,contributing}.md` and
covers nixpkgs-review usage and the "search upstream issues/PRs before
working around a build failure" rule.

## Attribution

- `management/` — [michalzubkowicz/nixos-management-skill](https://github.com/michalzubkowicz/nixos-management-skill), MIT License, (c) 2026 Michał Zubkowicz.
- `nix-language/`, `nixpkgs-development/` — [olafkfreund/nix-skills](https://github.com/olafkfreund/nix-skills); references generated from upstream NixOS/nix (LGPL-2.1) and NixOS/nixpkgs (MIT) documentation; revision pins in each `sources.json`.
- `search.js`, `wiki.js`, and this file — local to this skill.