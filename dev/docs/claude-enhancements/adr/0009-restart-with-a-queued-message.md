# 0009. Restart paused agents with a queued message after the reset

- Status: Accepted
- Date: 2026-12-09 (0.3.0)

## Context

After the reset the paused agents should carry on by themselves. All of them are idle, so nothing pushes a usage
reading. Another plugin, Usage Auto Resume, also resumes agents that hit a limit, and an agent must not get two prompts.

## Decision

A minute after the reset the guard lifts the pause. With `restartEnabled` (on by default) it first reads Paseo's usage
cache, and with the weekly window below `weeklyRestartBlockPct` (95% by default) it sends `restartMessage`, queued, to
each marked agent that is idle, failed or closed, 30 s apart. The marker goes once the message is sent.

- Without a reading the pause stays and the guard retries each minute.
- A marked agent that is running again, or gone, loses its marker without a message. So does one whose turn starts
  outside the wrap-up window: someone else resumed it.
- When the restart is skipped or its message fails, the marker becomes `held`. A held agent is restarted only by "Resume
  now", which restarts every marked agent at once, whatever the settings say.

## Consequences

- A queued send reopens a closed agent. Review Relay later relies on the same behaviour, and its end-to-end test showed
  it ([Review Relay's e2e](../../review-relay/e2e.md#what-the-runs-measured)).
- The guard and Usage Auto Resume cover different agents: the guard's end their turns cleanly. For one that hit the
  limit anyway, whichever resumes first wins, and the other sees the turn.
- After a "Resume now", the guard does not pause again before the reset for the paused window, nor for any window
  already over its threshold, unless the window is used up (99.5%) or a turn ends with the plan's own limit message.
