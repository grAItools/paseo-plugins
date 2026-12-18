# 0003. Add the open hook only while the label is on

- Status: Accepted
- Date: 2026-12-02 (0.1.0)

## Context

The label is set in an `agent.open.before` hook. Adding or removing such a hook makes Paseo reopen every open session
before its next prompt, which ends the crons, wake-ups and background work of that session. The same happens on a plugin
start, stop or reload while the hook is registered. Running turns are not interrupted.

## Decision

The hook is registered only while the switch is on. It is added 2 s after the plugin starts, because the daemon can miss
a hook added while the plugin is loading.

## Consequences

- Turning the switch on or off reopens every open session, and so does a plugin start, stop or reload while the label is
  on.
- If `label on` is missing from the log after a start, toggling the switch adds the hook again.
- The usage guard uses only turn hooks, which reopen nothing, so it can be switched and reloaded freely.
