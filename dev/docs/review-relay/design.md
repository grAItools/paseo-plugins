# Review Relay: design

How the plugin works as of 0.6.0. The reasons for each choice are in the [decision records](README.md#decision-records),
and the facts about Paseo and Review Relay it rests on, cited as F1 to F9, are in [facts.md](facts.md).

## Goal

You write review threads in the middle of the code, in VS Code (paseo-vscode) or in the Review Relay web viewer. A Paseo
agent you chose is told about new threads, answers them in the same review, and you see the answers in place. There's no
copying or pasting of instructions, and the agent doesn't poll.

## Terms

- **Root:** the review's workspace root (F1).
- **Connected agent:** the one agent that gets the messages for a root ([ADR 0008](adr/0008-one-agent-per-root.md)).
- **Thread:** the comments sharing `parentId ?? id`.
- **Waiting thread:** an unresolved thread whose last comment in list order (F3) has `source:"human"`. Its **key** is
  `<id of that comment>:<hash of its body>`, so an edited or new human comment makes the thread waiting again.
- **Unsent:** a waiting thread that no message has listed yet (`decide().fresh`). The overall comment is unsent when it
  changed since the last message and is not blank (`decide().overallChanged`).

## Stored state

Every connected agent has `metadata.reviewRelay` set to ([ADR 0003](adr/0003-state-in-agent-metadata.md)):

```
{ connected: true, root, workspaceId, connectedAt, notified: { [key]: sentAt }, overallHash, mode?,
  pending?: { messageId, keys: string[], overall: boolean, sentAt, supersedes?, unconfirmed?: { mode? } } }
```

- `notified` maps each notified key to when the message carrying it was sent. It keeps only keys that are still waiting.
  A key carried over by a merge keeps its first time.
- `pending` describes our last message: the threads it lists and whether it mentions the overall comment. It's cleared
  when that message is no longer in the queue, which means it was delivered or withdrawn.
- `supersedes` names an older message of ours that the new one replaces, and that still has to be withdrawn.
- `unconfirmed` is written before a send and cleared after it succeeds ([ADR
  0024](adr/0024-mark-messages-unconfirmed-until-sent.md)).
- `mode` is `immediate` (or absent) or `review` ([ADR 0021](adr/0021-immediate-and-review-modes.md)). An unknown stored
  mode reads as Immediate.
- The overall hash advances only when a message mentions the overall comment, or when the comment is blank or unchanged
  ([ADR 0022](adr/0022-overall-comment-rides-along.md)).

The types are in `server/types.ts`.

## Start-up and restore

Restore runs lazily as `ensureRestored(paseo)` ([ADR 0004](adr/0004-restore-lazily.md)). The scan:

- reads every page of `agents.list()` (archived agents left out) and keeps agents with `reviewRelay.connected`, filling
  the in-memory maps from agent to root and to workspace;
- when several agents are stored as connected to the same root, keeps the one with the latest `connectedAt` and
  disconnects the others;
- queues the **root work** on each root's chain, without waiting for it.

The root work starts the watcher, finishes any withdrawal recorded in `pending.supersedes`, and runs the decision once.
In Immediate mode that sends what arrived while the daemon was down; in Review mode nothing. A missing binary or a
watcher that won't start marks only that root offline.

Every RPC, hook and agent tool awaits the scan. Hooks are added 2 seconds after the plugin starts.

## The binary

`server/binary.ts` looks, in order ([ADR 0012](adr/0012-look-up-the-binary-on-every-use.md), [ADR
0018](adr/0018-pinned-download-with-consent.md)):

1. the `binaryPath` setting;
2. the newest `statiolake.vscode-review-relay` entry in paseo-vscode's `extensions.json`, then its
   `bin/<os>-<arch>/review-relay` with Go names (F5);
3. the newest download at or above the minimum, in `<PASEO_HOME>/plugin-data/review-relay/bin/<version>/`;
4. `review-relay` on the daemon's `PATH`.

It runs `<bin> version`. A binary older than `MIN_VERSION` (0.11.0) is refused with a message naming it; output without
a version number is accepted. The lookup runs on every connect and send, and before each restart of `attach`.

The settings screen shows the same places, in the same order, and what each holds ([ADR
0026](adr/0026-show-the-binary-lookup-in-the-settings.md)). `inspectBinaryLocations` walks the list of places that
`findBinary` uses, and reports, for each, the first binary there that answers `version`, or why there is none.

**Download** (`server/download.ts`, `server/pin.ts`). Only the settings button and `/review-relay install` start it.

1. Download to `bin/.tmp-<random>/`, with a deadline of 5 minutes overall and 120 s per read; a download that fails or
   times out is aborted.
2. Hash the archive while streaming and compare it with the pin before reading it. A mismatch deletes the temporary
   folder and stops.
3. Extract with `node:zlib` and a small reader for one tar entry. Only an entry named `review-relay[.exe]` is accepted.
   The release archives are GNU tar; the reader accepts GNU and POSIX.
4. Set the mode to 0755, run `review-relay version` (15 s deadline) and require the pinned version.
5. Rename the folder into place. A `bin/<pin>` folder whose binary doesn't work is replaced.

Errors, each a chat row or popover line: no build for this platform; the download failed (with the URL and reason); the
checksum doesn't match ("nothing was installed"); the version check failed. When no binary is found at all, the error
names every place looked at and both ways to download.

Concurrent requests share one install. `REVIEW_RELAY_DOWNLOAD_BASE_URL` replaces the GitHub releases base URL; the
end-to-end test points it at a local server.

## Watchers

`server/watcher.ts` keeps one `review-relay attach` child per root ([ADR
0001](adr/0001-one-attach-watcher-per-root.md)), started with `spawnProcess`.

**Root.** `realpath(cwd)`, then `git -C <it> rev-parse --show-toplevel`, then `realpath`. Folders that aren't git
repositories use the directory itself.

**Requests.** Only `JSON.stringify` output is written, one line per request. Answers are matched by `id`. Each request
times out after 15 seconds, and a late answer for a request that has already timed out is dropped. Only `GET` requests
are retried. stdout and stderr are always read. Error rows show the server's `error` text.

**Events.** On each `state` event the watcher refetches comments, and the plugin acts only when the **comments hash**
has changed. The hash covers each comment's `id`, `parentId`, `source`, `body` and `resolved`, and the overall comment.
It leaves out `path`, `line`, `endLine` and the reviewed marks.

**When the child exits.** A missing root folder is permanent: the watcher is marked offline and the pill shows it. Any
other exit, including a failed reconnect's `{"type":"error"}` line and a missing binary, restarts it after 1, 2, 5, 10
and then 30 seconds. After 10 failures in a row the watcher is marked offline and keeps trying every 5 minutes.

**Stopping.** Close stdin, then `terminateProcess` after 3 seconds. The plugin's cleanup stops every watcher. The plugin
stops a root's `attach` when no agent of the root is connected.

**Concurrency.** Each root has a promise chain ([ADR 0005](adr/0005-one-chain-per-root.md)).

## Sending

**Immediate** (the default): a `state` event that changes the comments hash, or any event while `needsResend` is set,
runs the decision at once, on the root's chain. It sends when there is at least one unsent thread.

**Review:** `state` events only update the cached document. Nothing is sent. The mode is cached per agent and resynced
from the stored state on every read.

**Submit** (pill, `/review-relay submit`): sends one message with the unsent threads and the overall comment if unsent.
A held message whose threads still wait is replaced by it. The mode becomes Immediate in the same state write as the
send. With nothing unsent and nothing held still waiting, it says "Nothing waiting to send", drops a held message, and
still returns to Immediate. When the watcher is missing, it restores it first.

**Start a review** (pill, `/review-relay review`): writes the mode and a row, "Review started: comments are held until
you submit." (in Review already, a row says so), then withdraws a message held after Stop, whose threads count as
unsent. A queue that can't be read, or a withdrawal that throws, fails the start and leaves Immediate mode.

**The decision.** `decide(comments, overall, stored)` returns `{ fresh, overallChanged, nextNotified, nextOverallHash
}`: `fresh` is the waiting keys minus `stored.notified`, and `nextNotified` keeps the stored entries still waiting plus
`fresh` at the send time.

**`deliver(agent, keys, overall, kind)`**, on the root's chain, for every message ([ADR
0006](adr/0006-replace-a-queued-message.md), [ADR 0015](adr/0015-never-release-a-held-queue.md)):

