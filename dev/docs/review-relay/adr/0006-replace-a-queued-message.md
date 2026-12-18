# 0006. Replace a queued message: send the new one, then withdraw the old

- Status: Accepted. Amended by [0015](0015-never-release-a-held-queue.md).
- Date: 2026-12-16 (0.1.0)

## Context

A new thread can arrive while the agent's previous message is still in its queue. One message listing all the threads is
better than two. A first design withdrew the old message first, so a send that then failed lost the withdrawn threads,
because the rollback put back keys that no message carried any more (review finding S1). A send with the same
`messageId` while the first is still queued returns the queued entry (F6).

## Decision

Every message goes through `deliver(agent, keys, overall, kind)`, on the root's chain:

1. Check the agent; an archived one is forgotten ([0007](0007-forget-archived-agents.md)).
2. If our earlier message is still queued, the new one also lists its threads that still wait, and records it as
   `supersedes`.
3. Write the state first.
4. Send. If it throws, try once more with the same `messageId`.
5. If the send still fails, write back the earlier state.
6. Withdraw the superseded message. Any answer ends this: withdrawn, `not_found` (already delivered), or
   `already_dispatching` (the agent gets both, which is harmless since it reads the current list).

If the plugin stops between the send and the withdrawal, restore finishes the withdrawal.

## Consequences

- A send that fails leaves the old message queued and the new threads unsent, so nothing is lost.
- A queue held after a Stop dispatches the old message before the withdrawal; 0.1.2 withdraws a held message first
  ([0015](0015-never-release-a-held-queue.md)).
