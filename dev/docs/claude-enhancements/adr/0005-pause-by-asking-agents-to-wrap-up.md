# 0005. Pause agents before the usage limit by asking them to wrap up

- Status: Accepted. Amended by [0011](0011-count-and-stop-background-subagents.md).
- Date: 2026-12-09 (0.3.0)

## Context

Running Claude agents should not hit the subscription's 5-hour or weekly limit mid-turn, and they should carry on by
themselves after the reset, at as low a cost as possible. Paseo has no cancel for plugins, and turn hooks only notify,
so a plugin cannot block a turn.

## Decision

An opt-in usage guard. When usage reaches the threshold ([0007](0007-adaptive-threshold.md)), each running Claude agent
gets a wrap-up message as a steer into its turn: finish the step, leave the work resumable, end the turn. A turn that
starts during the pause gets the same steer, unless `steerNewTurns` is off.

- Idle agents get nothing. A message would start a turn, and pay the prefill the guard exists to save. (Since 0.4.0,
  idle agents with running background subagents are the exception: [0011](0011-count-and-stop-background-subagents.md).)
- No hard interrupt. An agent that reaches the limit anyway ends its turn, which costs nothing, and is marked paused.
- An agent waiting for a permission is marked, not steered: in Paseo 0.19.3 a steer from a plugin denies the agent's
  pending permission requests. It is steered at the first tick after the request is answered, if its turn is still
  running.

## Consequences

- When a steer reaches a turn that cannot take it, Paseo cancels the turn and starts one with the message
  (`agent-manager.js` `steerOrReplaceActiveTurn`). No healthy turn was seen to take that path, but it is an interrupt.
- A turn can end between listing the running agents and sending; the steer then starts a short turn while the cache is
  still warm.
- The hook payload does not say who started a turn, so a turn another plugin starts during the pause is steered and
  restarted like any other.
- How the pause is kept and lifted: [0008](0008-keep-the-pause-in-agent-metadata.md) and
  [0009](0009-restart-with-a-queued-message.md). The details are in [the design](../design.md#pausing).
