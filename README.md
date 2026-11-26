# pi-config

Shared config for the [pi](https://github.com/badgooddog/pi) coding agent:
skills, extensions, and prompt templates, with secrets encrypted via
[age](https://age-encryption.org/).

## Layout

```
skills/        pi skills (symlinked into ~/.pi/agent/skills)
extensions/    pi extensions (symlinked into ~/.pi/agent/extensions)
prompts/       pi prompt templates (symlinked into ~/.pi/agent/prompts)
secrets/       age-encrypted config (config.env.age — committed)
keys/          age public recipient key (committed; private key stays local)
```

## Setup (per machine)

This repo is a flake. Skill runtime deps (python3, etc.) are expected from
your normal environment; the flake only provides `age`:

```bash
# one time: create an age keypair (private key stays in ~/.age/)
age-keygen -o ~/.age/private.key

# clone, then (either works):
nix run .#setup   # one-shot: decrypt secrets + link skills (age included)
./setup.sh        # if age is already on your PATH
# or: nix develop, then ./setup.sh
```

`setup.sh` decrypts `secrets/config.env.age` to
`~/.config/pi-config/config.env` (chmod 600) and symlinks
`skills/`, `extensions/`, and `prompts/` into `~/.pi/agent/`.

## Updating secrets

```bash
# edit the decrypted file
$EDITOR ~/.config/pi-config/config.env

# re-encrypt
age -r "$(cat keys/recipient.txt)" -o secrets/config.env.age < ~/.config/pi-config/config.env
git add secrets/config.env.age && git commit -m "update secrets"
```

To add a new machine as a recipient, include its public key too:
`age -r "$(cat keys/recipient.txt)" -r new-machine.pub -o secrets/config.env.age < ...`

## Notes

- Skills read config from `~/.config/pi-config/config.env` (override the
  location with `PI_CONFIG_ENV`). Real environment variables always win.
- Never commit the decrypted `config.env` or `~/.age/private.key`.
