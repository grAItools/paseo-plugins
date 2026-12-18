# 0007. Only forget archived agents, never write to them

- Status: Accepted
- Date: 2026-12-16 (0.1.0)

## Context

A send unarchives the agent: the daemon defaults `unarchive` to true, and the SDK's send options cannot change it (F6).
Whether `setMetadata` or a timeline row unarchives an agent too was not known (open question 2). The archive hooks only
notify and can arrive late (review finding S5).

## Decision

Archived agents are only forgotten: their timer is cancelled, their queued messages withdrawn, and they leave the
in-memory maps; the watcher stops if no agent is left on it. Their stored metadata stays, and nothing is written to
them. `deliver` refreshes the agent and checks `archivedAt` before each send. `agent.archive.after` and
`workspace.archive.after` forget the agents concerned.

## Consequences

- An unarchived agent is connected again by the next restore scan.
- A closed agent gets no special rule: a queued send reopens it. The end-to-end test showed that a message from the
  plugin reopens a closed agent, and its reads and metadata writes do not ([e2e.md](../e2e.md#what-the-runs-measured)).
- Checked live on 2026-12-17: an archived agent gets nothing and no row; the comment waits for the next agent connected.
