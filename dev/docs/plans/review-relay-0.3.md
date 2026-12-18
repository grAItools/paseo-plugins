# Review Relay 0.3: two send modes, no timers

Status: built 2026-12-18 (0.3.0), released 2026-12-18 as `review-relay-v0.3.0`. The four decisions are the recommended ones; the user asked to proceed without choosing. Sources: the code at f74a802 (0.2.0), and the installed `statiolake.vscode-review-relay-0.12.0` extension (`vscode`).

## Goal

Two ways of sending comments, as in GitHub pull request reviews:

- **Immediate** (the default): each new or changed human comment goes to the agent at once.
- **Review**: comments are held until the user submits the review, which sends them all in one message.

The pill switches modes and sends. The quiet timer, its maximum wait, the 60-second retry tick and the timing settings go.

## Decisions (2026-12-18)

1. The mode is per connected agent and kept in its stored state, so a restart keeps it. Every connect starts in Immediate.
2. Submit sends and returns to Immediate. Switching from Review to Immediate is a submit.
3. A change to the overall comment alone sends nothing. It rides along with the next message, or with Submit. Measured in `vscode`: the overall comment box saves 250 ms after each pause in typing (`input` event, 250 ms debounce, `PUT /v1/overall`), so sending on each save would message the agent mid-sentence.
4. No retry timer. A failed send shows in the pill, whose button resends. In Immediate mode the next comment change also resends, because a failed send leaves its threads unsent.

## Behaviour

- **Unsent** threads are the waiting threads not yet in a message (`decide().fresh`). The overall comment is unsent when it changed since the last message and is not blank (`decide().overallChanged`).
- **The overall hash** advances only when a message mentions the overall comment, or when the comment is blank or unchanged. Today the nothing-to-send branch of `runDecision` always advances it, which would mark an overall-only change as sent.
- **Immediate:** a `state` event that changes the comments hash, or any event while `needsResend` is set, runs the decision at once, on the root's chain. It sends when there is at least one unsent thread. A message still in the queue is replaced by one that also lists the new threads (the 0.1 merge, unchanged).
- **Review:** `state` events only update the cached document. Nothing is sent. The mode is cached per agent, so an event needs no agent read.
- **Submit** (pill, `/review-relay submit`): sends one message with the unsent threads and the overall comment if unsent. A held message whose threads still wait is replaced by it, so those go too (a queued one is replaced as in any merge). Threads already sent are not listed again, unlike 0.2's "Send now". The mode becomes Immediate in the same state write as the send, so a failed send keeps the old mode. With nothing unsent and nothing held still waiting, it says "Nothing waiting to send", drops a held message, and still returns to Immediate.
- **Start a review** (pill, `/review-relay review`): sets the mode to Review and writes a row: "Review started: comments are held until you submit." In Review already: a row says so. A message held after Stop is withdrawn and its threads count as unsent, so the user's next prompt can't release it during the review; they go with the submit.
- **After Stop:** unchanged. Paseo holds the queue; the plugin never releases it on its own. Submit, or in Immediate mode a new comment, withdraws the held message and sends one replacement.
- **Restart:** the restore runs the decision once. In Immediate mode it sends what arrived while the daemon was down; in Review mode nothing.
- **Failures:** one flag, `needsResend`, replaces `dueForRetry` at the places that set it: a failed delivery, a failed decision, a failed restore, a submit that could not start the watcher, a comment change that could not be read, and a message that may not have reached the queue (`currentState` finds a lost replacement or an unconfirmed message missing). A failed connect no longer marks the root's agent due (that covered the cancelled quiet timer): it runs that agent's decision at once, since the connect consumed the comments hash. A successful send or a decision with nothing to send clears it. The status reports it as `failed`; the pill reads `Review · failed` and its popover offers Retry (Submit review in Review mode), also when there is no document to count unsent threads from. Error rows stay at one per run of failures (`failing`). Submit is the retry: when the watcher is missing, it restores it first. In Immediate mode the next comment change also resends, because a failed send leaves its threads unsent.

## Changes

