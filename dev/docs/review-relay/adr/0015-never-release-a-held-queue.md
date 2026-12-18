# 0015. Never release a held queue, and withdraw a held message before replacing it

- Status: Accepted. Amends [0006](0006-replace-a-queued-message.md).
- Date: 2026-12-17 (0.1.2)

## Context

The end-to-end test found that stopping a turn makes Paseo hold the agent's queue: queued items stay, with `held: true`,
while the agent is idle, and the next queued send releases the hold and dispatches the held items first. 0.1.1 merged by
sending the replacement and then withdrawing the old message, so with a held queue the old message went out first and
the agent got the same threads twice.

## Decision

- When the queued message is held, the plugin withdraws it before sending the replacement. The stored state still names
  it as superseded while the send runs, so a stop in between sends its threads again on restore, and a failed send marks
  them as not sent.
- The plugin's timers never release a hold: the user stopped the agent on purpose. The status reports `held`, and the
  pill says so.
- A new comment or the pill's send action sends one message. With nothing waiting, it withdraws the held message, which
  is out of date.

## Consequences

- In 0.1.2 and 0.2 the one way a timer could release a hold was the retry after a failed send that a new comment or Send
  now started. 0.3.0 has no timers ([0023](0023-no-retry-timer.md)).
- If the user sends a message to the agent in the milliseconds between the plugin's queue read and its withdrawal, the
  held message is already on its way and the replacement repeats its threads once.
- Measured on 2026-12-18: a user message to an idle agent with a held queue runs first, and the held message follows it.
  So the held message never goes ahead of the user's prompt, but it lists what was waiting at the Stop
  ([facts.md](../facts.md#held-after-stop)).
