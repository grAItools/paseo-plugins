# 0009. Batch comments with a quiet timer, with a manual mode and a retry tick

- Status: Superseded by [0021](0021-immediate-and-review-modes.md) and [0023](0023-no-retry-timer.md)
- Date: 2026-12-16 (0.1.0)

## Context

A 5-second debounce would start turns while the reviewer is still writing, and other events could hold it off (review
finding R5).

## Decision

A changed comments hash armed a quiet timer: `quietSeconds` (30) from the last change, up to `maxWaitSeconds` (120)
after the first. A `manual` mode sent only on "Send now". A 60-second retry tick ran a decision for agents due after a
failed send or a switch back to auto mode, and never while a quiet timer was armed, so it could not undo the timer.
0.1.0 later accepted a `quietSeconds` of 0 at the user's request.

## Consequences

- A reviewer who paused briefly between comments did not start the agent after the first one.
- The pill showed "no answer for N min" for a notified thread still waiting after 10 minutes.
- 0.3.0 replaced all of this with two send modes and no timers.
