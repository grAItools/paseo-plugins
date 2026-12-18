# 0004. Remove idle compaction in favour of Auto Compact for Claude

- Status: Accepted
- Date: 2026-12-02 (0.2.0)

## Context

[Auto Compact for Claude](https://github.com/babo-jeonguk/paseo-auto-compact-for-claude) compacts idle agents as
[0002](0002-compact-idle-agents.md) did, with a countdown, a skip button and a confirmed result for each compaction. Two
plugins compacting the same agents would compete.

## Decision

Remove idle compaction, its transcript parser and its three settings. The plugin keeps only the label.

The settings document stays at version 1. Settings saved by 0.1.x have three more keys, which the schema drops, so a
saved label choice survives the update.

## Consequences

- Never run 0.1.x with compaction on next to Auto Compact for Claude.
- The plugin reads no transcripts.
