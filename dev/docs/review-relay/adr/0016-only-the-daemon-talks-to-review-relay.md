# 0016. Keep the VS Code workflow, and let only the daemon's machine talk to Review Relay

- Status: Accepted
- Date: 2026-12-17 (rules for 0.2 and later)

## Context

0.2 planned three features: a viewer pane, agent tools and a binary download. The review server and the viewer listen
only on `127.0.0.1`, guarded by `Host == addr` with no `Origin` header, with no token and no flag to bind elsewhere
([facts.md](../facts.md#review-relay-server-and-viewer)). The Paseo app can run on another machine than the daemon (web
app, phone).

## Decision

- The VS Code workflow stays as it is. Comments written in VS Code (paseo-vscode) or the viewer reach the connected
  agent through the watcher, and its replies appear in place, in VS Code too. New features are additions to that path.
- Simple plugin logic comes before features. Ideas from Review Relay's DevHub front end are taken only when they need no
  new state in the plugin.
- Only the daemon's machine talks to Review Relay. The app reaches the review through the plugin's RPCs, which work
  wherever the Paseo connection works.

## Consequences

- Agent tools go through the watcher, and the planned pane goes through the viewer process the plugin already runs.
  Neither opens a port that the app must reach.
- Replies made with tools land in the same review, so VS Code shows them.
