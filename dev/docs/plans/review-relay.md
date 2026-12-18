# Plan: the `review-relay` Paseo plugin

Status: revision 3, released as 0.1.0 and tested live on Paseo 0.21.5 (see "Testing on Paseo 0.21.5"); 0.1.1 fixes what those tests found (see "0.1.1"). It follows two adversarial reviews and two advisor passes, whose findings and how each was handled are at the end.

## Goal

You write review threads in the middle of the code, in VS Code (paseo-vscode) or in the Review Relay web viewer. A Paseo agent you chose is told about new threads, answers them in the same review, and you see the answers in place. There's no copying or pasting of instructions, and the agent doesn't poll.

## Not in version 1

- The viewer in a Paseo pane of its own (see F9). `/review-relay view` opens it in a Paseo browser tab instead.
- Agent tools in place of the CLI, for sandboxed agents.
- Downloading the Review Relay binary. Without one installed, the plugin only reports that it's missing.
- A system-prompt hook (see the review log, R2).
- paseo-vscode's dev-container mode, or a daemon on a different machine from the editor.
- Diffs and the "reviewed" marks, which belong to the viewer.

## Facts this plan relies on

Each was checked against the sources, or by a test, on 2026-12-16, by the plan's author. The adversarial reviewer also checked F1–F9 on its own.
- **core:** statiolake/review-relay at tag v0.11.0, commit 5ba3ee7.
- **SDK:** `@getpaseo/plugin`, `@getpaseo/client` and `@getpaseo/protocol`, all 0.21.3, which matches the installed Paseo.
- **daemon:** getpaseo/paseo at tag v0.21.3.

- **F1. One review per root.** There is one review server per workspace root, the root being `git rev-parse --show-toplevel` after resolving symlinks. Every front-end joins it, and another takes over when the process running it exits.
  - A linked worktree is its own root. paseo-vscode opens the workspace folder, so both sides resolve to the same review.
  - Source: core `docs/architecture.md`, `internal/workspace/workspace.go`. Tested end to end with VS Code, the viewer and the CLI.
- **F1b. Where reviews are stored.** Comments and the overall comment persist in `os.UserConfigDir()/review-relay/workspaces/<first 16 hex chars of sha256(root)>/state.json`, that is `$XDG_CONFIG_HOME` or `~/.config` on Linux (core `internal/host/host.go:28-32`). Only the session descriptors live under `$TMPDIR/review-relay/sessions/`. A test that must not touch real reviews sets both `TMPDIR` and `XDG_CONFIG_HOME` to temporary folders, and runs every CLI command with `--workspace` on its own temporary root.
- **F2. The `attach` protocol.** `review-relay attach [--workspace PATH]` speaks JSON lines.
  - **`attached`:** carries `endpoint`, `root`, `owner` and `session`. After a handover it prints `attached` again, followed by a `state` event.
  - **Events:** `{"type":"event","name":"state","data":{}}` on any change, including reviewed marks and thread moves, not only comments.
  - **Requests:** sent on stdin as `{id, method, path, body?}`. Each answer is `{type:"response", id, status, body}`, in any order.
  - **While reconnecting, it doesn't read stdin**, so requests are answered late, not with 503. Only requests already in flight get 503.
  - **A line that isn't JSON makes it exit.** A failed reconnect prints `{"type":"error"}` and exits.
  - **It exits when stdin closes or on SIGTERM**, and stops the server if it was the one running it. Without `--no-start` it runs the server when none is running.
  - Source: core `internal/attach/attach.go`, lines 118–160 and 215–229.
- **F3. Comments.** `GET /v1/comments` returns `{overall, comments}` as one flat list in the order comments were added.
  - **A reply goes at the end of the list, not after its root.** It also moves and reopens its thread.
  - **Fields:** `id`, `parentId` (replies are never nested), `path`, zero-based inclusive `line` and `endLine`, `body`, `author`, `source` (`"human"` or `"agent"`), `createdAt`, and `resolved` on the root only.
  - **The API accepts `source:"human"`**, while the CLI always writes `"agent"`. VS Code and the viewer write `"human"`.
  - Source: core `internal/review/store.go` (`append` at line 123) and `model.go`.
- **F4. The upstream instructions can't be reused as they are.** `GET /v1/instructions` contains the current endpoint, which changes, and the executable path of the process running the server. The plugin writes its own short rules, adapted from core `internal/server/instructions.go`, which is MIT and is credited in a NOTICE.
- **F5. Where binaries are.** paseo-vscode lists its extensions in `~/.paseo/plugin-data/paseo-vscode/extensions/extensions.json`, with each entry's `location`. The VSIX ships `bin/<os>-<arch>/review-relay` with Go names: `linux-amd64`, `linux-arm64`, `darwin-amd64`, `darwin-arm64`, `windows-amd64`, `windows-arm64`. Node's `x64` and `win32` must be mapped to `amd64` and `windows`.
  - paseo-vscode installs no extensions by default and never uninstalls any.
  - On this machine the VSIX was installed by hand and pinned, and `~/.local/bin/review-relay` is the same 0.11.0 file.
