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

A plain `paseo plugin update <id>` follows the latest commit on `main`, whichever plugin that commit changed.

Before 2026-12-02 this repository was `paseo-claude-enhancements`, with that plugin at its root. An install from then
cannot update past the move: remove it, which deletes its settings, and install it again from the new source.

## Contributing

See [dev/CONTRIBUTING.md](dev/CONTRIBUTING.md) for setup, checks, adding plugins, commit messages, and releases. To
report a vulnerability, see [.github/SECURITY.md](.github/SECURITY.md).