- `server/types.ts`: `StoredState.mode?: "immediate" | "review"` (absent is Immediate); `ConnectionsDeps.settings` and `Clock.setInterval`/`clearInterval` removed.
- `server/types.ts`: `PendingMessage.unconfirmed?: { mode? }`, written with the state before a send and cleared by one more write after it succeeds. A read that finds a marked message missing from the queue treats it as never sent: its threads and overall comment count as unsent again and the mode it replaced comes back. This covers a crash between the write and the send, and a failed send whose rollback write failed too, across restarts.
- `server/paseo-ports.ts`: the schema accepts `mode` and `pending.unconfirmed`.
- `server/decide.ts`: `unansweredMinutes` removed.
- `server/connections.ts`:
  - removed: `QuietTimer`, `armQuiet`, `cancelQuiet`, `retryTick`, `syncRetryInterval`, `RETRY_INTERVAL_MS`, `settingsChanged`, `previousMode`, `dueForRetry`;
  - `onWatcherState` calls `runDecision(agentId, false)` in Immediate mode;
  - `runDecision(agentId, sendAll)` checks the stored mode, not the settings;
  - `sendNow` becomes `submit(agentId)`; new `startReview(agentId)`;
  - `status` returns `mode`, `unsent`, `overallUnsent`, `failed`; `unansweredMinutes` removed. `waiting` stays the count of waiting threads.
- `shared/contracts.ts`: settings keep `binaryPath` only, at version 1. The live daemon stores `{"version":1,"values":{"binaryPath":"","mode":"auto","quietSeconds":0,"maxWaitSeconds":120}}` in `<PASEO_HOME>/plugin-settings/review-relay/review-relay.json`; the schema's Zod object drops unknown keys, but whether the daemon's store accepts that document is not read, so the e2e checks it; `review.send-now` becomes `review.submit`; new `review.start-review`; `ReviewStatus` as above.
- `client/command.ts`, `index.client.tsx`: `review` and `submit` replace `send`.
- `client/pill.tsx`, `client/pill-labels.ts`:
  - the label and button logic moves to `pill-labels.ts`; the pill cuts its label at about 18 characters (measured in the Paseo 0.21.6 web app);
  - labels: `Review · offline`, `Review · on hold`, `Review · failed`, `Review · N pending` (Review mode, N = threads not yet sent), `Review · N waiting` (Immediate);
  - popover: a two-way switch Immediate | Review; in Review mode "Submit review (N)", N as in the label; in Immediate mode "Send" when something is unsent or held, "Retry" when the last send failed or the review is offline; "Disconnect".
- `client/settings-screen.tsx`: the mode and timing fields go.
- `index.server.ts`: the settings subscription keeps only the binary path; the new RPCs.
- Docs: `README.md` (use, the sending and Stop paragraphs), `OVERVIEW.md`, the 0.2 plan's status line and its Rules paragraph (no more batching; the viewer pane moves to 0.4.0), and a 0.3.0 section in `dev/docs/plans/review-relay.md`.
- Version 0.3.0 in `package.json` and `package-lock.json`.

## Tests

- Unit (`connections.test.ts`): replace the timer and mode tests with: Immediate sends on a change with no delay; an overall change alone sends nothing, then a thread's message says the overall comment changed; Review holds; Submit sends the unsent threads, returns to Immediate, and keeps the mode on failure; Submit with nothing waiting drops a held message; Submit restores a missing watcher; the mode survives a restore; connect resets it; a lost replacement sends its threads again; a failed restore reports `failed`, and Submit restores the watcher and sends. `decide.test.ts` loses the `unansweredMinutes` cases. `client/pill-labels.test.ts` has a table test for the labels and checks every label fits 18 characters for counts below 10.
- End-to-end (`e2e/run.mjs`), with the settings no longer setting a mode or times:
  - step 0: before the install, seed the test daemon's settings file with the 0.2 document above; the read must come back `ready` with the binary path;
  - step 1: submit before connecting, submit with nothing waiting;
  - step 2: a comment is sent within a few seconds; Review holds two comments, the status says Review and 2 unsent, Submit sends one message with both and the mode returns to Immediate; the tool checks run in Review mode instead of manual mode; merge and held-after-Stop as today, with Submit in place of Send now;
  - step 3: the comment before the archive is made in Review mode, so it is still waiting when B connects.
