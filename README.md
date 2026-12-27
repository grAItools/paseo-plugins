# paseo-plugins

Plugins for [Paseo](https://paseo.sh).

| Plugin | What it does |
|---|---|
| [claude-enhancements](plugins/claude-enhancements) | Can label Claude Code sessions as Paseo, and pause Claude agents before the usage limit |
| [review-relay](plugins/review-relay) | Sends review comments written in VS Code or the Review Relay viewer to a Paseo agent, which answers them in place |

## Install

Each plugin is a folder below `plugins/`, named after its plugin ID, and has its own tags, `<id>-v<version>`:

```bash
paseo plugin install git:grAItools/paseo-plugins:plugins/<id> --ref <id>-v<version>
paseo plugin update <id> --ref <id>-v<version>
```

**Paseo takes every commit on `main` as a new version of every plugin here.** Its update check compares the installed
commit with the latest one on `main`; it ignores the tags, the plugins' version numbers, and which plugin a commit
changed. It also forgets the `--ref` you installed with. So:

- an offered update may change nothing in your plugin, or bring changes that are not in a tagged release yet;
- `paseo plugin update <id>` without `--ref`, or with `--all`, installs the latest commit on `main`;
- to stay on tagged releases, always update with `--ref <id>-v<version>`. Paseo installs no update until you apply it.

Each plugin's `CHANGELOG.md` says what changed, with what is not in a release yet under `Unreleased`.

Before 2026-12-02 this repository was `paseo-claude-enhancements`, with that plugin at its root. An install from then
cannot update past the move: remove it, which deletes its settings, and install it again from the new source.

## Contributing

See [dev/CONTRIBUTING.md](dev/CONTRIBUTING.md) for setup, checks, adding plugins, commit messages, and releases. To
report a vulnerability, see [.github/SECURITY.md](.github/SECURITY.md).
