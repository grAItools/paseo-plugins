# Design

A Paseo plugin for Claude Code agents with one switch, the **entrypoint label**: it starts Claude Code with
`CLAUDE_CODE_ENTRYPOINT=Paseo`.

## Why

Users report that `sdk-*` sessions, which is how Paseo drives Claude Code, use up the subscription's 5-hour window
faster than other entrypoints (anthropics/claude-code#97074; no explanation from Anthropic there when this was written).
`Paseo` is a truthful name for the client. The plugin never claims to be another client. The label is off by
default, because Anthropic has not said whether custom values are acceptable.

## Behaviour

While the switch is on, `agent.open.before` adds `CLAUDE_CODE_ENTRYPOINT=Paseo` for provider `claude` and keeps the rest
of the environment, so it works next to other plugins that add variables there.

- The hook is registered only while the switch is on. Adding or removing it makes Paseo reopen every open session before
  its next prompt, which ends the crons, wake-ups and background work of that session. The same happens on a plugin
  start, stop or reload while the label is on. Running turns are not interrupted.
- The hook is added 2 s after the plugin starts, because the daemon can miss one added while the plugin is loading.
  If `label on` is missing from the log after a start, toggle the switch.
- In both `sdk-cli` to `Paseo` reopens found in the transcripts on 2026-12-02, the earlier prefix was read from the cache.

## Settings

A `defineSettings` document in host scope: `labelEnabled` (false). Only client code can write settings, so a small
settings screen edits it. The version is still 1: settings saved by 0.1.x have three more keys, which the schema
drops, so the label choice survives the update. Settings that are invalid when read leave the label as it is, off after
a start.

## Idle compaction, removed in 0.2.0

Versions 0.1.x also sent `/compact` to idle agents shortly before their 1 h prompt cache expired. It worked: the first
real compaction, on 2026-12-02, took an agent from 154,368 to 15,392 tokens. It was removed because
[Auto Compact for Claude](https://github.com/babo-jeonguk/paseo-auto-compact-for-claude) does the same with a countdown,
a skip button and a confirmed result for each compaction. Never run 0.1.x with compaction on next to it. The design and
its reasons are in this file at the tag `claude-enhancements-v0.1.1`.

## Code

| File | Content |
|---|---|
| `shared/settings.ts` | settings document |
| `server/label.ts` | the change to the open request |
| `index.server.ts` | wiring: settings, hook, cleanup |
| `client/settings-screen.tsx`, `index.client.tsx` | settings screen |

Unit tests (`node --test`) cover the change to the request and the settings of 0.1.x. Type check and tests run in CI.
