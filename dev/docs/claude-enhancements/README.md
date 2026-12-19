# Claude Enhancements: development documents

What the plugin does for its users is in [its README](../../../plugins/claude-enhancements/README.md) and
[OVERVIEW](../../../plugins/claude-enhancements/OVERVIEW.md); what changed in each version is in [its
changelog](../../../plugins/claude-enhancements/CHANGELOG.md).

- [design.md](design.md): how the entrypoint label and the usage guard work now, their settings, limits and code.

## Decision records

| ADR | Decision | Status |
| --- | --- | --- |
| [0001](adr/0001-label-sessions-as-paseo.md) | Label Claude Code sessions as Paseo, off by default | Accepted |
| [0002](adr/0002-compact-idle-agents.md) | Compact idle agents before their prompt cache expires | Superseded by 0004 |
| [0003](adr/0003-open-hook-only-while-label-on.md) | Add the open hook only while the label is on | Accepted |
| [0004](adr/0004-remove-idle-compaction.md) | Remove idle compaction in favour of Auto Compact for Claude | Accepted |
| [0005](adr/0005-pause-by-asking-agents-to-wrap-up.md) | Pause agents before the usage limit by asking them to wrap up | Accepted |
| [0006](adr/0006-read-usage-from-paseo.md) | Read usage from Paseo's usage cache | Accepted |
| [0007](adr/0007-adaptive-threshold.md) | Pause at an adaptive threshold from the burn rate | Accepted |
| [0008](adr/0008-keep-the-pause-in-agent-metadata.md) | Keep the pause in agent metadata | Accepted |
| [0009](adr/0009-restart-with-a-queued-message.md) | Restart paused agents with a queued message after the reset | Accepted |
| [0010](adr/0010-keep-the-first-paseo-client.md) | Keep the first Paseo client the plugin is handed | Accepted |
| [0011](adr/0011-count-and-stop-background-subagents.md) | Count background subagents as work, and ask their parents to stop them | Accepted |
| [0012](adr/0012-reserve-a-compaction-per-agent.md) | Reserve one compaction per running agent before a long pause | Accepted |
| [0013](adr/0013-age-polled-readings-by-paseos-cache.md) | Age polled readings by Paseo's 15-minute usage cache | Accepted |