1. `ref(id).refresh()`. If `archivedAt` is set, forget the agent and stop ([ADR
   0007](adr/0007-forget-archived-agents.md)). A closed agent is sent to as usual; the queued message reopens it. Look
   up the binary.
2. If `pending` is set and its `messageId` is still in `queue.list()`, the new message also lists those of
   `pending.keys` still waiting, ORs in `pending.overall`, and sets `supersedes`.
3. Write `notified`, the overall hash and the new `pending`, marked `unconfirmed`.
4. If the old message is held, withdraw it now.
5. Send with `{ activeTurnBehavior: "queue", messageId }`. If it throws, try once more with the same `messageId`.
6. If the send still fails, write back the earlier state and set `needsResend`.
7. Withdraw a superseded message that was not held. `withdrawn`, `not_found` and `already_dispatching` all end this; if
   the withdrawal throws, `supersedes` stays and the next read finishes it.
8. Write the state once more, without `unconfirmed` and, once withdrawn, without `supersedes`.

**After Stop.** Paseo holds the queue; the plugin never releases it on its own. Submit, or in Immediate mode a new
comment, withdraws the held message and sends one replacement.

**Failures** set `needsResend` ([ADR 0023](adr/0023-no-retry-timer.md)): a failed delivery, decision or restore, a
submit that could not start the watcher, a comment change that could not be read, and a message that may not have
reached the queue (`currentState` finds a lost replacement or an unconfirmed message missing). A withdrawn or lost
message that mentioned the overall comment marks it unsent again. Error rows stay at one per run of failures
(`failing`).

