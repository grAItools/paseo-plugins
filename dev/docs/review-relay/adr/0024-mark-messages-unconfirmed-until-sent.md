# 0024. Store an unconfirmed mark with each message until its send succeeds

- Status: Accepted
- Date: 2026-12-18 (0.3.0)

## Context

A send that failed twice, and whose rollback write failed too, left the state claiming a message that never went; so did
a crash between the state write and the send. A first fix kept a marker in memory, which a restart lost (in-house
review, second pass).

## Decision

`pending.unconfirmed` is written with the state before a send and cleared by one more write after it succeeds. A read
that finds a marked message missing from the queue treats it as never sent: its threads and overall comment count as
unsent again, and the mode it replaced comes back.

## Consequences

- It works across restarts.
- A send that succeeds costs one more state write.
