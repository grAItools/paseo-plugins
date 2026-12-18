# 0021. Send each comment at once, or hold them for a review, per agent

- Status: Accepted. Supersedes [0009](0009-batch-with-a-quiet-timer.md).
- Date: 2026-12-18 (0.3.0)

## Context

0.1 and 0.2 batched comments with a quiet timer, a maximum wait, a manual mode and a retry tick
([0009](0009-batch-with-a-quiet-timer.md)). The goal for 0.3 was two ways of sending comments, as in GitHub pull request
reviews, with no timers.

## Decision

- **Immediate** (the default): each new or changed human comment goes to the agent at once. A message still queued is
  replaced by one that also lists the new threads, as before ([0006](0006-replace-a-queued-message.md)).
- **Review**: comments are held until the user submits the review, which sends all threads not yet sent in one message.
- The mode is per connected agent and kept in its stored state, so a restart keeps it. Every connect starts in
  Immediate.
- Submit sends and returns to Immediate, in the same state write as the send, so a failed send keeps the old mode.
  Switching from Review to Immediate is a submit.
- Starting a review withdraws a message held after Stop, so the user's next prompt cannot release it during the review;
  its threads go with the submit.
- The quiet timer, its maximum wait, manual mode, the retry tick, the "no answer" age and the timing settings go.

These are the recommended options; the user asked to proceed without choosing.

## Consequences

- Review mode holds only the message. Review Relay has no drafts, so the comments are in the review at once, and an
  agent that lists comments sees them before the submit.
- Submit does not list threads already sent, unlike 0.2's "Send now".
- A merge whose withdrawal comes too late (`already_dispatching`) still delivers both messages; sending per comment
  makes it more frequent, but the window is no wider.
