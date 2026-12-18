# 0012. Reserve one compaction per running agent before a long pause

- Status: Accepted. Amends [0007](0007-adaptive-threshold.md).
- Date: 2026-12-11 (0.4.0)

## Context

In a long pause the prompt caches expire and the agents are compacted, by `compactBeforePause` or by Auto Compact for
Claude after 55 idle minutes, and that uses the window too. 113 compactions in this host's transcripts (2026-12-04 to
11), weighted by API price (input 1, cache write 1.25, cache read 0.1, output 5), show that a compaction reads the whole
context (median 309k tokens, p90 371k) and writes a summary (median 4.4k tokens). With a cold cache that costs up to 1.7
minutes (p90) of an active agent (median 234k weighted tokens a minute), and with a warm one about 0.25.

## Decision

When the reset comes more than 50 minutes after the agents stop (now plus the wind-down), the adaptive reserve also
keeps one compaction for each running agent and subagent, each costing 2 minutes of its share of the burn rate: `agents
× (r / agents) × 2 min`, that is `2 min × r`, since the rate already grows with the number of agents.

## Consequences

- Subagents are stopped rather than compacted; their share stays as margin.
- The status shows this part of the reserve.
