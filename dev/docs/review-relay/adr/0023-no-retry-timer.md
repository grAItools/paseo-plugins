# 0023. No retry timer: a failed send shows in the pill and is resent on demand

- Status: Accepted. Supersedes the retry tick of [0009](0009-batch-with-a-quiet-timer.md).
- Date: 2026-12-18 (0.3.0)

## Context

The 60-second retry tick ran a decision for agents due after a failed send ([0009](0009-batch-with-a-quiet-timer.md)).
0.3 removes the timers ([0021](0021-immediate-and-review-modes.md)), so failures need another way back.

## Decision

One flag, `needsResend`, marks a failure: a failed delivery, decision or restore, a submit that could not start the
watcher, a comment change that could not be read, or a message that may not have reached the queue. The status reports
`failed`, and the pill offers Retry (Submit review in Review mode). In Immediate mode the next comment change also
resends, because a failed send leaves its threads unsent. A successful send, or a decision with nothing to send, clears
the flag.

## Consequences

- Nothing resends by itself while no comment changes.
- A failed connect runs the root agent's decision at once, since the connect consumed the comments hash.
- Error rows stay at one per run of failures.
