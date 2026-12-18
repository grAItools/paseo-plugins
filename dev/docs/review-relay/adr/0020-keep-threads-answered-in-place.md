# 0020. Keep threads answered in place; take only stateless ideas from DevHub

- Status: Accepted
- Date: 2026-12-17

## Context

DevHub, Review Relay's own front end (`devhub/` in the core repository; read: its README, `src/ui/frame.ts`,
`src/ui/review.ts`, `src/machine/protocol.ts`), has a different model: the binary serves only the diff, comments live in
DevHub's storage as pending or sent, and "Send review" sends them as one message to an agent the person picks, which
answers in its chat, never in the review.

## Decision

Keep our model, with threads answered in place, because that is what makes VS Code show the agent's replies. Take from
DevHub only what adds no state to the plugin: the theme handed to the page, and a chip naming the connected agent, both
for the viewer pane ([roadmap](../roadmap.md#040-viewer-pane)).

## Alternatives

Not taken:

- Pending and sent per thread, and a "Send review" step. They need new state, and auto and manual mode covered sending.
  (0.3.0 later added a Review mode that holds only the message, [0021](0021-immediate-and-review-modes.md).)
- Questions that skip the quiet time: VS Code comments carry no question flag, and it would add a path to the sender.
- Picking the agent inside the page: `/review-relay` in the agent stays the one way to connect.
- The narrow layout: that's the page's own work, which we don't fork.
- "Review this file": Paseo gives a plugin no current editor file and cursor.
- Comments on picked browser elements.