- **F6. Sending to agents.**
  - `paseo.agents.ref(id).send(text, { activeTurnBehavior: "queue", messageId })` waits for the agent's turn to end. Without that option a plugin's send interrupts the turn.
  - `ref(id).queue.list()` returns `{held, items}`. Each item's `id` is the `messageId` given to `send`: daemon `agent-messages/delivery.ts:1330`, `const id = message.messageId ?? randomUUID()`.
  - The queue is kept in SQLite (`sqlite-store.ts`) and restored when the daemon starts, so a queued message survives a restart.
  - A queued message waits while the agent has a permission prompt open (`delivery.ts:731`).
  - `ref(id).queue.withdraw(id)` returns `{withdrawn:true, item}` or `{withdrawn:false, reason:"not_found"|"already_dispatching"}`. A withdrawal is final (`delivery.ts:1505-1517`).
  - **A send repeated with the same `messageId`** while the first is still queued returns the queued entry instead of adding a second one (`delivery.ts:1331-1336`, `1433-1441`). Both checks look only at the inbox, so once the first has been dispatched, a repeat is sent again. A retry is therefore safe from duplicates only while the first is still queued. A duplicate costs the agent one extra turn and is otherwise harmless, since it reads the current list.
  - **A send unarchives the agent.** The daemon defaults `unarchive` to true (`delivery.ts:1192`, `1353`), and the SDK's send options have no `unarchive` field (`daemon-client-core.d.ts:225-241`). The plugin must check `archivedAt` itself before each send.
  - **A queued send to a closed agent reopens it.** This is not tested by this plan's author: claude-enhancements' usage guard relies on it to restart closed agents (`server/guard.ts:691`, `dev/docs/design/claude-enhancements.md:164`). Manual step 6 checks it.
  - After a user Stop, queue items stay listed with `held:true`, and an item can be in state `dispatching`. A message sent to a stopped agent starts a turn at once (`delivery.ts:1071-1077`). This is accepted.
  - `ref(id).setMetadata(patch)` stores plugin data on an agent, and `agents.list()` (paged) returns agents with that metadata and their `status`. It takes an `includeArchived` option (`protocol/dist/messages.d.ts:1563`), so archived agents are presumably left out by default.
  - `ref(id).refresh()` updates the handle's `status` and `archivedAt`, which are null until a snapshot is loaded (`client/dist/index.d.ts:370-403`).
  - `ref(id).timeline.append(item)` adds a plugin row to the chat, drawn by a client `addTimelineRenderer`.
  - Source: SDK `client/dist/index.d.ts`, `daemon-client-core.d.ts`, `protocol/dist/messages.d.ts`.
- **F7. The server context and hooks.**
  - `PluginServerContext` has no Paseo client. Only RPC and subscription handlers, and hooks, receive `paseo`.
  - A hook added while the plugin is still loading can be missed. claude-enhancements adds its hooks after 2 seconds.
  - `agent.turn.before`, `agent.turn.after`, `agent.archive.after` and `agent.close.after` only notify, and give `agent` with `cwd`, `workspaceId` and `metadata`.
  - `workspace.archive.after` gives only `workspace`.
  - Settings registered with `registerSettings` have `read()` and `subscribe(listener)`.
  - claude-enhancements gets its first client from an RPC that its client code calls as each app loads, and from its turn hooks (`index.server.ts:52-75`). It keeps that client for timers, on the assumption that it lives as long as the plugin process, which was checked on Paseo 0.19.3 only (`index.server.ts:60`).
  - Adding or removing an `agent.open.before` hook reopens every open agent, which ends their crons and wake-ups.
  - Source: SDK `server/contracts.d.ts` and `server/lifecycle.d.ts`, and `plugins/claude-enhancements/index.server.ts` lines 15–16 and 48–52.
- **F8. Contexts that know the agent.**
  - `addSlashCommand({context:"agent"})` gives the agent and workspace snapshots. Its `onSubmit` returns nothing, so there's no command result.
  - `addComposerPillItem` and its popover get `workspaceId` and `agentId`.
  - Source: SDK `client/contracts.d.ts`.
- **F9. Opening the built-in browser.** `navigation.openBrowser` exists only on screens and panels, and only in the desktop app. The viewer accepts loopback connections only. Tested: the viewer works in a Paseo tab on this machine.

## Design

### Terms

