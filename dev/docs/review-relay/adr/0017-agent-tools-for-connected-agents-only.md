# 0017. Give the agent tools to connected agents only

- Status: Accepted
- Date: 2026-12-17 (0.2.0)

## Context

A connected agent answered threads by running the `review-relay` CLI, which needs shell access and often a permission
rule for the binary. Plugin tools are attached only in an `agent.open.before` hook, per session. The hook reruns for
every open session only when the plugin starts, stops or reloads; a session whose tools differ reopens before its next
idle prompt, and one whose tools are unchanged keeps running. `ref.reload()` applies a change at once but interrupts a
running turn. The tools spike (2026-12-17) found no permission prompt for a tool call, even in `default` mode, and that
a reload of an idle agent keeps its conversation but kills its background shells ([facts.md](../facts.md#tools-spike)).

## Decision

Five `review_relay_*` tools (list, reply, add, resolve, edit the agent's own comment) are attached to interactive
sessions that can take tools and have stored Review Relay state.

- On `/review-relay`, the plugin writes the metadata, then reloads the agent only if it is idle and its background work
  is empty, then sends the start message.
- During a turn, or with background work, there is no reload; the tools come at the next natural reopen.
- After `off`, the tools stay until the session reopens, and calls are refused.
- The messages name both the tools and the command line, since a queued message is written before the session it lands
  in opens, and the plugin forgets which agent has tools when the daemon restarts.
- Every call awaits the restore, acts only on the review the agent is connected to, refuses subagents, checks comment
  ids before they enter a path, never takes `source` as input, and never retries a write. Delete, clear and the overall
  comment are left to the human.

## Alternatives

- Tools on every interactive top-level agent, refused at call time when it isn't connected. It needs no reload on
  connect, but it reopens every agent once whenever the plugin loads or reloads, and adds five tool schemas to every
  agent.

## Consequences

- The idle check and the reload are two calls, so a turn the user starts between them is interrupted; `reload()` in the
  0.21.3 SDK has no only-if-idle option.
- OpenCode is untested; it has no login in the test home.
- The tool table is in [the design](../design.md#agent-tools).
