# 0007. Pause at an adaptive threshold from the burn rate

- Status: Accepted. Amended by [0012](0012-reserve-a-compaction-per-agent.md) and
  [0013](0013-age-polled-readings-by-paseos-cache.md).
- Date: 2026-12-09 (0.3.0)

## Context

Stopping as late as is safe matters: the prompt cache lives at most an hour, so the shorter the pause, the likelier a
warm cache at the restart. Usage comes in whole percents, so a short slope alone read 0 %/min in a live check while
three agents were working.

## Decision

The default, Adaptive, measures the burn rate of each window that has not reset: the larger of the usage divided by the
time since the window began, and a least-squares slope over the last 20 minutes when its readings span at least five.
The guard pauses when the usage reaches `100 − r × (age of the reading + 5 min of wind-down) − (1 + 0.5 × running agents
and subagents)%`, the margin capped at 5% and the threshold held between 50% and 98%, and the projected run-out comes
before the reset (or the usage is at 98%).

Fixed, the other choice, pauses at a percent the user sets.

Both need work running and the reset more than five minutes away.

## Consequences

- The threshold moves with the reading's age and the number of agents; the status shows it.
- The formula, the limits and what counts as work are in [the design](../design.md#the-threshold).