- **Root:** the review's workspace root (F1).
- **Connected agent:** the one agent that gets the messages for a root.
- **Thread:** the comments sharing `parentId ?? id`.
- **Waiting thread:** an unresolved thread whose last comment in list order (F3) has `source:"human"`. Its **key** is `<id of that comment>:<hash of its body>`, so an edited or new human comment makes the thread waiting again.

### State kept on the agent

Every connected agent has `metadata.reviewRelay` set to:

```
{ connected: true, root, workspaceId, connectedAt, notified: { [key]: sentAt }, overallHash,
  pending?: { messageId, keys: string[], overall: boolean, sentAt, supersedes?: string } }
```

- `notified` maps each notified key to when the message carrying it was sent. It only keeps keys that are still waiting, so it stays small. A key carried over by a merge keeps its first time.
- `pending` describes our last message: the threads it lists and whether it mentions the overall comment. It's cleared when that message is no longer in the queue, which means it was delivered or withdrawn. That's checked at each decision and each status poll.
- `supersedes` names an older message of ours that the new one replaces, and that still has to be withdrawn (see Notifications).
- The state is written before each send, and restarts begin from it. Together with the SQLite queue (F6), a daemon restart loses no thread. A crash in the middle of a merge can deliver one thread twice, which is harmless: the agent reads the current list.

### Starting up lazily

The server context has no Paseo client (F7), so restore runs as `ensureRestored(paseo)`, from whichever of these comes first:
- a `review.hello` RPC that `index.client.tsx` calls as each app loads, as claude-enhancements does;
- any RPC;
- any of the plugin's hooks. All of them, the turn hooks and the archive hooks alike, are added after 2 seconds.

`ensureRestored` returns one shared promise, which covers only the **scan**: no watcher, no binary, nothing slow. Every RPC and every hook awaits it before doing anything else, so a connect can't run before the scan has seen the stored state. If the scan fails, for example because `agents.list()` throws while the daemon is busy, the promise is cleared and the next caller tries again. The plugin keeps the most recent `paseo` it was given, and timers use it.

The scan does this:
- It reads every page of `agents.list()` (archived agents left out, F6) and keeps agents with `reviewRelay.connected`, filling the in-memory maps from agent to root and to workspace.
- When several agents are stored as connected to the same root, the one with the latest `connectedAt` stays and the others are disconnected.
- For each root it queues the **root work** on that root's chain, and doesn't wait for it.

The root work starts the watcher, finishes any withdrawal recorded in `pending.supersedes`, and runs a decision, so comments made while the daemon was down are sent then. A missing binary or a watcher that won't start marks only that root offline. It doesn't hold up RPCs or other roots.

**Archived agents are only forgotten, never written to.** Whether `setMetadata` or a timeline row would unarchive an agent isn't known (open question 2), so neither is done to them. Forgetting an agent cancels its timer, withdraws its queued messages, drops it from the in-memory maps, and stops the watcher if no agent is left on it. Its stored metadata stays. The scan skips archived agents, so it has no effect unless the agent is unarchived, in which case the next scan connects it again.

**With no app connected and no agent turn**, nothing runs after a daemon restart until one of those happens. Comments made in VS Code are then picked up when the app next connects. This is accepted: paseo-vscode is itself opened from the app.

### The binary

`server/binary.ts` looks in order:
1. the `binaryPath` setting;
2. the newest `statiolake.vscode-review-relay` entry in paseo-vscode's `extensions.json`, then its `bin/<os>-<arch>/review-relay` with Go names (F5);
3. `review-relay` on the daemon's PATH.

It runs `<bin> version` and keeps the result. When nothing is found, connecting fails with that message.
- The path is looked up again on every connect and every send, so a VSIX update is picked up.
- Every message quotes the current path.

### Watchers, one per root

`server/watcher.ts` keeps one `attach` child per root, started with `spawnProcess`.

**Root**
- Worked out before anything starts, as the core does: `realpath(cwd)`, then `git -C <it> rev-parse --show-toplevel`, then `realpath`.
- Folders that aren't git repos use the directory itself.
- So two agents whose folders share a root share one watcher, with no throwaway process.

**Requests**
- Only `JSON.stringify` output is written, one line per request.
- Answers are matched by `id`. Each request times out after 15 seconds, and a late answer for a request that has already timed out is dropped.
- Only `GET` requests are retried. stdout and stderr are always read, so the child never blocks on a full pipe.

**Events**
- On each `state` event the watcher refetches comments. It does the notification work only when the **comments hash** has changed (see Notifications).
- The comments hash covers each comment's `id`, `parentId`, `source`, `body` and `resolved`, and the overall comment. It leaves out `path`, `line`, `endLine` and the reviewed marks, so marks and thread moves change nothing.

