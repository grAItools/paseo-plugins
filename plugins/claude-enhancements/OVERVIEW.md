Compacts idle Claude Code agents shortly before their 1 hour prompt cache expires, so that coming back to a long
chat does not pay for the whole context again. It starts in dry-run mode, which only writes to the plugin log.

An agent is compacted 50 to 57 minutes after its last request if it has at least 150,000 tokens of context, is idle
with nothing of its own running or scheduled, and has no question open. Child agents are left alone; a parent can be
compacted while its child agent runs. The chat is marked as
finished again when the compaction ends.

A second switch, off by default, starts Claude Code with `CLAUDE_CODE_ENTRYPOINT=Paseo`.

The plugin reads Claude Code's session transcripts on the daemon machine. It needs Paseo 0.17.4 or later.
