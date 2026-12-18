# 0001. Label Claude Code sessions as Paseo, off by default

- Status: Accepted
- Date: 2026-12-02 (0.1.0)

## Context

Users report that `sdk-*` sessions, which is how Paseo drives Claude Code, use up the subscription's 5-hour window
faster than other entrypoints (anthropics/claude-code#97074; no explanation from Anthropic there when this was written).
Claude Code reads its entrypoint from `CLAUDE_CODE_ENTRYPOINT`.

## Decision

A switch, off by default, makes the plugin start Claude Code with `CLAUDE_CODE_ENTRYPOINT=Paseo`.

- `Paseo` is a truthful name for the client. The plugin never claims to be another client.
- The switch is off by default, because Anthropic has not said whether custom values are acceptable.

## Consequences

- A custom label may lose the auto-compact window that Claude Code gives known entrypoints, and it does not bring back
  `idleCompaction`. Both were read in Claude Code's code, not measured; see [the design](../design.md#entrypoint-label).
- The 0.1 rollout plan turned the label on after idle compaction, and separately, so that its effect could be measured
  alone.
- How the hook is added is [0003](0003-open-hook-only-while-label-on.md).