**When the child exits**
- Only a missing root folder or a missing binary is permanent. The watcher is marked offline and the pill shows it.
- Any other exit, including a failed reconnect's `{"type":"error"}` line, restarts it after 1, 2, 5, 10 and then 30 seconds. After 10 failures in a row the watcher is marked offline and keeps trying every 5 minutes.

**Stopping**
- Close stdin, then `terminateProcess` after 3 seconds.
- The plugin's cleanup stops every watcher.

**Concurrency**
- Each root has a promise chain, and restore, connect, disconnect, the decisions and the hooks' work all run on it in order.
- Every step that enters the chain checks again that the agent is still the one connected to that root. A timer or "Send now" that fires after a disconnect then does nothing, and can't write `reviewRelay` back.

### The send path

Every message to an agent, start message or notification, goes through `deliver(agent, keys, overall, kind)`, on the root's chain:

1. **Check the agent.** `ref(id).refresh()`. If `archivedAt` is set, forget it (see Starting up lazily) and stop: a send would unarchive it (F6). A closed agent is sent to as usual, and the queued message reopens it.
2. **Merge.** If `pending` is set and its `messageId` is still in `queue.list()`, the new message also lists those of `pending.keys` that are still waiting, its `overall` is ORed with `pending.overall`, and `supersedes` is set to that `messageId`.
3. **Store first.** Write `notified` (with the new keys added, at the send time), the overall hash, and the new `pending` (a new `messageId`, `keys`, `overall`, `sentAt`, `supersedes`).
4. **Send** with `{ activeTurnBehavior: "queue", messageId }`. If it throws, try once more with the same `messageId`. While the first attempt is still queued that can't add a second message (F6); if it was already dispatched, the agent gets it twice, which is harmless.
5. **If the send still fails,** write back the state from before step 3, mark the agent as due for a retry, log it, and add an error row to the chat, once per run of failures. Nothing was withdrawn, so the old message is still queued, and the new threads are not in `notified`.
6. **Withdraw the superseded message,** then clear `supersedes`. Any answer ends this:
   - `withdrawn:true`;
   - `not_found`, meaning it was already delivered;
   - `already_dispatching`, in which case the agent gets both messages, which is harmless since it reads the current list.
   If the plugin stops between steps 4 and 6, restore finishes the withdrawal.

**Retry tick:** every 60 seconds, a decision runs for each connected agent that is due for a retry, in auto mode, and whose root has no quiet timer armed. An agent is due after a failed `deliver` or a switch back to auto mode, and stops being due after a decision that sends or finds nothing new. The tick never runs for comments still inside their quiet window, so it doesn't undo the quiet timer (R5).

### Connecting and disconnecting

On each root's chain:

**`connect(agentId)`**
1. Look up the binary and work out the root.
2. Start the watcher, or reuse it, and wait for `attached`.
3. Fetch the comments.
4. Keep this agent's current metadata, if any, to put back on failure. Set the metadata: `connected`, `root`, `workspaceId`, `connectedAt`, with `notified` empty. If this agent was already connected, its `pending` is kept so the next step replaces its earlier message.
5. `deliver` the start message, with every waiting key and `overall` set if the overall comment isn't empty.
6. **If any step fails,** put this agent's previous metadata back (or clear it if there was none), stop the watcher if no agent is left on it, and add an error row. An agent that was already connected stays connected as before, and any other agent on the root is untouched.
7. **On success,** if another agent is connected to that root, disconnect it. It gets no message about this, and the result says "moved from <title>". Then add a "Connected to Review Relay at <root>" row. Steps 4 to 7 run on the root's chain, so no decision runs while two agents are marked connected.

**`disconnect(agentId)`**
1. Cancel the agent's quiet timer.
2. Withdraw `pending.messageId` and `pending.supersedes`, whichever are still queued.
3. Clear the metadata.
4. Stop the watcher if no agent is left on it.
5. Add a "Disconnected" row.

**Hooks that forget an agent**
- `agent.archive.after` forgets that agent (see Starting up lazily). It isn't a full disconnect, because that writes metadata and a row to an archived agent.
- `workspace.archive.after` forgets the connected agents whose stored `workspaceId` matches, using the in-memory map from agent to workspace.
- Both are `waits:false` hooks (SDK `server/lifecycle.d.ts`, `pluginHookRegistry`) and can arrive late. The `archivedAt` check in `deliver` covers that gap.

**Closed agents** get no special rule: a queued send reopens them (F6).

### Notifications

A `state` event with a changed comments hash arms a quiet timer: `quietSeconds`, 30 by default, measured from the last changed event, up to `maxWaitSeconds`, 120 by default, after the first one. A reviewer who pauses briefly between comments doesn't start the agent after the first one. A `quietSeconds` of 0 sends each change on the next tick; a change while that message is still queued merges into it through `deliver`.

