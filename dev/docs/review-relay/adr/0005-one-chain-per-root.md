# 0005. Run each root's work in order on one promise chain

- Status: Accepted
- Date: 2026-12-16 (0.1.0)

## Context

Checks and sends could run at once, and messages waiting in the queue could race (review finding R4). A timer or "Send
now" firing after a disconnect could write the state back (S5).

## Decision

Each root has a promise chain. Restore, connect, disconnect, the decisions and the hooks' work all run on it in order.
Every step that enters the chain checks again that the agent is still the one connected to that root.

## Consequences

- A late timer or a late button press after a disconnect does nothing.
- Work for one root waits behind slow work for that root, but never behind another root.