## Connecting and disconnecting

**`connect(agentId)`**, on the root's chain ([ADR 0008](adr/0008-one-agent-per-root.md)):

1. Look up the binary and work out the root.
2. Start the watcher, or reuse it, and wait for `attached` (30 s).
3. Fetch the comments.
4. Keep this agent's current metadata, to put back on failure. Write `connected`, `root`, `workspaceId`, `connectedAt`,
   an empty `notified` and no mode (Immediate). An agent connecting again to the same root keeps its overall hash. An
   agent already connected keeps its `pending`, so the start message replaces its earlier message.
5. If the agent is idle with no background work, reload it so the agent tools attach ([ADR
   0017](adr/0017-agent-tools-for-connected-agents-only.md)).
6. `deliver` the start message, with every waiting key and the overall comment if it isn't blank.
7. On failure, put the previous metadata back, stop the watcher if no agent is left on it, and add an error row.
8. On success, disconnect another agent connected to that root, with no message to it, and report "moved from <title>".
   If that takeover fails after the start message went out, the start message is withdrawn.

**`disconnect(agentId)`**: withdraw `pending.messageId` and `pending.supersedes`, whichever are still queued (a row says
when a withdrawal failed and the last message may still arrive), clear the metadata, stop the watcher if no agent is
left on it, and add a "Disconnected" row.

**Hooks that forget an agent.** `agent.archive.after` forgets that agent, and `workspace.archive.after` the connected
agents whose stored `workspaceId` matches. Both only notify (`waits:false`) and can arrive late; the `archivedAt` check
in `deliver` covers that gap.

## Messages

`server/messages.ts` writes them ([ADR 0002](adr/0002-self-contained-messages.md)). Both quote the binary path and the
root as the core does (`%q`) and name the CLI commands and the `review_relay_*` tools.

- **Start message:** run `comments list --unresolved`, read the overall comment, answer every thread whose last comment
  is from a human (check the code, change it if asked, then reply); `line` is zero-based; a reply moves the whole
  thread; don't reply to resolved threads, and don't resolve or delete threads unless asked. It says how many threads
  are waiting and whether the overall comment is set.
- **Notification:** "Review Relay: new comments", one line per thread (id, path, zero-based line or range, and an
  excerpt of up to 120 characters), "The overall comment changed." when it did, and the commands.

## Agent tools

`server/tools.ts`, attached in `agent.open.before` to interactive sessions that can take tools and have stored Review
Relay state ([ADR 0017](adr/0017-agent-tools-for-connected-agents-only.md)). All act on the review the calling agent is
connected to and go through the watcher.

- `review_relay_list_comments {path?, unresolved = true}`, through `GET /v1/comments`: threads as text (id, path:line,
  author, body) and `structuredContent`.
- `review_relay_reply {commentId, body, path?, line?, endLine?}`, through `POST /v1/comments/{id}/replies`: moves the
  thread, as the CLI does; without a location the thread's own is used. `source:"agent"` and author `Agent` are forced.
- `review_relay_add_comment {path, line, endLine?, body}`, through `POST /v1/comments`: zero-based lines.
- `review_relay_resolve {commentId, resolved = true}`, through `PUT /v1/comments/{id}/resolved`: only when the user
  asks, says the description.
- `review_relay_edit_comment {commentId, body}`, through `PATCH /v1/comments/{id}`: only the agent's own comments.

Every call first awaits the restore. A caller that isn't the root's connected agent, or a subagent, gets `isError` and
"Not connected to Review Relay; ask the user to run /review-relay". A call's requests all go to the root the agent was
connected to when the call began. `commentId` must be a UUID. Writes are not retried.

## Client