- UI smoke test (`e2e/ui.mjs`, about 2 minutes): 13 checks after the review, passed 13/13. Details in [review-relay-e2e.md](review-relay-e2e.md#ui-smoke-test-03). The screenshots showed the pill cutting labels longer than about 18 characters, hence the shorter labels.

## Known limit

Review mode holds only the message. Review Relay has no drafts, so the comments are in the review at once, and an agent that lists comments sees them before the submit.

A smaller fix, not planned: in Review mode, `review_relay_list_comments` could leave out the threads not yet submitted. Offered to the user, not built.

## Review log

- Advisor, before the build: the nothing-to-send branch advanced the overall hash, which would mark an overall-only change as sent; the pill had no recovery when the watcher was missing; the settings upgrade was unverified. All three are in the plan above (the e2e seeds a 0.2 settings document).
- Reviewer (Sonnet), on the plan:
  - Submit re-listed threads already sent, and sending only fresh threads would have dropped a held message: Submit now sends the unsent threads and replaces a held message whose threads still wait.
  - The mode written after the send could be lost or reverted: it is now written with the send.
  - A failed restore left no hash, so the next comment was swallowed: an event while `needsResend` runs the decision.
  - A held message could be released during a review by the user's next prompt: starting a review withdraws it.
  - An event in Review mode read the agent: the mode is cached.
  - The `dueForRetry` set on a failed connect's incumbent: replaced by an immediate decision.
  - An unknown stored `mode` now reads as Immediate instead of disconnecting the agent.
  - Not changed: a merge whose withdrawal comes too late (`already_dispatching`) still delivers both messages, so threads of the first are listed twice. The window is the time between reading the queue and the withdrawal, as in 0.2; sending per comment makes it more frequent but not wider.
- Reviewer (Sonnet), on the code:
  - A withdrawn message that mentioned the overall comment left its hash advanced, so the next message omitted it: withdrawing now marks the overall comment unsent.
  - Starting a review withdrew the held message before writing the state, so a failed write lost its threads: state first, and a failed withdrawal restores the tracked message.
  - In Review mode the pill offered "Retry", which submits: it now always says "Submit review".
  - `submit` used the agent entry read before the chain; the cached mode is now resynced from the stored state on every read; `startReview` writes its row only to a live agent.
  - e2e: the seeded settings use a distinctive binary path, so the check shows the seeded file was read; step 3 submits for the archived agent, so "no message" and "no row" test the archive handling.
- In-house reviewers (Kimi on the send logic, GLM on the client and e2e), on the code:
  - A send that failed twice, and whose rollback write failed too, left the state claiming a message that never went; so did a crash between the state write and the send. A first fix kept a marker in memory, which a restart lost (Kimi, second pass): the mark is now stored with the message (`pending.unconfirmed`), so the next read, after a restart too, finds it missing from the queue, restores the old mode and marks its threads and overall comment unsent. A send that succeeded costs one more state write.
  - A lost replacement (`supersedes`) that mentioned the overall comment left its hash advanced, so the overall change was never offered again: it now counts as unsent.
  - A takeover that failed after the new agent's start message went out left that message queued: it is withdrawn.
  - Disconnect swallowed a failed withdrawal: a row now says the last message may still arrive.
  - Starting a review treated a queue that couldn't be read as "nothing held", and a withdrawal that threw still reported "Review started": both now fail the start and leave Immediate mode.
  - A comment change that couldn't be read was only logged: in Immediate mode the pill now offers Retry.
  - The popover closed on a failed Disconnect and allowed Disconnect during a send; it now stays open, shows the error, and disables its buttons while one runs.
  - e2e: Ctrl+C or a kill now runs the cleanup; the UI test checks its settings write and the Immediate press, and retries a pill click that a re-render swallowed.