When the timer fires, on the root's chain:

1. **Pure decision.** `decide(comments, overall, stored)` returns `{ fresh, overallChanged, nextNotified, nextOverallHash }`.
   - `fresh` = `waiting − stored.notified`.
   - `overallChanged` = the overall comment's hash changed and the comment isn't empty.
   - `nextNotified` = the entries of `stored.notified` whose keys are still waiting, plus `fresh` at the send time.
   - The overall hash is always updated, so clearing the overall comment and writing the old text again counts as a change.
2. If there's nothing new, store `nextNotified` and the hash and stop.
3. Otherwise `deliver(agent, fresh, overallChanged, "notification")`.

**There's no automatic resend of a delivered message.** The queue survives restarts (F6), so a message is lost only when you withdraw it yourself or the agent's turn fails, and in neither case should a guess resend it. What covers those cases:
- the pill's "no answer for N min";
- "Send now", which sends every waiting thread, not only new ones.

No turn hook is needed for notifications. The turn hooks only start the restore.

**"Send now":** `/review-relay send` and a popover button skip the quiet timer, and `deliver` every waiting thread.

**Manual mode:** the setting `mode: "auto" | "manual"` (default `auto`). In manual mode no quiet timer is armed and the retry tick doesn't run, so only "Send now" sends and only a send changes `notified`. After switching back to auto, the next decision sends the threads that are waiting and not in `notified`.

### Messages

These are plain text, and every message stands on its own. The binary path and the root are quoted, as the core does (`%q`).

**Start message:**
> Review Relay: I'm reviewing this workspace. Run `"<bin>" --workspace "<root>" comments list --unresolved`. Read the overall comment, then answer every thread whose last comment is from a human: check the code, change it if the comment asks for it, then reply with `comments reply ID --path P --line N [--end-line M] --body …`.
>
> `line` is zero-based, as `comments list` shows it. A reply moves the whole thread to the location you give, so choose the current one. Don't reply to resolved threads, and don't resolve or delete threads unless I ask. You'll be told here when there are new comments.

**Notification message:**
> Review Relay: new comments (id, path, zero-based line, and an excerpt of up to 120 characters): …. The overall comment changed. *(that sentence only when it did)*

It ends with the same command and a one-line reminder of the rules.

### Client

- **Slash command `/review-relay`** (context `agent`):
  - `/review-relay` connects, `/review-relay off` disconnects, `/review-relay send` sends now.
  - `/review` isn't used because Claude Code has its own command of that name.
  - The answer appears as a plugin row in the chat (F6), drawn by `addTimelineRenderer`.
- **Composer pill**, only for connected agents:
  - The label is `Review · N waiting`, or `Review · offline`, or `Review · no answer for N min`. That last one shows in auto mode only, when a thread in `notified` is still waiting more than 10 minutes after the later of its last human comment's `createdAt` and the time it was sent (`notified[key]`). So neither a thread inside its quiet window nor an old thread just carried by a start message shows it.
  - The popover shows the root, the binary path and version, and the daemon's `TMPDIR`, with "Send now" and "Disconnect" buttons.
  - The data comes from a `review.status` RPC that TanStack Query fetches every 5 seconds while the pill is shown.
- **Settings:** `binaryPath`, `mode`, `quietSeconds`, `maxWaitSeconds`. The server watches them with `settings.subscribe`.

### RPCs (`shared/contracts.ts`)

- `review.hello()` starts the restore and returns nothing. The client calls it on load.
- `review.connect({ agentId })` returns `{ ok, root?, movedFrom?, error? }`.
- `review.disconnect({ agentId })`
- `review.send-now({ agentId })`
- `review.status({ agentId })` returns `{ connected, root?, waiting, online, binary?, version?, tmpdir, unansweredMinutes? }`.

## Files

```
plugins/review-relay/
  paseo-plugin.json      id "review-relay"; requirements.paseo as written by `paseo plugin init` (>=0.21.3)
  package.json           name "paseo-review-relay", private, type module, BSD-3-Clause,
                         typecheck + test scripts, devDependencies as claude-enhancements but SDK 0.21.3
  tsconfig.json          extends ../../tsconfig.base.json
  OVERVIEW.md, README.md, NOTICE (MIT credit for the adapted instruction text)
  index.server.ts        wiring; delayed hook registration
  index.client.tsx       slash command, pill, timeline renderer, settings
  server/binary.ts       lookup + version
  server/root.ts         core-compatible root resolution
  server/watcher.ts      attach child, requests, events, restarts
  server/decide.ts       pure notification decision
  server/connections.ts  per-root chains, connect/disconnect, restore, metadata
  server/messages.ts     message texts
  server/*.test.ts
  shared/contracts.ts    RPCs, settings schema, timeline item schema
  client/…               pill, popover, timeline row
```

