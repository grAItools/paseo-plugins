# 0002. Compact idle agents before their prompt cache expires

- Status: Superseded by [0004](0004-remove-idle-compaction.md)
- Date: 2026-12-02 (0.1.0)

## Context

A session that has been idle for more than an hour pays for its whole context again, as a cache write at twice the input
price. Claude Code's own `idleCompaction` avoids this, but it needs an interactive session or one of a fixed list of
entrypoints. Paseo drives Claude Code through the SDK (`sdk-cli`), which is neither. Compacting while the cache is still
warm costs one cache read of the context plus the summary, and the next turn then starts from a small context, whether
or not the cache has expired by then.

## Decision

Once a minute the plugin looked at each agent and sent `/compact` to an idle top-level Claude agent whose last request
started 50 to 57 minutes ago, whose context held at least 150,000 tokens, and which had no background work, subagents,
crons or recent wake-ups. It started in dry-run mode.

- It compared wall-clock times and kept no per-agent timers, because timers stop during a suspend.
- After 57 minutes it did nothing: compacting a cold context costs more than the next turn would.
- One attempt per user message, so a failing `/compact` could not repeat every hour.
- Paseo did not publish Claude subagents, crons and wake-ups as background work, so it read the Claude Code transcript
  for them.

The full conditions are in `plugins/claude-enhancements/docs/design.md` at the tag `claude-enhancements-v0.1.1`.

## Consequences

- It worked: the first real compaction, on 2026-12-02, took an agent from 154,368 to 15,392 tokens.
- A send interrupts whatever runs, so a turn that started in the milliseconds before it was interrupted; the SDK had no
  option to send only when idle.
- The compaction turn marked the chat as finished again and could send a push notification.
