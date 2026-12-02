# Claude enhancements

A [Paseo](https://paseo.sh) plugin for Claude Code agents. Requires Paseo 0.17.4 or later.

**Entrypoint label** (off by default): starts Claude Code with `CLAUDE_CODE_ENTRYPOINT=Paseo`. Anthropic has not said
whether custom values are acceptable. Decide for yourself before turning it on.

```bash
paseo plugin install git:grAItools/paseo-plugins:plugins/claude-enhancements --ref claude-enhancements-v0.2.0
paseo plugin logs claude-enhancements
```

The switch is in the plugin's settings screen (Settings → Plugins). The plugin reads no transcripts and sends nothing
anywhere.

Version 0.2.0 removed idle compaction, which 0.1.x had. For that, see
[Auto Compact for Claude](https://github.com/babo-jeonguk/paseo-auto-compact-for-claude), a separate plugin by another
author.

The reasons and limits are in [docs/design.md](docs/design.md). To work on it, see the
[repository README](../../README.md).
