# 0008. Connect one agent per root, and hand over only after the start message

- Status: Accepted
- Date: 2026-12-16 (0.1.0)

## Context

A review belongs to a root, and two agents answering the same threads would conflict (open question 6). A connect whose
start message failed could leave no agent connected, or orphan the earlier message of an agent connecting again (review
findings S4, advisor pass on revision 3).

## Decision

Only one agent is connected to a root. `connect` uses `deliver` for the start message, which lists every waiting thread.
Only after it succeeds is another agent on that root disconnected, without a message to it, and the result says "moved
from <title>". If any step fails, this agent's previous metadata is put back, and the root's other agent is untouched.

## Consequences

- Connecting another agent moves the review to it.
- A known limit from the second review of 0.1.0, still open: a connect that moves an agent to a different root first
  disconnects it from the old one, so if the new connect fails the agent is connected nowhere
  ([design](../design.md#known-limits)).
- 0.1.0 also left a takeover whose clearing of the previous agent failed with the new start message queued and
  untracked; since 0.3.0 that start message is withdrawn.
