# 0011. Count background subagents as work, and ask their parents to stop them

- Status: Accepted. Amends [0005](0005-pause-by-asking-agents-to-wrap-up.md).
- Date: 2026-12-11 (0.4.0)

## Context

Claude Code's background subagents (the Agent tool with `run_in_background`) and workflows outlive the turn that started
them. Their agent is `idle` in Paseo while they use the limit, and when one finishes, its notification starts a new
turn. On 2026-12-09, 10 and 11 this overran the limit with the guard on: the parents sat idle between turns, so the
guard saw no running agent and paused late (at 100% and 98%), or it paused on time but the subagents ran on after the
parents' turns ended. On 2026-12-11 an agent even launched a new background subagent 24 s after the wrap-up message.

- Paseo keeps them out of `backgroundWork`, which lists only shells and monitors (0.19.3 and 0.20.3).
- There is no list call for plugins, and Paseo sends a subagent status only when it changes.
- Plugins cannot stop a subagent: Paseo's background-work stop covers shells only.

## Decision

- The guard follows `agent.provider_subagents.update` while it is on, and counts running Claude subagents as work.
- Usage that grew by a percent or more between readings, with nothing visible running, counts as one agent.
- With nothing visible running, the guard keeps reading Paseo's cache for an hour after the last turn or subagent, after
  it is switched on, and after a pause ends.
- The wrap-up message asks the agent to stop its background agents, workflows and monitors and to start none.
- `stopIdleWithSubagents` (on): at the pause, an idle agent with running subagents gets the wrap-up message, queued, and
  again during the pause if they still run.

## Consequences

- The queued wrap-up message starts a turn of an idle agent, the cost that
  [0005](0005-pause-by-asking-agents-to-wrap-up.md) avoids for other idle agents.
- Subagents already running at a plugin start, or when the guard is switched on, stay unknown; only the growth of usage
  shows them.
- A subagent whose end was missed is dropped after six silent hours, or when its parent is closed or gone.
- The details are in [the design](../design.md#background-subagents).
