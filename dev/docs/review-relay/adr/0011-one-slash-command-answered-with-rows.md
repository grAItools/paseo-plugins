# 0011. One `/review-relay` command, answered with chat rows

- Status: Accepted
- Date: 2026-12-16 (0.1.0; a row for every command since 0.1.1)

## Context

Slash commands have no result: `onSubmit` returns nothing (F8). `/review` collides with Claude Code's own command
(review finding R9). The pill was shown only while connected but had a Connect button (R10).

## Decision

- One slash command, `/review-relay`, with arguments for the other actions.
- Answers appear as plugin rows in the agent's chat, drawn by a timeline renderer. Since 0.1.1 every command answers
  with a row, including "not connected", "nothing waiting" and an unknown argument; rows are never written to an
  archived agent.
- The composer pill is shown only for connected agents, with no Connect button; connecting is done with the slash
  command. It polls a `review.status` RPC.

## Consequences

- 0.1.0 left `/review-relay off` and `send` on an agent that wasn't connected failing silently, since the slash command
  drops RPC results; the live tests found it, and 0.1.1 added the rows.
- The arguments in use now are in [the design](../design.md#client).