Repo changes:
- a row in the root README table;
- a root `npm install` and an updated `package-lock.json`;
- `npm run typecheck` still passing for claude-enhancements, which stays on SDK 0.19.3;
- the release tag `review-relay-v0.1.0` and the install line, following the README pattern.

## Tests

- **Unit tests** with `node --test`.
  - **`decide`**, with fixtures for:
    - a new human root;
    - a human reply to an answered thread;
    - an agent reply that clears a thread;
    - threads interleaved in the list;
    - a resolved and then reopened thread;
    - an edited human comment;
    - deleting the last human reply;
    - the overall comment set, cleared and set again;
    - restoring from stored state.
  - **Chain logic** with a fake watcher and a fake agent:
    - a merge: the new message is sent first, then the old one withdrawn, and it carries the old keys and `overall`;
    - the withdrawal answering `already_dispatching` or `not_found`;
    - a send that fails twice: the state is rolled back, the old message is left queued, and the retry tick sends the threads later;
    - a crash between the send and the withdrawal: restore finishes the withdrawal;
    - an archived agent: nothing is sent, it is forgotten, and nothing is written to it;
    - a connect whose start message fails, for a new agent and for one already connected, leaving the root's other agent untouched;
    - connecting the same agent twice;
    - the retry tick: not running while a quiet timer is armed, and running after a failed send;
    - "no answer" right after a start message carrying an old thread;
    - a timer that fires after a disconnect;
    - two connects at once, and a connect that arrives before restore has finished;
    - a restore that fails once and then succeeds, and a restore finding two agents on one root;
    - the comments hash ignoring line moves and marks;
    - manual mode, then switching back to auto.
  - **The binary lookup**, with a temporary `extensions.json` and the `x64`→`amd64` mapping.
  - **The message texts:** quoted paths and zero-based lines.
- **Integration test**, skipped without a binary.
  - It uses a temp git repo with `TMPDIR` and `XDG_CONFIG_HOME` set to temp folders (F1b), so it doesn't touch real reviews.
  - It starts a watcher, posts a `source:"human"` comment over attach, and checks that `decide` reports it.
  - It then stops the watcher and checks that no child process is left.
- **By hand on this machine:**
  1. Install by path and run `/review-relay` in an agent.
  2. Comment in VS Code and wait for the queued message and the reply.
  3. Comment twice within 30 seconds and check that one message is sent.
  4. Comment while a message is still queued behind a busy turn, and check that one merged message replaces it.
  5. Reload the plugin and check that nothing is sent twice.
  6. Comment on a closed agent and check that the message reopens it.
  7. Read `paseo plugin logs review-relay`.

## Open questions to settle while building

1. **The kept client.** Settled on 0.21.5: messages sent by the quiet timer, minutes after the last RPC, arrived. Check on Paseo 0.21.3 that the `paseo` client kept from an RPC or hook still works for timers later on, as claude-enhancements assumes from 0.19.3 (F7). If it doesn't, timers only mark work as due and the next RPC, hook or status poll runs it.
2. **Writing to archived agents.** Does `setMetadata` or `timeline.append` unarchive an agent, as `send` does? Until that's known, archived agents are only forgotten (see Starting up lazily). Also check that `agents.list()` leaves archived agents out by default.
3. **Merging while the agent waits on a permission prompt.** Queued messages wait while a permission prompt is open (F6), so the merge keeps working. The pill's "no answer" shows the stall.
4. **`TMPDIR`.** If the daemon's `TMPDIR` differs from code-server's or an agent's shell's, they find different descriptors: two servers, or "no review is running" in the CLI. The plugin shows its `TMPDIR` in the popover. On this machine all of them use `/tmp`; check this by hand.
5. **Permission prompts.** An agent that isn't allowed to run the binary without asking stops on a permission prompt, and the queued turn waits behind it. The README will suggest an allow rule for the binary. The pill's "no answer for N min" makes a stuck agent visible.
6. **Two agents in one root.** Only one is connected, by design.

## Testing on Paseo 0.21.5

Installed from the directory, 2026-12-16. Found and fixed:
- **The app refused the whole client entry** because the timeline renderer kind `review-relay.event` failed the app's `/^[a-z][a-z0-9-]*$/` check, so no slash command, pill or settings screen registered. Now `review-relay-event`, with a test. Client load errors show only in the app log (`~/.config/Paseo/logs/main.log`, `[Plugins] Failed to evaluate`), not in `paseo plugin logs`.
- **`~/.local/bin/paseo` (the AppImage) does not install plugins:** it treats `plugin install <dir>` as opening the folder as a project and exits 0. The CLI bundled in the running app (`/tmp/.mount_paseo*/resources/bin/paseo`) installs, reloads and shows logs.

