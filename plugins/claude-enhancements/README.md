# Claude enhancements

A [Paseo](https://paseo.sh) plugin for Claude Code agents. Requires Paseo 0.17.4 or later.

**Entrypoint label** (off by default): starts Claude Code with `CLAUDE_CODE_ENTRYPOINT=Paseo`. Anthropic has not said
whether custom values are acceptable. Decide for yourself before turning it on.

- Turning it on or off, and updating or reloading the plugin while it is on, makes Paseo reopen each open session before
  its next prompt, which ends that session's crons, wake-ups and background work.
- Claude Code's default auto-compact window of about 400k tokens may not apply to a custom label. To be sure of it, set
  `autoCompactWindow` for each model in `~/.claude/settings.json`.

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