- **`/review-relay`** (context `agent`, [ADR 0011](adr/0011-one-slash-command-answered-with-rows.md)): no argument
  connects; `off` disconnects; `review` starts a review; `submit` submits; `install` downloads the pinned binary; `view
  [files]` opens the viewer. Parsing is in `client/command.ts`. Every command answers with a chat row, drawn by the
  `review-relay-event` timeline renderer.
- **Composer pill**, only for connected agents, polling `review.status` every 5 seconds with TanStack Query. Labels
  (`client/pill-labels.ts`): `Review · offline`, `Review · on hold`, `Review · failed`, `Review · N pending` (Review
  mode, threads not yet sent), `Review · N waiting` (Immediate). Every label fits the pill's 18 characters for counts
  below 10.
- **Popover:** the root, the binary path and version, and the daemon's `TMPDIR`; an Immediate | Review switch; in Review
  mode "Submit review (N)"; in Immediate mode "Send" when something is unsent or held, "Retry" when the last send failed
  or the review is offline; "Disconnect". It stays open on a failed Disconnect, shows the error, and disables its
  buttons while one runs.
- **Viewer pane:** `/review-relay view [files]`, "+" and Ctrl+T open the `review` workspace panel. Params default to
  `branch`, so parameterless launchers accept it; `files` shows every file. `server/pane.ts` resolves the workspace's
  review root, starts or reuses one `review-relay --no-window` process per root and kind, fetches `/` and the four known
  assets, and inlines them with a shim before `app.js`. An unknown or missing asset fails the whole page: no partial
  render. The page runs in `HtmlFrame`, with `/v1` methods, paths and query keys allowlisted (Review Relay's `args` key
  would pass options to `git diff`) and comment writes forced to `source:"human"`. Large responses are sharded below the
  frame's 4 MB message limit; SSE `state` and `navigate` events cross the subscription.
- **Viewer lifetime and recovery** ([ADR 0027](adr/0027-lease-pane-viewers-and-recover-the-frame.md)): each panel has a
  lease renewed every 30 seconds, released on unmount and expired after 90 seconds without renewal. Requests and
  events never start a replacement. A request or renewal that finds the viewer gone reloads the page once per failure
  burst; a successful request rearms recovery. The process stops when no pane lease or browser hold remains. `page`
  therefore acquires the lease even on an HTML cache hit.
- **Viewer chrome:** the page response and `agent` events carry the root's connected agent id and current title. The
  chip opens that tab with `navigation.openAgent` when the host offers it, or asks the user to run `/review-relay` in
  an agent. Paseo's colours are sent with the hello handshake and theme changes. Because `PluginTheme` has no mode
  field, light/dark is inferred from `surface0`; the shim sets `Hello.theme`, `color-scheme`, `data-paseo-theme`, seven
  `--paseo-*` variables and base body colours. It does not replace all of the viewer's CSS.
- **Comparison line** ([ADR 0028](adr/0028-comparison-rides-on-the-file-list.md)): above the chip, `target ← source` and
  the commits and uncommitted changes since their merge base. The answer to the page's own `GET /v1/files` carries it:
  the target and merge base come from that file list, the source from `git status` and `git rev-list` in the root
  (`server/comparison.ts`). The files view compares nothing and shows no line; nor does the pane when git fails, which
  is logged once. The list waits at most 300 ms for git. The text is in `client/comparison-label.ts`.
- **Commit picker** ([ADR 0029](adr/0029-review-a-part-of-the-branch.md)): **Choose commits** shows a part of the
  branch. The panel keeps the range and sends it with each request; `server/pane.ts` turns it into the `args` of
  `/v1/files`, `/v1/view` and `/v1/reviewed`, and refuses any query key from the page but `path` and `full`. Ranges that
  end at an older commit hide comments and answer comment writes with 409. A new range reloads the page. The press logic
  is in `client/commit-range.ts`, the dialog in `client/commit-picker.tsx`.
- **Viewer fallback:** `review.viewer` accepts `{agentId, kind}` or `{workspaceId, kind}` and returns a browser-held
  URL. Apps without `HtmlFrame` still get the guard and desktop browser button, as do explicit Retry actions on errors.
  Browser tabs cannot renew, so their viewers stay until plugin shutdown. Phones have no browser fallback and are
  untested.
- **Settings screen:** `binaryPath`; "Binary lookup", which answers with the binary the plugin uses and whether a
  download is needed, and lists behind "Show" the places the lookup tries and what each holds (text in
  `client/lookup-labels.ts`); and the download button.

## RPCs

In `shared/contracts.ts`:

