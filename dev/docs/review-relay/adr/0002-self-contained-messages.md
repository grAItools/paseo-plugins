# 0002. Tell agents through self-contained queued messages, not the system prompt

- Status: Accepted
- Date: 2026-12-16 (0.1.0)

## Context

The connected agent must learn about new threads and how to answer them. An always-on `agent.open.before` hook, which a
system-prompt addition needs, reopens every agent on each plugin reload (F7, review finding R2). Review Relay's own `GET
/v1/instructions` contains the current endpoint, which changes, and the executable path of the process running the
server (F4).

## Decision

- Every message is plain text and stands on its own: the start message and each notification name the binary path, the
  root and the commands, quoted as the core does (`%q`), with zero-based lines and thread ids.
- Messages are sent with `activeTurnBehavior: "queue"` and a `messageId`, so they wait for the agent's turn to end (F6).
- The rules in the messages are the plugin's own short text, adapted from the core's `internal/server/instructions.go`
  (MIT, credited in `NOTICE`).
- No system-prompt hook.

## Consequences

- An agent that loses its context still knows what to do from the next message.
- Since 0.2.0 the messages also name the agent tools ([0017](0017-agent-tools-for-connected-agents-only.md)).
- The full instructions in the system prompt stay a later option, if they turn out to be needed, with the reopen cost
  made clear ([roadmap](../roadmap.md)).
