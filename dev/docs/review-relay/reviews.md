# Review Relay: review logs

The findings of each review of the plans and the code, and what was done with each. The decisions that came out of them
are in the [decision records](README.md#decision-records); the earliest versions of the 0.1 plan are in git history, at
`docs/plans/review-relay.md` before 2026-12-18.

## 0.1.0

The adversarial review is from 2026-12-16. Every finding marked VERIFIED was checked again against the source before
this revision.

| # | Finding | Decision |
|---|---|---|
| R1 | The server context has no `paseo`, so restore at start-up can't run | Accepted: `ensureRestored` runs lazily from the first RPC, subscription or hook, hooks are added after a delay, and the pill's polling triggers restore |
| R2 | An always-on `agent.open.before` hook reopens every agent on each reload | Accepted: the hook is out of v1, since the messages stand on their own |
| R3 | `notified` was only in memory and counted as sent before the agent answered, so threads could be lost | Accepted: the state is stored in agent metadata. The resend after a turn was later removed, after the advisor's pass (below) |
| R4 | Checks and sends could run at once, and messages waiting in the queue could race | Accepted: one promise chain per root, merging by withdrawing the queued message, and rollback when a send fails. The item `id` question was later settled in F6 |
| R5 | A 5-second debounce starts turns while you're still reviewing, and other events could hold it off | Accepted: 30 seconds of quiet with a 120-second cap, only comment changes count, plus "Send now" and a manual mode |
| R6 | One-based lines in messages would move threads | Accepted: messages use ids and zero-based lines |
| R7 | Replies are appended at the end of the list | Accepted: comments are grouped by `parentId ?? id`, and edits and deletions are covered |
| R8 | `attach` doesn't answer 503 during a reconnect, it just doesn't read stdin | Accepted: own timeouts, only `GET` retried, both pipes always read, permanent errors told apart |
| R9 | Slash commands have no result, and `/review` collides | Accepted: answers appear as plugin rows in the chat, and the command is `/review-relay` |
| R10 | The pill was shown only when connected but had a Connect button | Accepted: the Connect button is removed and connecting is done with the slash command |
| R11 | The binary path is brittle | Accepted: read from `extensions.json`, looked up again on each send, and quoted |
| R12 | `TMPDIR` and permission-prompt failures | Accepted as open questions 4 and 5, with the `TMPDIR` and "no answer" state visible in the pill |
| R13 | Paging, archived workspaces and closed agents | Accepted |
| R14 | Throwaway processes to find the root, concurrent connects, the subscription, settings | Accepted: root worked out as the core does, the per-root chain, a polled RPC instead of a subscription, `settings.subscribe` |
| R15 | The start message left out the overall comment and resolved threads | Accepted |
| R16 | Repo conventions | Accepted: `package.json` shape, release tag, NOTICE, typecheck with two SDK versions |
| Scope | Remove the Command Center item, the subscription and the handover test | Accepted. The three-step binary lookup is kept, because the `extensions.json` step is what this setup uses |

### 0.1.0: advisor pass on revision 2

- **The resend in `agent.turn.after` would fire on the wrong turn.** With a busy agent, the turn that ends as our
  message leaves the queue isn't the one that reads it. The automatic resend was removed instead of tied to `turnId`:
  the queue survives restarts (F6), so the cases left are a withdrawal by the user or a failed turn, and those are
  covered by the pill's "no answer" state and "Send now".
- **The stored state couldn't support merging.** `pending.keys` was added.
- **The queue item `id` and whether the queue survives restarts** were settled from the daemon's source (F6).
- **Claims only the reviewer had checked** were checked again: root resolution, the 503 path in `attach`, the
  `workspace.archive.after` payload (corrected), `settings.subscribe`, `location` in `extensions.json`, and the `closed`
  status.
- **Restore no longer depends on a pill being shown.** It now starts from `review.hello` on app load and from the turn
  hooks.

### 0.1.0: second adversarial review, of revision 2

From 2026-12-16, by a new reviewer. The plan's author checked each finding against the sources (`delivery.ts`,
`attach.go:131-138`, the SDK's `pluginHookRegistry`, the VSIX folders, claude-enhancements) before revision 3.

| # | Finding | Decision |
|---|---|---|
| S1 | A send that failed after a successful withdrawal lost the withdrawn threads, because rollback put back keys that no message carried any more | Accepted: `deliver` sends the new message first, then withdraws the old one through `pending.supersedes`, retries a failed send once with the same `messageId` (`delivery.ts:1331-1336`), and restore finishes an unfinished withdrawal |
| S2 | The closed-agent rule could hold notifications back indefinitely, and it rested on a misread `delivery.ts:179` | Accepted: the rule and the `agent.close.after` hook are removed, since claude-enhancements restarts closed agents with a queued send. A retry tick handles threads that are waiting but never notified |
| S3 | Restore could fail once and never run again, and a connect or hook could run before it | Accepted: one shared promise, cleared on failure, awaited by every RPC and hook. Restore runs on the chains and keeps only the latest-connected agent per root (`connectedAt`) |
| S4 | The start message wasn't tracked as `pending` and had no rollback | Accepted: connect uses `deliver`, and a failed start message undoes the connection. Connecting the same agent again replaces its earlier message |
| S5 | A send to an agent that was just archived unarchives it (`delivery.ts:1353`), and a late timer could write `reviewRelay` back after a disconnect | Accepted: `deliver` checks `archivedAt` after `refresh()`, disconnect cancels timers, and every step re-checks that the agent is still connected when it enters the chain |
| S6 | A merge dropped the "overall comment changed" sentence | Accepted: `pending.overall` |
| S7 | A failed reconnect was treated as permanent | Accepted: only a missing root or binary is permanent; after 10 failures it keeps trying every 5 minutes |
| S8 | `process.arch` is `x64`, the VSIX folders are `linux-amd64` | Accepted (F5) |
| S9 | "No answer" could show for a thread seconds old, and in manual mode | Accepted: based on the last human comment's age, auto mode only |
| S10 | The comments hash and manual mode's effect on `notified` weren't defined | Accepted: the hash leaves out locations and marks; manual mode changes `notified` only by sending |
| S11 | Held and dispatching queue items | Accepted as stated in F6 |
| S12 | The kept client's lifetime is unverified on 0.21.3, and the archive hooks also need the delay | Accepted: open question 1, and all hooks are added after 2 seconds |

### 0.1.0: advisor pass on revision 3

- **The retry tick undid the quiet timer,** since every comment inside its quiet window is "waiting and not notified".
  It now runs only for agents due after a failed send or a switch to auto mode, and never while a quiet timer is armed.
- **`ensureRestored` held up every RPC behind watcher starts.** Its promise now covers only the scan, and the root work
  is queued on the chains without waiting.
- **A failed connect left no agent connected,** or orphaned the earlier message of an agent connecting again. The
  takeover now happens after the start message is sent, and a failure puts the previous metadata back.
- **"No answer" showed right after a start message carrying old threads.** `notified` now records when each key was
  sent, and the age counts from the later of that and the comment.
- **The same-`messageId` retry only deduplicates while the first is queued** (F6, corrected).
- **Writing to an archived agent may unarchive it.** Archived agents are now only forgotten, and this is open question
  2.
- **Closed agents reopening** is labelled as relying on claude-enhancements, and is checked by manual step 6.
- **Revision 3's send path hasn't had an independent review.**

## End-to-end test

Round 1, In-house Senior Engineer (Kimi K3.1 Pro), 2026-12-17: changes requested. Each finding was checked against the
source and accepted.

| # | Finding | Change |
|---|---|---|
| 1 | Plugin messages tell agents to run the CLI; agents' shells may not get the test `TMPDIR`/`XDG_CONFIG_HOME`; the lookup reads `PASEO_HOME` | `PASEO_HOME`, `TMPDIR`, `XDG_CONFIG_HOME` go to the daemon and to each agent's `env`; step 0 asserts them from the agent's shell |
| 2 | After a restart the plugin restores only on an RPC or hook | Step 4 calls `review.hello` and waits for `review.status`; `agents.resumeOnStartup` false |
| 3 | A resume after any plugin call doesn't prove the message reopened B | Read B from disk, no per-agent calls; correlate resume, `pending.messageId` and a unique body; otherwise "inconclusive" |
| 4 | Cleanup deleted `T` before checking, and viewers don't have `T` in their command line | Close clients, stop by home, find descendants through `/proc`, delete only when nothing is left |
| 5 | Merge and timing assertions were racy | A busy turn holds the first message; polling with deadlines |
| 6 | Step 0 didn't test the install, the settings writes or finding the review server | Step 0 now does all three, and checks the agent's turn succeeded |

Round 2, same reviewer: findings 1, 2, 5 and 6 resolved; changes requested. Each new finding was checked and accepted.

| # | Finding | Change |
|---|---|---|
| 1 | The plugin writes `pending` before it sends (`connections.ts:774-779`), so the required order was backwards, and the queue item can be dispatched before it's seen | Order is metadata write, send request, resume, turn with the unique body; the queue item isn't required |
| 2 | Earlier steps leave threads waiting, so "nothing waiting" could never hold; the agent record has `lastStatus`, and the queue is in SQLite | Step 4 uses its own repository and agent C with a clean baseline; status from `lastStatus`, queue from `paseo.db` read-only |
| 3 | Parent chains break once the daemon exits, and cleanup could wait forever or leave processes | Snapshot descendants (pid and start time) before the stop and after each step; bounded waits; SIGTERM then SIGKILL per validated pid |

Round 3, same reviewer: approved, no blocking findings. Applied: step 0 finds how the log shows the plugin's send
request, or step 4 reports "inconclusive"; the cleanup snapshot comes before the stop and includes the daemon's own pid;
the cost counts three agents.

### End-to-end test: implementation review

Round 1, In-house Senior Engineer (Kimi K3.1 Pro), on `e2e/lib.mjs` and `e2e/run.mjs`: nine findings, changes requested.
All applied but one: a strict "queued before resumed" order, which the measurements rule out (the two are logged within
a millisecond of each other, in either order). The control agent D answers the same question instead.

Round 2, In-house Engineer (GLM-5.3, high effort; the first reviewer's server was down): approved. It judged the relaxed
step 4 criteria the stronger test, and found the safety rules held. Applied:

| # | Finding | Change |
|---|---|---|
| 1 | A log that vanished while being copied skipped cleanup | Each file copied on its own; cleanup always runs |
| 2 | One control sample could miss a resume that only sometimes follows a write | D gets the reads and a write four times, checked after each |
| 3 | A delivered message without a `messageId` passed | Inconclusive |
| 4 | Log parsing read only `daemon.log` | Every `daemon*.log` in the test home |
| 5 | A busy `paseo.db` failed the run | Inconclusive |
| 6 | An agent error after the delivery failed step 4 | Inconclusive |
| 7 | The plan described the earlier cleanup order, batching gap and step 4 rule | Updated here |
| 8 | Dead `daemonLog()` | Replaced by `daemonLogFiles()` |

## 0.2.0

In-house Engineer (GLM-5.3, high effort), 2026-12-17.

**Round 1: changes requested.** Every finding was checked against the sources and accepted:
- the viewer lease would have stopped a viewer still used by a browser tab;
- tools could be refused right after a daemon restart;
- a plain `HtmlFrame` import could break the whole client entry on an older app;
- the page's icon was missing;
- the end-to-end config needs tools on;
- events were not tied to a pane's kind;
- a pane had no recovery after its viewer stopped;
- `reply` couldn't move a thread.

**Round 2: approved.** Two nits were applied: a stale note in the spike section, and the event subscription following a
restarted viewer.

## 0.3.0

- Advisor, before the build: the nothing-to-send branch advanced the overall hash, which would mark an overall-only
  change as sent; the pill had no recovery when the watcher was missing; the settings upgrade was unverified. All three
  are in the 0.3 plan ([history.md](history.md#the-03-plan)) (the e2e seeds a 0.2 settings document).
- Reviewer (Sonnet), on the plan:
  - Submit re-listed threads already sent, and sending only fresh threads would have dropped a held message: Submit now
    sends the unsent threads and replaces a held message whose threads still wait.
  - The mode written after the send could be lost or reverted: it is now written with the send.
  - A failed restore left no hash, so the next comment was swallowed: an event while `needsResend` runs the decision.
  - A held message could be released during a review by the user's next prompt: starting a review withdraws it.
  - An event in Review mode read the agent: the mode is cached.
  - The `dueForRetry` set on a failed connect's incumbent: replaced by an immediate decision.
  - An unknown stored `mode` now reads as Immediate instead of disconnecting the agent.
  - Not changed: a merge whose withdrawal comes too late (`already_dispatching`) still delivers both messages, so
    threads of the first are listed twice. The window is the time between reading the queue and the withdrawal, as in
    0.2; sending per comment makes it more frequent but not wider.
- Reviewer (Sonnet), on the code:
  - A withdrawn message that mentioned the overall comment left its hash advanced, so the next message omitted it:
    withdrawing now marks the overall comment unsent.
  - Starting a review withdrew the held message before writing the state, so a failed write lost its threads: state
    first, and a failed withdrawal restores the tracked message.
  - In Review mode the pill offered "Retry", which submits: it now always says "Submit review".
  - `submit` used the agent entry read before the chain; the cached mode is now resynced from the stored state on every
    read; `startReview` writes its row only to a live agent.
  - e2e: the seeded settings use a distinctive binary path, so the check shows the seeded file was read; step 3 submits
    for the archived agent, so "no message" and "no row" test the archive handling.
- In-house reviewers (Kimi on the send logic, GLM on the client and e2e), on the code:
  - A send that failed twice, and whose rollback write failed too, left the state claiming a message that never went; so
    did a crash between the state write and the send. A first fix kept a marker in memory, which a restart lost (Kimi,
    second pass): the mark is now stored with the message (`pending.unconfirmed`), so the next read, after a restart
    too, finds it missing from the queue, restores the old mode and marks its threads and overall comment unsent. A send
    that succeeded costs one more state write.
  - A lost replacement (`supersedes`) that mentioned the overall comment left its hash advanced, so the overall change
    was never offered again: it now counts as unsent.
  - A takeover that failed after the new agent's start message went out left that message queued: it is withdrawn.
  - Disconnect swallowed a failed withdrawal: a row now says the last message may still arrive.
  - Starting a review treated a queue that couldn't be read as "nothing held", and a withdrawal that threw still
    reported "Review started": both now fail the start and leave Immediate mode.
  - A comment change that couldn't be read was only logged: in Immediate mode the pill now offers Retry.
  - The popover closed on a failed Disconnect and allowed Disconnect during a send; it now stays open, shows the error,
    and disables its buttons while one runs.
  - e2e: Ctrl+C or a kill now runs the cleanup; the UI test checks its settings write and the Immediate press, and
    retries a pill click that a re-render swallowed.
