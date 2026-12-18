# 0010. Keep the first Paseo client the plugin is handed

- Status: Accepted
- Date: 2026-12-09 (0.3.0)

## Context

The guard needs a Paseo client for its timer, outside any hook or call. `PluginServerContext` has no Paseo client; hooks
and RPC handlers get one. In Paseo 0.19.3 it is one client per plugin process (`plugin-process.js`).

## Decision

The guard keeps the first client it is handed. Each app calls `guard.connect` as it loads the plugin, and every turn
boundary of any agent hands it over too.

## Consequences

- With no app open after a plugin start, the guard waits for the next turn boundary; a long turn that began before then
  is not seen.
- If the daemon restarts during a pause with no app open, the paused agents are idle and no turn comes, so they wait
  until an app is opened; the restart then follows within a minute.
- Checked live on 2026-12-09: the app's call connected the guard 0.1 s after the plugin was ready, and the first pushed
  Claude reading came 43 s later.
- Review Relay uses the same pattern ([its ADR 0004](../../review-relay/adr/0004-restore-lazily.md)).
