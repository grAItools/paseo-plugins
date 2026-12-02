# Claude enhancements

A [Paseo](https://paseo.sh) plugin for Claude Code agents. Requires Paseo 0.17.4 or later and, for the compaction,
a Claude Code that uses the 1 h prompt cache.

- **Idle compaction**: sends `/compact` to an idle agent 50 to 57 minutes after its last request, when its context
  holds at least 150,000 tokens. It starts in **dry-run** mode, which only logs what it would do.
- **Entrypoint label** (off): starts Claude Code with `CLAUDE_CODE_ENTRYPOINT=Paseo`. Anthropic has not said
  whether custom values are acceptable. Decide for yourself before turning it on.

```bash
paseo plugin install git:grAItools/paseo-plugins:plugins/claude-enhancements --ref claude-enhancements-v0.1.0
paseo plugin logs claude-enhancements
```

The switches are in the plugin's settings screen (Settings → Plugins). The plugin reads the session transcripts in
`~/.claude/projects` on the daemon machine and sends nothing anywhere except `/compact` to the agent. Its log
holds agent IDs, sizes and ages, and no message text.

The conditions, limits and reasons are in [docs/design.md](docs/design.md). To work on it, see the
[repository README](../../README.md).
