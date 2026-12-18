# 0008. Keep the pause in agent metadata

- Status: Accepted
- Date: 2026-12-09 (0.3.0)

## Context

A pause lasts until the reset, often hours. The plugin can be reloaded or restarted in that time, and the daemon too,
and the guard must still know which agents it paused and restart them.

## Decision

Each paused agent gets the marker `claudeEnhancements.pause` in its metadata, with the window, the reset and the phase
(`stopping`, `compacting`, `paused`, and `held` when its restart was skipped or failed). At start the guard rebuilds the
pause from the markers, also when the reset passed while the plugin was down; the next tick then lifts it.

## Consequences

- A plugin stop during the restart leaves markers, and the next start finishes the restart.
- Switching the guard off clears the markers.
- What is kept only in memory is lost on a plugin restart: the "Resume now" exemption until the reset, and which agents
  wait for a permission before their wrap-up message. Those agents are paused when their turn ends, unsteered.