- `review.hello` starts the restore. The client calls it on load.
- `review.connect({ agentId })` returns `{ ok, root?, movedFrom?, error? }`.
- `review.disconnect`, `review.submit` (returns `sent`), `review.start-review`, all with `{ agentId }`.
- `review.usage({ agentId, arg })` answers an unknown argument.
- `review.pinned-release` and `review.install({ agentId? })`.
- `review.binary.locations` returns `{ locations, used, error? }`: each place the lookup tries, with its `state`,
  `where`, and the `path` and `version` of what is there.
- `review.viewer({ agentId | workspaceId, kind })` returns a browser-held viewer URL.
- `review.viewer.page({ workspaceId, kind, leaseId })` returns `{ok, html?, agent?, error?}` and acquires the lease.
- `review.viewer.lease({ workspaceId, kind, leaseId, action: "renew" | "release" })` returns `running:false` when a
  renewal finds no live process.
- `review.viewer.request({ workspaceId, kind, method, path, body?, range? })` forwards one allowlisted request without
  starting a viewer, and adds `comparison` to a file list; `range: { base, head }` shows a part of the branch.
  `review.viewer.events` relays viewer events and connected-agent changes.
- `review.viewer.commits({ workspaceId })` returns `{ ok, commits?, more?, error? }`, the branch's commits newest first.
- `review.status({ agentId })` returns `{ connected, root?, waiting, unsent, overallUnsent, online, binary?, version?,
  tmpdir, mode, held?, failed?, error? }`.

The settings document (version 1) holds only `binaryPath`.

## Files

```
plugins/review-relay/
  paseo-plugin.json, package.json, tsconfig.json, README.md, OVERVIEW.md, CHANGELOG.md, NOTICE
  index.server.ts        wiring: settings, RPCs, delayed hooks, tools
  index.client.tsx       slash command, pill, timeline renderer, viewer pane and fallback screens
  server/binary.ts       lookup and version
  server/download.ts     the pinned download and install
  server/pin.ts          the pinned version and hashes
  server/root.ts         core-compatible root resolution
  server/watcher.ts      attach child, requests, events, restarts
  server/decide.ts       pure notification decision
  server/connections.ts  per-root chains, connect, disconnect, restore, sending, metadata
  server/messages.ts     message texts
  server/tools.ts        the agent tools
  server/viewer.ts       the --no-window viewer processes and their leases
  server/pane.ts         viewer page inlining, request allowlist, SSE and agent events
  server/comparison.ts   what the branch view compares: target, source and commit count; the branch's commits
  server/paseo-ports.ts  the plugin's access to Paseo
  server/types.ts        shared server types
  shared/contracts.ts    RPCs, settings schema, timeline row schema
  client/                command parsing, pill and labels, timeline row, viewer and settings screens, web helpers
  scripts/pin-review-relay.mjs
  e2e/                   end-to-end and UI smoke tests (e2e.md)
```

## Known limits

- **No comments on older commits.** Review Relay's comments hold no commit, so the pane hides and refuses them there.
- **Phone pane untested.** Its WebView rendering, focus, keyboard, scrolling and recovery need the post-release device
  check. Phones also lack the desktop browser-tab fallback.
- **Review mode holds only the message.** Review Relay has no drafts, so an agent that lists comments sees them before
  the submit. A smaller fix, not built: in Review mode, `review_relay_list_comments` could leave out the threads not yet
  submitted.
- **A held message's replacement can repeat threads** if the user messages the agent between the plugin's queue read and
  its withdrawal.
- **`already_dispatching`:** a merge whose withdrawal comes too late delivers both messages, so the first one's threads
  are listed twice.
- **Reload on connect:** the idle check and the reload are two calls, so a turn the user starts between them is
  interrupted.
- **A held message after the user's next turn** lists what was waiting at the time of the Stop, including threads
  answered during that turn ([facts.md](facts.md#held-after-stop)).
- **`TMPDIR`:** if the daemon's `TMPDIR` differs from code-server's or an agent's shell's, they find different
  descriptors: two servers, or "no review is running" in the CLI. The popover shows the daemon's `TMPDIR`.
- **Permission prompts:** an agent that isn't allowed to run the binary without asking stops on a permission prompt, and
  the queued turn waits behind it. The agent tools avoid this where the provider gets them.
- **No app and no turn after a daemon restart:** nothing runs until one of them comes.
- From the second review of the 0.1.0 connection manager, each needing a failed write or a shutdown at an exact moment:
  a connect that moves an agent to a different root first disconnects it from the old one, so if the new connect fails
  the agent is connected nowhere; and `stop()` does not cancel a `ready()` wait in progress, so a connect running during
  plugin shutdown can wait up to 30 seconds.
