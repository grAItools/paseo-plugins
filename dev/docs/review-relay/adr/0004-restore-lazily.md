# 0004. Restore connections lazily, from the first call or hook

- Status: Accepted
- Date: 2026-12-16 (0.1.0)

## Context

The plugin's server context has no Paseo client; only RPC and subscription handlers and hooks get one (F7). So restore
cannot run at start-up (review finding R1). A restore that failed once must not stay failed, and no connect or hook may
run before it (S3).

## Decision

Restore runs as `ensureRestored(paseo)`, from whichever comes first: a `review.hello` RPC that the client calls as each
app loads, any RPC, or any of the plugin's hooks. It returns one shared promise that covers only the scan of
`agents.list()`; the watchers start on the roots' chains without being waited for. Every RPC, hook and agent tool awaits
it. If the scan fails, the promise is cleared and the next caller tries again. The plugin keeps the most recent `paseo`
it was given, and timers use it. Hooks are added 2 seconds after start, as Claude Enhancements does.

## Consequences

- With no app connected and no agent turn, nothing runs after a daemon restart until one of those happens. This is
  accepted: paseo-vscode is itself opened from the app.
- When several agents are stored as connected to one root, the latest-connected stays and the others are disconnected.
- That the kept client still works for timers was open question 1, settled on Paseo 0.21.5: messages sent by the quiet
  timer, minutes after the last RPC, arrived.
- Claude Enhancements made the same choice ([its ADR
  0010](../../claude-enhancements/adr/0010-keep-the-first-paseo-client.md)).
