# 0003. Store each connection's state in the agent's metadata, before each send

- Status: Accepted
- Date: 2026-12-16 (0.1.0)

## Context

The first design kept what was notified only in memory and counted a thread as sent before the agent answered, so a
restart or a failed turn could lose threads (review finding R3).

## Decision

Every connected agent has `metadata.reviewRelay`: the root, the workspace, when it connected, the notified keys with
their send times, the overall comment's hash, and the pending message. The state is written before each send, and
restarts begin from it.

## Consequences

- Together with Paseo's SQLite queue (F6), a daemon restart loses no thread. A crash in the middle of a merge can
  deliver one thread twice, which is harmless: the agent reads the current list.
- `notified` keeps only keys still waiting, so it stays small.
- The current fields are in [the design](../design.md#stored-state). 0.3.0 added `mode` and `pending.unconfirmed`
  ([0021](0021-immediate-and-review-modes.md), [0024](0024-mark-messages-unconfirmed-until-sent.md)).
