# 0010. Do not resend a delivered message automatically

- Status: Accepted
- Date: 2026-12-16 (0.1.0)

## Context

An earlier revision resent from `agent.turn.after`. With a busy agent, the turn that ends as our message leaves the
queue isn't the one that reads it, so the resend would fire on the wrong turn (advisor pass on revision 2). The queue
survives daemon restarts (F6), so a delivered message is lost only when the user withdraws it or the agent's turn fails.

## Decision

No automatic resend of a delivered message. The user sees a stalled review in the pill and sends again by hand.

## Consequences

- No turn hook is needed for notifications; the turn hooks only start the restore.
- In 0.1 and 0.2 the pill's "no answer for N min" and "Send now", which sent every waiting thread, covered these cases.
  0.3.0 removed both, and its Submit lists only threads not yet sent ([0021](0021-immediate-and-review-modes.md));
  `/review-relay` again sends a start message that lists every waiting thread.
- A failed send is a different case, handled by [0023](0023-no-retry-timer.md).
