# Review Relay: history

What each version set out to do, how it was tested, and where the build departed from its plan. What changed for users
is in the [changelog](../../../plugins/review-relay/CHANGELOG.md), the reasons are in the [decision
records](README.md#decision-records), and how the plugin works now is in [design.md](design.md).

## 0.1.0

The plan reached revision 3 on 2026-12-16, after two adversarial reviews and two advisor passes
([reviews.md](reviews.md#010)). Released as 0.1.0 and tested live on Paseo 0.21.5.

The plan's full 0.1 design, with the messages, pill, RPCs and file list as first built, is in git: `git show
review-relay-v0.1.0:docs/plans/review-relay.md`. The plans as they stood at each release are at the tags
`review-relay-v0.2.0` and `review-relay-v0.3.0`, under `docs/plans/`. What still holds is in [design.md](design.md) and
the ADRs.

### Not in version 1

- The viewer in a Paseo pane of its own (see F9). `/review-relay view` opens it in a Paseo browser tab instead.
- Agent tools in place of the CLI, for sandboxed agents.
- Downloading the Review Relay binary. Without one installed, the plugin only reports that it's missing.
- A system-prompt hook ([reviews.md](reviews.md#010), R2).
- paseo-vscode's dev-container mode, or a daemon on a different machine from the editor.
- Diffs and the "reviewed" marks, which belong to the viewer.

### The 0.1 design as planned

The Design and Files sections of the 0.1 plan, revision 3, as written. Superseded where the ADRs say so; how the plugin
works now is in [design.md](design.md).

#### Terms

- **Root:** the review's workspace root (F1).
- **Connected agent:** the one agent that gets the messages for a root.
- **Thread:** the comments sharing `parentId ?? id`.
- **Waiting thread:** an unresolved thread whose last comment in list order (F3) has `source:"human"`. Its **key** is
  `<id of that comment>:<hash of its body>`, so an edited or new human comment makes the thread waiting again.

#### State kept on the agent

Every connected agent has `metadata.reviewRelay` set to:

```
{ connected: true, root, workspaceId, connectedAt, notified: { [key]: sentAt }, overallHash,
  pending?: { messageId, keys: string[], overall: boolean, sentAt, supersedes?: string } }
```

- `notified` maps each notified key to when the message carrying it was sent. It only keeps keys that are still waiting,
  so it stays small. A key carried over by a merge keeps its first time.
- `pending` describes our last message: the threads it lists and whether it mentions the overall comment. It's cleared
  when that message is no longer in the queue, which means it was delivered or withdrawn. That's checked at each
  decision and each status poll.
- `supersedes` names an older message of ours that the new one replaces, and that still has to be withdrawn (see
  Notifications).
- The state is written before each send, and restarts begin from it. Together with the SQLite queue (F6), a daemon
  restart loses no thread. A crash in the middle of a merge can deliver one thread twice, which is harmless: the agent
  reads the current list.

#### Starting up lazily

The server context has no Paseo client (F7), so restore runs as `ensureRestored(paseo)`, from whichever of these comes
first:
- a `review.hello` RPC that `index.client.tsx` calls as each app loads, as claude-enhancements does;
- any RPC;
- any of the plugin's hooks. All of them, the turn hooks and the archive hooks alike, are added after 2 seconds.

`ensureRestored` returns one shared promise, which covers only the **scan**: no watcher, no binary, nothing slow. Every
RPC and every hook awaits it before doing anything else, so a connect can't run before the scan has seen the stored
state. If the scan fails, for example because `agents.list()` throws while the daemon is busy, the promise is cleared
and the next caller tries again. The plugin keeps the most recent `paseo` it was given, and timers use it.

The scan does this:
- It reads every page of `agents.list()` (archived agents left out, F6) and keeps agents with `reviewRelay.connected`,
  filling the in-memory maps from agent to root and to workspace.
- When several agents are stored as connected to the same root, the one with the latest `connectedAt` stays and the
  others are disconnected.
- For each root it queues the **root work** on that root's chain, and doesn't wait for it.

The root work starts the watcher, finishes any withdrawal recorded in `pending.supersedes`, and runs a decision, so
comments made while the daemon was down are sent then. A missing binary or a watcher that won't start marks only that
root offline. It doesn't hold up RPCs or other roots.

**Archived agents are only forgotten, never written to.** Whether `setMetadata` or a timeline row would unarchive an
agent isn't known (open question 2), so neither is done to them. Forgetting an agent cancels its timer, withdraws its
queued messages, drops it from the in-memory maps, and stops the watcher if no agent is left on it. Its stored metadata
stays. The scan skips archived agents, so it has no effect unless the agent is unarchived, in which case the next scan
connects it again.

**With no app connected and no agent turn**, nothing runs after a daemon restart until one of those happens. Comments
made in VS Code are then picked up when the app next connects. This is accepted: paseo-vscode is itself opened from the
app.

#### The binary

`server/binary.ts` looks in order:
1. the `binaryPath` setting;
2. the newest `statiolake.vscode-review-relay` entry in paseo-vscode's `extensions.json`, then its
   `bin/<os>-<arch>/review-relay` with Go names (F5);
3. `review-relay` on the daemon's PATH.

It runs `<bin> version` and keeps the result. When nothing is found, connecting fails with that message.
- The path is looked up again on every connect and every send, so a VSIX update is picked up.
- Every message quotes the current path.

#### Watchers, one per root

`server/watcher.ts` keeps one `attach` child per root, started with `spawnProcess`.

**Root**
- Worked out before anything starts, as the core does: `realpath(cwd)`, then `git -C <it> rev-parse --show-toplevel`,
  then `realpath`.
- Folders that aren't git repos use the directory itself.
- So two agents whose folders share a root share one watcher, with no throwaway process.

**Requests**
- Only `JSON.stringify` output is written, one line per request.
- Answers are matched by `id`. Each request times out after 15 seconds, and a late answer for a request that has already
  timed out is dropped.
- Only `GET` requests are retried. stdout and stderr are always read, so the child never blocks on a full pipe.

**Events**
- On each `state` event the watcher refetches comments. It does the notification work only when the **comments hash**
  has changed (see Notifications).
- The comments hash covers each comment's `id`, `parentId`, `source`, `body` and `resolved`, and the overall comment. It
  leaves out `path`, `line`, `endLine` and the reviewed marks, so marks and thread moves change nothing.

**When the child exits**
- Only a missing root folder or a missing binary is permanent. The watcher is marked offline and the pill shows it.
- Any other exit, including a failed reconnect's `{"type":"error"}` line, restarts it after 1, 2, 5, 10 and then 30
  seconds. After 10 failures in a row the watcher is marked offline and keeps trying every 5 minutes.

**Stopping**
- Close stdin, then `terminateProcess` after 3 seconds.
- The plugin's cleanup stops every watcher.

**Concurrency**
- Each root has a promise chain, and restore, connect, disconnect, the decisions and the hooks' work all run on it in
  order.
- Every step that enters the chain checks again that the agent is still the one connected to that root. A timer or "Send
  now" that fires after a disconnect then does nothing, and can't write `reviewRelay` back.

#### The send path

Every message to an agent, start message or notification, goes through `deliver(agent, keys, overall, kind)`, on the
root's chain:

1. **Check the agent.** `ref(id).refresh()`. If `archivedAt` is set, forget it (see Starting up lazily) and stop: a send
   would unarchive it (F6). A closed agent is sent to as usual, and the queued message reopens it.
2. **Merge.** If `pending` is set and its `messageId` is still in `queue.list()`, the new message also lists those of
   `pending.keys` that are still waiting, its `overall` is ORed with `pending.overall`, and `supersedes` is set to that
   `messageId`.
3. **Store first.** Write `notified` (with the new keys added, at the send time), the overall hash, and the new
   `pending` (a new `messageId`, `keys`, `overall`, `sentAt`, `supersedes`).
4. **Send** with `{ activeTurnBehavior: "queue", messageId }`. If it throws, try once more with the same `messageId`.
   While the first attempt is still queued that can't add a second message (F6); if it was already dispatched, the agent
   gets it twice, which is harmless.
5. **If the send still fails,** write back the state from before step 3, mark the agent as due for a retry, log it, and
   add an error row to the chat, once per run of failures. Nothing was withdrawn, so the old message is still queued,
   and the new threads are not in `notified`.
6. **Withdraw the superseded message,** then clear `supersedes`. Any answer ends this:
   - `withdrawn:true`;
   - `not_found`, meaning it was already delivered;
   - `already_dispatching`, in which case the agent gets both messages, which is harmless since it reads the current
     list. If the plugin stops between steps 4 and 6, restore finishes the withdrawal.

**Retry tick:** every 60 seconds, a decision runs for each connected agent that is due for a retry, in auto mode, and
whose root has no quiet timer armed. An agent is due after a failed `deliver` or a switch back to auto mode, and stops
being due after a decision that sends or finds nothing new. The tick never runs for comments still inside their quiet
window, so it doesn't undo the quiet timer (R5).

#### Connecting and disconnecting

On each root's chain:

**`connect(agentId)`**
1. Look up the binary and work out the root.
2. Start the watcher, or reuse it, and wait for `attached`.
3. Fetch the comments.
4. Keep this agent's current metadata, if any, to put back on failure. Set the metadata: `connected`, `root`,
   `workspaceId`, `connectedAt`, with `notified` empty. If this agent was already connected, its `pending` is kept so
   the next step replaces its earlier message.
5. `deliver` the start message, with every waiting key and `overall` set if the overall comment isn't empty.
6. **If any step fails,** put this agent's previous metadata back (or clear it if there was none), stop the watcher if
   no agent is left on it, and add an error row. An agent that was already connected stays connected as before, and any
   other agent on the root is untouched.
7. **On success,** if another agent is connected to that root, disconnect it. It gets no message about this, and the
   result says "moved from <title>". Then add a "Connected to Review Relay at <root>" row. Steps 4 to 7 run on the
   root's chain, so no decision runs while two agents are marked connected.

**`disconnect(agentId)`**
1. Cancel the agent's quiet timer.
2. Withdraw `pending.messageId` and `pending.supersedes`, whichever are still queued.
3. Clear the metadata.
4. Stop the watcher if no agent is left on it.
5. Add a "Disconnected" row.

**Hooks that forget an agent**
- `agent.archive.after` forgets that agent (see Starting up lazily). It isn't a full disconnect, because that writes
  metadata and a row to an archived agent.
- `workspace.archive.after` forgets the connected agents whose stored `workspaceId` matches, using the in-memory map
  from agent to workspace.
- Both are `waits:false` hooks (SDK `server/lifecycle.d.ts`, `pluginHookRegistry`) and can arrive late. The `archivedAt`
  check in `deliver` covers that gap.

**Closed agents** get no special rule: a queued send reopens them (F6).

#### Notifications

A `state` event with a changed comments hash arms a quiet timer: `quietSeconds`, 30 by default, measured from the last
changed event, up to `maxWaitSeconds`, 120 by default, after the first one. A reviewer who pauses briefly between
comments doesn't start the agent after the first one. A `quietSeconds` of 0 sends each change on the next tick; a change
while that message is still queued merges into it through `deliver`.

When the timer fires, on the root's chain:

1. **Pure decision.** `decide(comments, overall, stored)` returns `{ fresh, overallChanged, nextNotified,
   nextOverallHash }`.
   - `fresh` = `waiting − stored.notified`.
   - `overallChanged` = the overall comment's hash changed and the comment isn't empty.
   - `nextNotified` = the entries of `stored.notified` whose keys are still waiting, plus `fresh` at the send time.
   - The overall hash is always updated, so clearing the overall comment and writing the old text again counts as a
     change.
2. If there's nothing new, store `nextNotified` and the hash and stop.
3. Otherwise `deliver(agent, fresh, overallChanged, "notification")`.

**There's no automatic resend of a delivered message.** The queue survives restarts (F6), so a message is lost only when
you withdraw it yourself or the agent's turn fails, and in neither case should a guess resend it. What covers those
cases:
- the pill's "no answer for N min";
- "Send now", which sends every waiting thread, not only new ones.

No turn hook is needed for notifications. The turn hooks only start the restore.

**"Send now":** `/review-relay send` and a popover button skip the quiet timer, and `deliver` every waiting thread.

**Manual mode:** the setting `mode: "auto" | "manual"` (default `auto`). In manual mode no quiet timer is armed and the
retry tick doesn't run, so only "Send now" sends and only a send changes `notified`. After switching back to auto, the
next decision sends the threads that are waiting and not in `notified`.

#### Messages

These are plain text, and every message stands on its own. The binary path and the root are quoted, as the core does
(`%q`).

**Start message:**
> Review Relay: I'm reviewing this workspace. Run `"<bin>" --workspace "<root>" comments list --unresolved`. Read the overall comment, then answer every thread whose last comment is from a human: check the code, change it if the comment asks for it, then reply with `comments reply ID --path P --line N [--end-line M] --body …`.
>
> `line` is zero-based, as `comments list` shows it. A reply moves the whole thread to the location you give, so choose the current one. Don't reply to resolved threads, and don't resolve or delete threads unless I ask. You'll be told here when there are new comments.

**Notification message:**
> Review Relay: new comments (id, path, zero-based line, and an excerpt of up to 120 characters): …. The overall comment changed. *(that sentence only when it did)*

It ends with the same command and a one-line reminder of the rules.

#### Client

- **Slash command `/review-relay`** (context `agent`):
  - `/review-relay` connects, `/review-relay off` disconnects, `/review-relay send` sends now.
  - `/review` isn't used because Claude Code has its own command of that name.
  - The answer appears as a plugin row in the chat (F6), drawn by `addTimelineRenderer`.
- **Composer pill**, only for connected agents:
  - The label is `Review · N waiting`, or `Review · offline`, or `Review · no answer for N min`. That last one shows in
    auto mode only, when a thread in `notified` is still waiting more than 10 minutes after the later of its last human
    comment's `createdAt` and the time it was sent (`notified[key]`). So neither a thread inside its quiet window nor an
    old thread just carried by a start message shows it.
  - The popover shows the root, the binary path and version, and the daemon's `TMPDIR`, with "Send now" and "Disconnect"
    buttons.
  - The data comes from a `review.status` RPC that TanStack Query fetches every 5 seconds while the pill is shown.
- **Settings:** `binaryPath`, `mode`, `quietSeconds`, `maxWaitSeconds`. The server watches them with
  `settings.subscribe`.

#### RPCs (`shared/contracts.ts`)

- `review.hello()` starts the restore and returns nothing. The client calls it on load.
- `review.connect({ agentId })` returns `{ ok, root?, movedFrom?, error? }`.
- `review.disconnect({ agentId })`
- `review.send-now({ agentId })`
- `review.status({ agentId })` returns `{ connected, root?, waiting, online, binary?, version?, tmpdir,
  unansweredMinutes? }`.

#### Files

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

### Repository changes

- a row in the root README table;
- a root `npm install` and an updated `package-lock.json`;
- `npm run typecheck` still passing for claude-enhancements, which stays on SDK 0.19.3;
- the release tag `review-relay-v0.1.0` and the install line, following the README pattern.

### Tests planned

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
    - a send that fails twice: the state is rolled back, the old message is left queued, and the retry tick sends the
      threads later;
    - a crash between the send and the withdrawal: restore finishes the withdrawal;
    - an archived agent: nothing is sent, it is forgotten, and nothing is written to it;
    - a connect whose start message fails, for a new agent and for one already connected, leaving the root's other agent
      untouched;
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
  - It uses a temp git repo with `TMPDIR` and `XDG_CONFIG_HOME` set to temp folders (F1b), so it doesn't touch real
    reviews.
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

### Open questions while building

1. **The kept client.** Settled on 0.21.5: messages sent by the quiet timer, minutes after the last RPC, arrived. Check
   on Paseo 0.21.3 that the `paseo` client kept from an RPC or hook still works for timers later on, as
   claude-enhancements assumes from 0.19.3 (F7). If it doesn't, timers only mark work as due and the next RPC, hook or
   status poll runs it.
2. **Writing to archived agents.** Does `setMetadata` or `timeline.append` unarchive an agent, as `send` does? Until
   that's known, archived agents are only forgotten (see Starting up lazily). Also check that `agents.list()` leaves
   archived agents out by default.
3. **Merging while the agent waits on a permission prompt.** Queued messages wait while a permission prompt is open
   (F6), so the merge keeps working. The pill's "no answer" shows the stall.
4. **`TMPDIR`.** If the daemon's `TMPDIR` differs from code-server's or an agent's shell's, they find different
   descriptors: two servers, or "no review is running" in the CLI. The plugin shows its `TMPDIR` in the popover. On this
   machine all of them use `/tmp`; check this by hand.
5. **Permission prompts.** An agent that isn't allowed to run the binary without asking stops on a permission prompt,
   and the queued turn waits behind it. The README will suggest an allow rule for the binary. The pill's "no answer for
   N min" makes a stuck agent visible.
6. **Two agents in one root.** Only one is connected, by design.

### Testing on Paseo 0.21.5

Installed from the directory, 2026-12-16. Found and fixed: the client entry refused for its timeline renderer kind, and
the AppImage CLI that does not install plugins ([facts.md](facts.md#paseo-0215-app-2026-12-16)).

Added at the user's request: a `quietSeconds` of 0, and `/review-relay view [files]`. The viewer is its own
`review-relay --no-window` process (the review server serves only the API): the server keeps one per root and view until
the plugin stops, and a screen hands its URL to `navigation.openBrowser`, which slash commands lack.

Checked live, with this repo's review and the agent that built the plugin:
- `/review-relay` connects, and the start message lists the threads already waiting.
- A comment from VS Code arrives as a queued message, and the reply shows in VS Code.
- Two comments 10 seconds apart produce one message, 30 seconds after the second.
- A comment while that message is still queued produces one new message with all three threads, and the old one is
  withdrawn: the queue holds one item throughout.
- A plugin reload keeps that message and its `pending` record, and sends nothing again.
- `/review-relay view` opens the viewer in a browser tab of the workspace.

Checked live on Review Relay 0.12.0, 2026-12-17:
- A comment round trip, with both `attach` processes (VS Code's and the plugin's) on 0.12.0.
- "Send now" delivers a comment 7 seconds after it was written, inside the quiet time.
- Manual mode sends only on `/review-relay send`.
- A comment written while no agent is connected waits in the review and arrives on the next `/review-relay`.
- An archived agent gets nothing and no timeline row; the comment waits for the next agent connected.
- After a Paseo restart, the plugin finds the connected agent again and delivers without a new `/review-relay`.

Relied on, not seen: a message reopening a closed agent. Both attempts had the agent already loaded, because opening its
tab loads it; claude-enhancements' usage guard relies on the same behaviour. Also not checked: open questions 2 to 5.

### Known limitations in 0.1.0

From the second review of the connection manager, left for later because each needs a failed write or a shutdown at an
exact moment:
- A connect that moves an agent to a different root first disconnects it from the old one, so if the new connect fails,
  the agent is connected nowhere.
- If clearing the previous agent's state fails during a takeover, the new agent's start message stays queued without
  being tracked. (Since 0.3.0 that start message is withdrawn.)
- `stop()` does not cancel a `ready()` wait in progress, so a connect running during plugin shutdown can wait up to 30
  seconds.
- "Send now" reports `sent: 0` for a message that only says the overall comment changed. (0.3.0 removed Send now, and an
  overall change alone sends nothing.)

### Planned for version 2, as of 0.1

- The viewer in a pane of its own in the "+" menu, embedded as paseo-vscode embeds VS Code, and reachable when the app
  runs on another machine. Review Relay's DevHub front-end (`devhub/` in the core repository) embeds the viewer page and
  is the model to follow.
- Agent tools from `defineAgentTool` that go through the watcher, for sandboxed agents.
- A binary download pinned by a SHA-256 kept in source.
- The full instructions added to the system prompt, if it turns out to be needed, with the reopen cost (F7) made clear.

## 0.1.1

From the live tests:
- `/review-relay off` and `send` on an agent that isn't connected used to fail silently (the slash command drops RPC
  results). Now every command answers with a timeline row: not connected, nothing waiting, a failed send (also a second
  one during a run of failures, which the timers report only once), a failed disconnect, an unknown argument. Rows are
  never written to an archived agent.
- A binary older than Review Relay 0.11.0 is refused, with a message naming it, instead of falling through to the next
  candidate. Output without a version number (a development build) is accepted.
- The plugin is shown as "grAItools Review Relay" (manifest, settings tab, pill). Its id stays `review-relay`, so
  installs, tags and the agents' stored metadata carry over; the chat rows and agent messages still say "Review Relay",
  the tool they talk about.
- The watcher looks for the binary again before each restart of `review-relay attach`, and a missing binary is retried
  with backoff rather than failing for good, so a removed old version's folder no longer leaves it offline, and an
  update takes effect at the next restart. A running `attach` is not restarted for an update; the README says to reload
  the plugin. The pill shows the binary the last lookup found, which can differ from the one a running `attach` uses
  until then.

## 0.1.2

Found by the end-to-end test ([e2e.md](e2e.md)) and measured on a test daemon (Paseo 0.21.5); the queue behaviour is in
[facts.md](facts.md#held-after-stop).

- 0.1.1 merged by sending the replacement and then withdrawing the old message. With a held queue the send dispatched
  the old message first, so the withdrawal came too late and the agent got the same threads twice: on Send now, and on a
  new comment.
- Now, when the queued message is held, the plugin withdraws it before sending the replacement. The stored state still
  names it as superseded while the send runs, so a stop in between sends its threads again on restore; a failed send
  marks them as not sent, so the retry sends them.
- The plugin's timers never release a hold: the user stopped the agent on purpose. `review.status` reports `held`, and
  the pill says "held after Stop", whose popover says Send now sends what is still waiting. Send now, or a new comment,
  sends one message; Send now with nothing waiting withdraws the held message, which is out of date, instead of leaving
  it to go out with the user's next prompt.
- One case is left: if the user sends a message to the agent in the milliseconds between the plugin's queue read and its
  withdrawal, the held message is already on its way and the replacement repeats its threads once.
- The one way a timer can release a hold: the retry after a failed send that a new comment or Send now started.
- The slash command's argument parsing moved to `client/command.ts`, with a unit test.
- The root README has the release steps; the end-to-end test runs before each release and after each Paseo update.

## 0.2.0

Designed 2026-12-17 and reviewed and approved in two rounds ([reviews.md](reviews.md#020)). The goals:

1. **Viewer pane.** The review viewer opens as a pane in the workspace, from the "+" menu and `/review-relay view`,
   instead of a browser tab. It must also work when the app runs on another machine than the daemon (web app, phone).
2. **Agent tools.** A connected agent answers threads with tools instead of running the `review-relay` CLI. The agent
   then needs no shell access and no permission rule for the binary.
3. **Binary download.** With the user's consent, the plugin installs a pinned `review-relay` when none is found. The
   download is checked against SHA-256 hashes kept in the source.

The viewer pane moved to 0.4.0 and is not started ([roadmap.md](roadmap.md#050-viewer-pane)); 0.3.0 became the send
modes.

### The 0.2 design as planned

The 0.2 plan's sections on the pane's options, the agent tools, the download, its decisions and DevHub, as written on
2026-12-17. The pane's design is in [roadmap.md](roadmap.md#050-viewer-pane); the decisions are ADRs 0016 to 0020.

#### Viewer pane options

- **A. iframe on a plugin proxy (the paseo-vscode way).**
  - Web and desktop only.
  - Remote use needs the user's TLS reverse proxy.
  - The proxy must rewrite `Host`, strip `Origin`, and rewrite the page's root-absolute `/v1/` URLs.
  - It is brittle across Review Relay upgrades, and gives nothing on phones.
- **B. The viewer page in an `HtmlFrame`, bridged over plugin RPC.** It works wherever the Paseo app works, phones
  included, and opens no port. It is the DevHub model, but it reuses the viewer page as it is, plus a small shim. There
  are two ways to feed it:
  - **B1. A copy of the page in the plugin.** The plugin carries a copy of the page and sends `/v1` requests through the
    watcher.
    - The copy drifts from the binary actually in use, which the user updates by hand with VS Code. The server rejects
      unknown fields.
    - The plugin would also have to reimplement branch-base detection.
  - **B2. The binary's own viewer, reached by the plugin server (recommended).**
    - The plugin keeps the `review-relay --no-window` process it starts today, on loopback.
    - It fetches the page from that process and proxies `/v1` to it. It also reads the process's event stream on the
      server side.
    - The page always matches the binary. `--branch`, `args` and `navigate` work as in a browser. Nothing is copied into
      the plugin.
- **C. A hybrid of A and B.** Twice the surface; rejected.

#### Agent tools

##### Tools

All are named `review_relay_*`, act on the review the calling agent is connected to, and go through `watcher.request`:

| Tool | Request | Notes |
|---|---|---|
| `list_comments {path?, unresolved = true}` | `GET /v1/comments` | Returns threads as text (id, path:line, author, body) and `structuredContent` |
| `reply {commentId, body, path?, line?, endLine?}` | `POST /v1/comments/{id}/replies` | A reply moves the thread, as with the CLI. Without a location, the thread's own is used. `source:"agent"` and author `Agent` are forced |
| `add_comment {path, line, endLine?, body}` | `POST /v1/comments` | Zero-based lines, as in the messages |
| `resolve {commentId, resolved = true}` | `PUT /v1/comments/{id}/resolved` | The description says only when the user asks |
| `edit_comment {commentId, body}` | `PATCH /v1/comments/{id}` | Only the agent's own comments (`source:"agent"`); there is no CLI command for this today |

Rules for every tool:
- **After a restart:** each call first awaits `connections.ensureRestored()`. Otherwise a tool called right after a
  daemon restart, before the plugin's scan has finished, would be wrongly refused.
- **Refusals:** a caller not connected (`agents.get(id)` and `roots.get(root).agentId` must both match) or a subagent
  (`parentAgentId` set) gets `isError` and "Not connected to Review Relay; ask the user to run /review-relay".
- **One review per call:** a call's requests all go to the root the agent was connected to when the call began; if it is
  connected elsewhere by the next request, that request is refused, so a read and its write never span two reviews.
- **Inputs:** `commentId` must match a UUID before it enters a path. `source` is never an input.
- **Retries:** writes are not retried.
- **Left out:** delete, clear and the overall-comment write. They are the human's, in the pane.

##### Which agents get the tools

- **A. Connected agents only (recommended).**
  - The hook attaches the tools when `request.metadata.reviewRelay.connected` and `capabilities.tools` hold, and records
    that it did.
  - Unconnected agents get nothing, so they are left as they are: no reopen when the plugin loads, and no tools
    cluttering every agent's context.
  - **On `/review-relay`:** the plugin writes the metadata, then calls `reload()` only if the agent is idle and
    `backgroundWork.list()` is empty. Then it sends the start message. A reload keeps the conversation but kills the
    agent's background shells (spike 1 below), so an agent running a dev server or similar is not reloaded. Its tools
    come at the next natural reopen, and the messages name the command line meanwhile.
  - **During a turn:** connecting during a turn is rare. The start message then uses the CLI, as today, and the tools
    come at the next plugin reload or daemon restart.
  - **On `off`:** the tools go at the next reopen, and calls are refused meanwhile.
- **B. Every interactive top-level agent.** The tools are refused at call time when the agent isn't connected. This
  needs no reload on connect, but it reopens every agent once whenever the plugin loads or reloads. It also adds five
  tool schemas to every agent you run.

##### Messages

The start and notification messages say "answer with the `review_relay_*` tools if you have them; otherwise run …", and
keep the binary path and commands. They can't rely on a per-agent flag:
- a queued message is written before the session it lands in opens;
- the plugin forgets the flag when the daemon restarts.

So the messages name both ways, and the plugin doesn't track which one the agent has.

##### Risks

- A tool call may need permission, which would cancel the gain. Spike 2 measures it per provider.
- Claude reaches plugin tools over MCP, and the docs mention a minimum Claude Code version for external MCP.
- The plan's note F7 says adding an `agent.open.before` hook reopened every agent. The current docs say an unchanged
  session is left alone. Spike 2 checks this, since option A depends on it.

#### Binary download

##### Design

- **Pin: `server/pin.ts`.**
  - `PIN = { version: "0.12.0", assets: { "linux-amd64": "<sha256>", … all six } }`.
  - A script, `scripts/pin-review-relay.mjs <tag>`, fills it from `SHA256SUMS` and cross-checks it against the API
    digests.
- **Where it goes.** `<PASEO_HOME>/plugin-data/review-relay/bin/<version>/review-relay[.exe]`. A versioned directory
  means an upgrade never replaces a running binary.
- **Install steps:**
  1. Download to `bin/.tmp-<random>/`.
  2. Hash the archive while streaming, and compare it with the pin before reading it. A mismatch deletes the temporary
     directory and stops.
  3. Extract with `node:zlib` and a small reader for one tar entry (about 40 lines), so Windows needs no `tar`. Only an
     entry named `review-relay[.exe]` is accepted.
  4. Set the mode to 0755, then run `review-relay version` and require the pinned version.
  5. Rename the directory into place. The download has a deadline (5 min overall, 120 s per read) and each version run
     has 15 s; concurrent requests share one install promise.
- **Lookup order:**
  1. the `binaryPath` setting;
  2. the VS Code extension's binary, so VS Code and the agent share one version;
  3. the newest downloaded version at or above the minimum, so a pin bump never makes a working download unused;
  4. `PATH`. The rule that an old binary is an error stays. When the extension and the download differ in version, the
     popover shows both.
- **Consent.** Nothing downloads by itself.
  - The settings screen gets a button: "Download Review Relay 0.12.0 (3.4 MB from github.com/statiolake/review-relay)".
  - `/review-relay install` does the same.
  - When no binary is found, the error row says so and names both.
  - After a pin bump, the old download keeps working. The button and the popover then offer the new version, and nothing
    is fetched silently.
- **Errors**, each a chat row or popover line:
  - no build for this platform;
  - the download failed (with the URL and reason);
  - the checksum doesn't match ("nothing was installed");
  - the version check failed.
- **Clean-up.** Older version directories are listed in the popover, and a "Remove old versions" action deletes them by
  exact path.

##### Risks

- macOS may quarantine a downloaded binary. Files written by Node usually carry no quarantine flag, but this is
  untested: we have no Mac.
- The pin protects against a changed asset, not against a bad release. Bumping the pin is a reviewed PR.

#### Decisions (2026-12-17)

1. Tools go to connected agents only (option A).
2. A downloaded binary comes before `PATH` in the lookup.
3. The browser-tab viewer stays as the fallback for apps without `HtmlFrame`.

#### Ideas from DevHub

DevHub is Review Relay's own front-end for statiolake's DevHub (`devhub/` in RR; read: its README, `src/ui/frame.ts`,
`src/ui/review.ts`, `src/machine/protocol.ts`).
- **Its model differs from ours.**
  - The binary serves only the diff: files, views and marks.
  - Comments live in DevHub's storage as pending or sent.
  - "Send review" sends the pending comments and the overall comment as one message to an agent the person picks. The
    agent answers in its chat, never in the review.
- **We keep our model**, with threads answered in place, because that is what makes VS Code show the agent's replies.

Taken, since neither adds state to the plugin:
- **The theme.** DevHub hands its theme to the page at start (`Hello.theme`). The pane passes Paseo's colours and light
  or dark mode into the frame, so the viewer matches the app. This lives in the shim and the panel only.
- **The agent chip.** DevHub shows the agent a send goes to as a chip that opens it. The pane shows "Connected to
  <agent>": `review.viewer.page` also returns the root's connected agent (id and title), which `Connections` already
  keeps per root, and the event subscription repeats it when it changes. A press opens the agent's tab
  (`navigation.openAgent`), and with no agent connected it says to run `/review-relay` in one.

Not taken:
- **Pending and sent per thread, and a "Send review" step.** These would need new state, and auto and manual mode
  already cover sending.
- **Questions that skip the quiet time.** VS Code comments carry no question flag, and it would add a path to the
  sender.
- **Picking the agent inside the page.** `/review-relay` in the agent stays the one way to connect.
- **The narrow layout.** That's the page's own work, which we don't fork.
- **"Review this file".** Paseo gives a plugin no current editor file and cursor.
- **Comments on picked browser elements.**

### Order and spikes

Spikes come first. Each runs on the throwaway test daemon, never the live one: a test plugin with an `agent.open.before`
hook could reopen every open agent there.

1. **Tools spike (first; gates 0.2.0).** A test plugin attaches one tool through `agent.open.before`, in a test config
   with Paseo tools on (the end-to-end config turned them off until 0.2). The hook logs `request.capabilities.tools`.
   Checks, with a Claude agent in `default` and `bypassPermissions`:
   - whether the tool is delivered, and the name the agent sees;
   - whether a call asks for permission;
   - whether an unconnected agent is reopened when the plugin reloads;
   - registering the hook at once and after a delay, and whether the tools survive a plugin reload;
   - what `reload()` costs an idle agent: its conversation, the time, and its background shells. If it is disruptive,
     connect skips the reload and tools arrive at the next natural open, since the messages name both ways. OpenCode
     can't log in inside the test home, and credentials are not copied there, so it stays untested and Claude decides. A
     result against option A goes back to the user.
2. **Pane spike, headless half.** A Node script against a `--no-window` viewer the plugin starts on the test daemon:
   - fetch and inline the page;
   - send writes (`POST`, `PUT`, `DELETE`) with Node `fetch`;
   - read `/v1/events`;
   - measure the largest `/v1/view` answer against the 4 MB message limit.
3. **Pane spike, rendering half.** This needs the real app. First check whether the app can add the test daemon as a
   host. If it can't, ask the user before installing anything on the live daemon: a separate plugin id with no hooks,
   with 0.1.2 left alone. The phone check needs the user.

The results are in [facts.md](facts.md#tools-spike). Releases as planned then:

- **0.2.0:** the binary download, the agent tools, and the `body.error` fix. Both features are server-side and testable
  end to end.
- **0.3.0:** the viewer pane. It is the largest piece and depends on spike 1 in the real app.
- Agent tools go through the watcher. The pane goes through the viewer process the plugin already runs. Neither opens a
  port the app must reach.

Each release adds end-to-end checks. The end-to-end config turns Paseo tools on for 0.2, with every built-in group off,
as in the tools spike; plugin tools follow that switch.
- the tools reply and resolve, and refuse an unconnected agent;
- a download into the test home against a local file server with a matching and a wrong checksum;
- the pane's request RPC and event subscription;
- that a 2.1 MB `/v1/view` answer passes through the plugin RPC as well as the frame.

### Checks that guard the VS Code workflow

The end-to-end test already posts comments as `source:"human"` through the review server, as VS Code does, and checks
they reach the agent. 0.2 adds:
- A reply made with `review_relay_reply` appears in `GET /v1/comments` as an agent reply on that thread, which is what
  VS Code reads. It doesn't make the plugin send a new message, since its last comment is the agent's.
- With tools on, a comment posted afterwards still arrives in one batched message, and the message still names the
  command line.

0.3 adds:
- A comment written in the pane is `source:"human"`, and reaches the agent like one from VS Code.

### Built in 0.2.0

A bug found on the way: `watcher.ts` read `body.message` for the error detail, but the server sends `{"error": …}`
(`server.go:187`), so server error text was lost.

Built by two delegated agents in worktrees, each diff reviewed against the 0.2 design, then merged into
`review-relay-0.2`.

**Agent tools** as designed ([ADR 0017](adr/0017-agent-tools-for-connected-agents-only.md)): five `review_relay_*`
tools, attached in `agent.open.before` to interactive sessions with tools and stored Review Relay state;
`ensureRestored` before every check; writes always as the agent; reload on connect only when the agent is idle with no
background work. Known limitation: the idle check and the reload are two calls, so a turn the user starts between them
is interrupted; `reload()` in the 0.21.3 SDK has no only-if-idle option.

**Binary download** as designed ([ADR 0018](adr/0018-pinned-download-with-consent.md)), with these differences:
- The release archives are GNU tar (magic `ustar␠␠\0`), not POSIX ustar. The first reader accepted only POSIX and
  refused the real archive; its unit tests built POSIX archives by hand, so only the end-to-end run, which serves the
  real release, found it. The reader now accepts both, and a unit test builds its archive with `tar --format=gnu`.
- Each `<binary> version` run inside the installer has a 15 s deadline. The download has 5 min overall and 120 s per
  read, and a download that fails or times out is aborted.
- A `bin/<pin>` folder whose binary doesn't work is replaced by the next install; the design left it in place, which
  made every retry fail.
- The real-binary unit test (`watcher.integration.test.ts`) is now opt-in, `REVIEW_RELAY_INTEGRATION=1`; the end-to-end
  test covers the real binary.
- Deferred to the first pin bump, since all three need a second version to matter: the popover showing both versions
  when the extension and a download differ, offering the new version after a bump, and "Remove old versions". The button
  doesn't show the download size.

**Error text fix.** The watcher reads `body.error` from the server's error answers, falling back to `message`.

**The other five archives:** the installer, with a stub version run, verified and extracted the real 0.12.0 archives of
linux-arm64, darwin-amd64, darwin-arm64, windows-amd64 and windows-arm64 (the last two as `review-relay.exe`). Only the
linux-amd64 binary was executed. This was a scratch run, not a committed test.

**Test results, 2026-12-18, after the PR review fixes:** typecheck clean; 190 unit tests, 189 pass and 1 skipped (the
opt-in real-binary test); end-to-end 42 of 42, nothing left running. Two earlier end-to-end runs failed: one on the GNU
tar reader above, one in the test's archive step, most likely a race, now avoided (see [e2e.md](e2e.md), step 3).

**End-to-end checks added** (see [e2e.md](e2e.md)): after `off`, the agent still has the tools until it reopens, and a
call is refused; the start message and the batched message name the tools; in one turn the agent replies with
`review_relay_reply` (the reply lands as the agent's) and resolves a thread with `review_relay_resolve`, with no shell
call and no notification for either thread; a download with a wrong checksum installs nothing; the real pinned release
installs into the test home and runs.

## 0.3.0

Built and released 2026-12-18 as `review-relay-v0.3.0`. The four decisions (ADRs 0021 to 0023) are the recommended ones;
the user asked to proceed without choosing. Sources: the code at f74a802 (0.2.0), and the installed
`statiolake.vscode-review-relay-0.12.0` extension.

### The 0.3 plan

#### Goal

Two ways of sending comments, as in GitHub pull request reviews:

- **Immediate** (the default): each new or changed human comment goes to the agent at once.
- **Review**: comments are held until the user submits the review, which sends them all in one message.

The pill switches modes and sends. The quiet timer, its maximum wait, the 60-second retry tick and the timing settings
go.

#### Decisions (2026-12-18)

1. The mode is per connected agent and kept in its stored state, so a restart keeps it. Every connect starts in
   Immediate.
2. Submit sends and returns to Immediate. Switching from Review to Immediate is a submit.
3. A change to the overall comment alone sends nothing. It rides along with the next message, or with Submit. Measured
   in `vscode`: the overall comment box saves 250 ms after each pause in typing (`input` event, 250 ms debounce, `PUT
   /v1/overall`), so sending on each save would message the agent mid-sentence.
4. No retry timer. A failed send shows in the pill, whose button resends. In Immediate mode the next comment change also
   resends, because a failed send leaves its threads unsent.

#### Behaviour

- **Unsent** threads are the waiting threads not yet in a message (`decide().fresh`). The overall comment is unsent when
  it changed since the last message and is not blank (`decide().overallChanged`).
- **The overall hash** advances only when a message mentions the overall comment, or when the comment is blank or
  unchanged. Today the nothing-to-send branch of `runDecision` always advances it, which would mark an overall-only
  change as sent.
- **Immediate:** a `state` event that changes the comments hash, or any event while `needsResend` is set, runs the
  decision at once, on the root's chain. It sends when there is at least one unsent thread. A message still in the queue
  is replaced by one that also lists the new threads (the 0.1 merge, unchanged).
- **Review:** `state` events only update the cached document. Nothing is sent. The mode is cached per agent, so an event
  needs no agent read.
- **Submit** (pill, `/review-relay submit`): sends one message with the unsent threads and the overall comment if
  unsent. A held message whose threads still wait is replaced by it, so those go too (a queued one is replaced as in any
  merge). Threads already sent are not listed again, unlike 0.2's "Send now". The mode becomes Immediate in the same
  state write as the send, so a failed send keeps the old mode. With nothing unsent and nothing held still waiting, it
  says "Nothing waiting to send", drops a held message, and still returns to Immediate.
- **Start a review** (pill, `/review-relay review`): sets the mode to Review and writes a row: "Review started: comments
  are held until you submit." In Review already: a row says so. A message held after Stop is withdrawn and its threads
  count as unsent, so the user's next prompt can't release it during the review; they go with the submit.
- **After Stop:** unchanged. Paseo holds the queue; the plugin never releases it on its own. Submit, or in Immediate
  mode a new comment, withdraws the held message and sends one replacement.
- **Restart:** the restore runs the decision once. In Immediate mode it sends what arrived while the daemon was down; in
  Review mode nothing.
- **Failures:** one flag, `needsResend`, replaces `dueForRetry` at the places that set it: a failed delivery, a failed
  decision, a failed restore, a submit that could not start the watcher, a comment change that could not be read, and a
  message that may not have reached the queue (`currentState` finds a lost replacement or an unconfirmed message
  missing). A failed connect no longer marks the root's agent due (that covered the cancelled quiet timer): it runs that
  agent's decision at once, since the connect consumed the comments hash. A successful send or a decision with nothing
  to send clears it. The status reports it as `failed`; the pill reads `Review · failed` and its popover offers Retry
  (Submit review in Review mode), also when there is no document to count unsent threads from. Error rows stay at one
  per run of failures (`failing`). Submit is the retry: when the watcher is missing, it restores it first. In Immediate
  mode the next comment change also resends, because a failed send leaves its threads unsent.

#### Known limit

Review mode holds only the message. Review Relay has no drafts, so the comments are in the review at once, and an agent
that lists comments sees them before the submit.

A smaller fix, not planned: in Review mode, `review_relay_list_comments` could leave out the threads not yet submitted.
Offered to the user, not built.

### Changes

- `server/types.ts`: `StoredState.mode?: "immediate" | "review"` (absent is Immediate); `ConnectionsDeps.settings` and
  `Clock.setInterval`/`clearInterval` removed.
- `server/types.ts`: `PendingMessage.unconfirmed?: { mode? }`, written with the state before a send and cleared by one
  more write after it succeeds. A read that finds a marked message missing from the queue treats it as never sent: its
  threads and overall comment count as unsent again and the mode it replaced comes back. This covers a crash between the
  write and the send, and a failed send whose rollback write failed too, across restarts.
- `server/paseo-ports.ts`: the schema accepts `mode` and `pending.unconfirmed`.
- `server/decide.ts`: `unansweredMinutes` removed.
- `server/connections.ts`:
  - removed: `QuietTimer`, `armQuiet`, `cancelQuiet`, `retryTick`, `syncRetryInterval`, `RETRY_INTERVAL_MS`,
    `settingsChanged`, `previousMode`, `dueForRetry`;
  - `onWatcherState` calls `runDecision(agentId, false)` in Immediate mode;
  - `runDecision(agentId, sendAll)` checks the stored mode, not the settings;
  - `sendNow` becomes `submit(agentId)`; new `startReview(agentId)`;
  - `status` returns `mode`, `unsent`, `overallUnsent`, `failed`; `unansweredMinutes` removed. `waiting` stays the count
    of waiting threads.
- `shared/contracts.ts`: settings keep `binaryPath` only, at version 1. The live daemon stores
  `{"version":1,"values":{"binaryPath":"","mode":"auto","quietSeconds":0,"maxWaitSeconds":120}}` in
  `<PASEO_HOME>/plugin-settings/review-relay/review-relay.json`; the schema's Zod object drops unknown keys, but whether
  the daemon's store accepts that document is not read, so the e2e checks it; `review.send-now` becomes `review.submit`;
  new `review.start-review`; `ReviewStatus` as above.
- `client/command.ts`, `index.client.tsx`: `review` and `submit` replace `send`.
- `client/pill.tsx`, `client/pill-labels.ts`:
  - the label and button logic moves to `pill-labels.ts`; the pill cuts its label at about 18 characters (measured in
    the Paseo 0.21.6 web app);
  - labels: `Review · offline`, `Review · on hold`, `Review · failed`, `Review · N pending` (Review mode, N = threads
    not yet sent), `Review · N waiting` (Immediate);
  - popover: a two-way switch Immediate | Review; in Review mode "Submit review (N)", N as in the label; in Immediate
    mode "Send" when something is unsent or held, "Retry" when the last send failed or the review is offline;
    "Disconnect".
- `client/settings-screen.tsx`: the mode and timing fields go.
- `index.server.ts`: the settings subscription keeps only the binary path; the new RPCs.
- Docs: `README.md` (use, the sending and Stop paragraphs), `OVERVIEW.md`, the 0.2 plan's status line and its Rules
  paragraph (no more batching; the viewer pane moves to 0.4.0), and a 0.3.0 section in `dev/docs/plans/review-relay.md`
  (since split into this folder).
- Version 0.3.0 in `package.json` and `package-lock.json`.

### Tests

- Unit (`connections.test.ts`): replace the timer and mode tests with: Immediate sends on a change with no delay; an
  overall change alone sends nothing, then a thread's message says the overall comment changed; Review holds; Submit
  sends the unsent threads, returns to Immediate, and keeps the mode on failure; Submit with nothing waiting drops a
  held message; Submit restores a missing watcher; the mode survives a restore; connect resets it; a lost replacement
  sends its threads again; a failed restore reports `failed`, and Submit restores the watcher and sends.
  `decide.test.ts` loses the `unansweredMinutes` cases. `client/pill-labels.test.ts` has a table test for the labels and
  checks every label fits 18 characters for counts below 10.
- End-to-end (`e2e/run.mjs`), with the settings no longer setting a mode or times:
  - step 0: before the install, seed the test daemon's settings file with the 0.2 document above; the read must come
    back `ready` with the binary path;
  - step 1: submit before connecting, submit with nothing waiting;
  - step 2: a comment is sent within a few seconds; Review holds two comments, the status says Review and 2 unsent,
    Submit sends one message with both and the mode returns to Immediate; the tool checks run in Review mode instead of
    manual mode; merge and held-after-Stop as today, with Submit in place of Send now;
  - step 3: the comment before the archive is made in Review mode, so it is still waiting when B connects.
- UI smoke test (`e2e/ui.mjs`, about 2 minutes): 13 checks after the review, passed 13/13. Details in
  [e2e.md](e2e.md#ui-smoke-test-03). The screenshots showed the pill cutting labels longer than about 18 characters,
  hence the shorter labels.