Added at the user's request: a `quietSeconds` of 0, and `/review-relay view [files]`. The viewer is its own `review-relay --no-window` process (the review server serves only the API): the server keeps one per root and view until the plugin stops, and a screen hands its URL to `navigation.openBrowser`, which slash commands lack.

Checked live, with this repo's review and the agent that built the plugin:
- `/review-relay` connects, and the start message lists the threads already waiting.
- A comment from VS Code arrives as a queued message, and the reply shows in VS Code.
- Two comments 10 seconds apart produce one message, 30 seconds after the second.
- A comment while that message is still queued produces one new message with all three threads, and the old one is withdrawn: the queue holds one item throughout.
- A plugin reload keeps that message and its `pending` record, and sends nothing again.
- `/review-relay view` opens the viewer in a browser tab of the workspace.

Checked live on Review Relay 0.12.0, 2026-12-17:
- A comment round trip, with both `attach` processes (VS Code's and the plugin's) on 0.12.0.
- "Send now" delivers a comment 7 seconds after it was written, inside the quiet time.
- Manual mode sends only on `/review-relay send`.
- A comment written while no agent is connected waits in the review and arrives on the next `/review-relay`.
- An archived agent gets nothing and no timeline row; the comment waits for the next agent connected.
- After a Paseo restart, the plugin finds the connected agent again and delivers without a new `/review-relay`.

Relied on, not seen: a message reopening a closed agent. Both attempts had the agent already loaded, because opening its tab loads it; claude-enhancements' usage guard relies on the same behaviour. Also not checked: open questions 2 to 5.

## 0.1.1

From the live tests:
- `/review-relay off` and `send` on an agent that isn't connected used to fail silently (the slash command drops RPC results). Now every command answers with a timeline row: not connected, nothing waiting, a failed send (also a second one during a run of failures, which the timers report only once), a failed disconnect, an unknown argument. Rows are never written to an archived agent.
- A binary older than Review Relay 0.11.0 is refused, with a message naming it, instead of falling through to the next candidate. Output without a version number (a development build) is accepted.
- The plugin is shown as "grAItools Review Relay" (manifest, settings tab, pill). Its id stays `review-relay`, so installs, tags and the agents' stored metadata carry over; the chat rows and agent messages still say "Review Relay", the tool they talk about.
- The watcher looks for the binary again before each restart of `review-relay attach`, and a missing binary is retried with backoff rather than failing for good, so a removed old version's folder no longer leaves it offline, and an update takes effect at the next restart. A running `attach` is not restarted for an update; the README says to reload the plugin. The pill shows the binary the last lookup found, which can differ from the one a running `attach` uses until then.

## 0.1.2

Found by the end-to-end test ([review-relay-e2e.md](review-relay-e2e.md)) and measured on a test daemon (Paseo 0.21.5):
- Stopping a turn makes Paseo hold the agent's queue: queued items stay, with `held: true`, while the agent is idle. The next queued send to the agent releases the hold, and the held items are dispatched first. `queue.promote(id, "steer" | "interrupt")` also releases it; `"queue"` is refused.
- 0.1.1 merged by sending the replacement and then withdrawing the old message. With a held queue the send dispatched the old message first, so the withdrawal came too late and the agent got the same threads twice: on Send now, and on a new comment.
- Now, when the queued message is held, the plugin withdraws it before sending the replacement. The stored state still names it as superseded while the send runs, so a stop in between sends its threads again on restore; a failed send marks them as not sent, so the retry sends them.
- The plugin's timers never release a hold: the user stopped the agent on purpose. `review.status` reports `held`, and the pill says "held after Stop", whose popover says Send now sends what is still waiting. Send now, or a new comment, sends one message; Send now with nothing waiting withdraws the held message, which is out of date, instead of leaving it to go out with the user's next prompt.
- One case is left: if the user sends a message to the agent in the milliseconds between the plugin's queue read and its withdrawal, the held message is already on its way and the replacement repeats its threads once.
- The one way a timer can release a hold: the retry after a failed send that a new comment or Send now started.
- The slash command's argument parsing moved to `client/command.ts`, with a unit test.
- The root README has the release steps; the end-to-end test runs before each release and after each Paseo update.

## 0.2.0

Designed in [review-relay-0.2.md](review-relay-0.2.md), which also records what was built and where the build departs from it:
- Agent tools: a connected agent gets `review_relay_list_comments`, `review_relay_reply`, `review_relay_add_comment`, `review_relay_resolve` and `review_relay_edit_comment`, so it can answer without a shell command or a permission prompt. The messages name both the tools and the command line, since an agent on a provider without tools, or not yet reopened with them, still uses the CLI.
- Binary download: `/review-relay install` or the settings button downloads the pinned Review Relay release, checked against SHA-256 hashes in `server/pin.ts`. Nothing downloads without one of them. The lookup tries the downloads after the VS Code extension and before `PATH`.
- The watcher's error rows show the server's `error` text.

## 0.3.0

Designed in [review-relay-0.3.md](review-relay-0.3.md): Immediate and Review modes, per agent, replace the quiet timer, manual mode, the retry tick and the "no answer" age. The sections above on batching and the retry tick describe 0.1 and 0.2.

## Held after Stop, measured 2026-12-18

A spike on a throwaway daemon (Paseo 0.21.5, Claude Haiku), with the plugin's message queued and the agent stopped at a permission prompt:
- Stop fires `agent.turn.after` with `outcome: { kind: "canceled", reason: "Interrupted" }`, and the queue is already held when the hook runs (6 to 12 ms after the cancel).
- A user message sent to the idle agent while the queue is held runs first; the hold is released, and the held review message is dispatched right after the user's turn, which ends with `"completed"`. So the held message does not go ahead of the user's prompt. (The 0.1.2 note above, "the held items are dispatched first", was measured with a queued send, such as the plugin's own.)
- Withdrawing the only held item also clears `held`; a user message then runs alone.

So 0.2.0 already sends the held message after the user's next turn. What it doesn't do is rebuild it: threads answered during that turn are still listed, and the message lists what was waiting at the time of the Stop.

## Known limitations in 0.1.0

From the second review of the connection manager, left for later because each needs a failed write or a shutdown at an exact moment:
- A connect that moves an agent to a different root first disconnects it from the old one, so if the new connect fails, the agent is connected nowhere.
- If clearing the previous agent's state fails during a takeover, the new agent's start message stays queued without being tracked.
- `stop()` does not cancel a `ready()` wait in progress, so a connect running during plugin shutdown can wait up to 30 seconds.
- "Send now" reports `sent: 0` for a message that only says the overall comment changed.

## Version 2

- The viewer in a pane of its own in the "+" menu, embedded as paseo-vscode embeds VS Code, and reachable when the app runs on another machine. Review Relay's DevHub front-end (`devhub/` in the core repository) embeds the viewer page and is the model to follow.
- Agent tools from `defineAgentTool` that go through the watcher, for sandboxed agents.
- A binary download pinned by a SHA-256 kept in source.
- The full instructions added to the system prompt, if it turns out to be needed, with the reopen cost (F7) made clear.

## Review log

The adversarial review is from 2026-12-16. Every finding marked VERIFIED was checked again against the source before this revision.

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

### Advisor pass on revision 2

- **The resend in `agent.turn.after` would fire on the wrong turn.** With a busy agent, the turn that ends as our message leaves the queue isn't the one that reads it. The automatic resend was removed instead of tied to `turnId`: the queue survives restarts (F6), so the cases left are a withdrawal by the user or a failed turn, and those are covered by the pill's "no answer" state and "Send now".
- **The stored state couldn't support merging.** `pending.keys` was added.
- **The queue item `id` and whether the queue survives restarts** were settled from the daemon's source (F6).
- **Claims only the reviewer had checked** were checked again: root resolution, the 503 path in `attach`, the `workspace.archive.after` payload (corrected), `settings.subscribe`, `location` in `extensions.json`, and the `closed` status.
- **Restore no longer depends on a pill being shown.** It now starts from `review.hello` on app load and from the turn hooks.

### Second adversarial review, of revision 2

From 2026-12-16, by a new reviewer. The plan's author checked each finding against the sources (`delivery.ts`, `attach.go:131-138`, the SDK's `pluginHookRegistry`, the VSIX folders, claude-enhancements) before revision 3.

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

### Advisor pass on revision 3

- **The retry tick undid the quiet timer,** since every comment inside its quiet window is "waiting and not notified". It now runs only for agents due after a failed send or a switch to auto mode, and never while a quiet timer is armed.
- **`ensureRestored` held up every RPC behind watcher starts.** Its promise now covers only the scan, and the root work is queued on the chains without waiting.
- **A failed connect left no agent connected,** or orphaned the earlier message of an agent connecting again. The takeover now happens after the start message is sent, and a failure puts the previous metadata back.
- **"No answer" showed right after a start message carrying old threads.** `notified` now records when each key was sent, and the age counts from the later of that and the comment.
- **The same-`messageId` retry only deduplicates while the first is queued** (F6, corrected).
- **Writing to an archived agent may unarchive it.** Archived agents are now only forgotten, and this is open question 2.
- **Closed agents reopening** is labelled as relying on claude-enhancements, and is checked by manual step 6.
- **Revision 3's send path hasn't had an independent review.**
