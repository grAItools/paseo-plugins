# grAItools Review Relay

A [Paseo](https://paseo.sh) plugin that connects an agent to a [Review Relay](https://github.com/statiolake/review-relay)
review. You write comment threads in the middle of the code, in VS Code or in the Review Relay viewer; the agent is
told about them, answers in the same threads, and you see the answers in place. Requires Paseo 0.21.3 or later and
Review Relay 0.11.0 or later.

## Use

- `/review-relay` in an agent connects it to the review of its working directory (the git top level). One agent is
  connected to a review at a time: connecting another moves the review to it.
- `/review-relay send` sends every waiting thread now. `/review-relay off` disconnects. `/review-relay install`
  downloads the pinned Review Relay release (see Setup) with your consent; nothing is downloaded any other way.
- `/review-relay view` opens the review's web viewer in a Paseo browser tab of the workspace, showing everything the
  branch changes, uncommitted work included. `/review-relay view files` shows every file instead. Browser tabs need
  the desktop app.
- A pill above the composer shows `Review · N waiting`, `Review · offline`, `Review · held after Stop`, or
  `Review · no answer for N min`. Its popover shows the root, the binary and its version, the daemon's `TMPDIR`, and
  has "Send now" and "Disconnect".
- Short rows in the agent's chat answer each command: connected, disconnected, nothing waiting, not connected, an
  unknown argument, and errors.
- Archiving an agent disconnects it. The plugin forgets it and writes nothing to it; its waiting threads stay in the
  review and go to the next agent you connect.

A thread waits for an answer when it is not resolved and its last comment is from a human. After a change to the
comments, the plugin waits until there have been none for 30 seconds (at most 2 minutes from the first), then queues
one message to the agent listing the new waiting threads. Messages are queued, so they never interrupt a running turn;
a message still in the queue is replaced by one that also lists the newer threads. In manual mode, only "Send now"
sends.

Stopping the agent's turn makes Paseo hold its queue, the plugin's message included, until the agent's next message.
The plugin respects that: its timers never release the hold. "Send now", or a new comment, sends one message with
the held threads still waiting and any new ones; when nothing is waiting any more, "Send now" drops the held message.

The agent answers with the `review-relay` command line, whose exact path every message quotes.

Agent tools: a connected agent whose session can carry plugin tools also gets `review_relay_list_comments`,
`review_relay_reply`, `review_relay_add_comment`, `review_relay_resolve` and `review_relay_edit_comment`. They read
and write the same review through the plugin's connection, so the agent needs no shell access and no permission
rule for the binary. The messages name both ways of answering, since a session that opened before the connect keeps
the command line until its next reopen.

## Setup

The plugin looks for the `review-relay` binary in this order:

1. the path in the plugin's settings;
2. the Review Relay VS Code extension installed by paseo-vscode (`statiolake.vscode-review-relay`), whose binary is
   under `bin/<os>-<arch>/`;
3. the newest version this plugin itself downloaded, under `<PASEO_HOME>/plugin-data/review-relay/bin/`;
4. `review-relay` on the daemon's `PATH`.

The first of these that runs is used. If it is older than 0.11.0, the plugin refuses it rather than try the next one,
which would mix versions. Each time `review-relay attach` restarts, the plugin looks for the binary again, so a
running attach keeps its binary until it exits: after updating Review Relay, reload the plugin to switch at once.

When no binary is found, you can download one: `/review-relay install` in an agent, or the button in the plugin's
settings, downloads the unmodified `review-relay` from
[Review Relay's GitHub releases](https://github.com/statiolake/review-relay) into the plugin's data folder above. The
plugin pins one release and its SHA-256 hashes in its own source, streams the archive through the hash before reading
it, refuses it on a mismatch ("nothing was installed") and requires the binary to report the pinned version. Nothing
is downloaded without that command or button; declining leaves the plugin working with the binary you already have.
A newer download does not replace an older one: both stay, and the lookup above takes the newest, so a plugin update
that bumps the pin never makes a working download unused.

Agents need permission to run that binary: an agent that asks for each command stops at a
permission prompt, and the queued message waits behind it. Allow the binary in the agent's permission rules.

The daemon, code-server and the agents must agree on `TMPDIR`, where Review Relay keeps the descriptors that let them
find the same review. The popover shows the daemon's value.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| Binary path | empty | An explicit path to `review-relay` |
| Mode | auto | `manual`: only "Send now" sends |
| Quiet seconds | 30 | Time without changes before a message is sent, 0 to 600. 0 sends each change at once |
| Max wait seconds | 120 | Longest wait from the first change |

## What it touches

For each connected root it runs `review-relay attach` on the daemon machine and reads the review through it. It stores
the threads it has already sent in the agent's metadata in Paseo (`reviewRelay`). It writes nothing to the review
itself and sends nothing elsewhere. Archived agents and workspaces are never written to. `/review-relay view` starts a
`review-relay --no-window` viewer per root and view, listening on 127.0.0.1 only; viewers run until the plugin stops.

## Develop

```bash
npm run typecheck
npm test
```

`REVIEW_RELAY_DOWNLOAD_BASE_URL` (optional) replaces the GitHub releases base URL the plugin downloads from; the
end-to-end test sets it to a local server. `node scripts/pin-review-relay.mjs v<version>` regenerates
`server/pin.ts` from the release's `SHA256SUMS`, cross-checked against the GitHub release API's digests.

The test that starts the real binary is opt-in (`REVIEW_RELAY_INTEGRATION=1 npm test`) and runs it with
temporary `TMPDIR` and `XDG_CONFIG_HOME` so it never touches real reviews. The design and its reviews are in
[docs/plans/review-relay.md](../../docs/plans/review-relay.md).

### End-to-end test

```bash
nice node e2e/run.mjs
```

It starts a second Paseo daemon with its own home, port, `TMPDIR` and `XDG_CONFIG_HOME` under a temporary
folder, installs this working tree there, and drives the plugin and four Claude Haiku agents through its
RPCs: the commands, batching, a merge into a queued message, a message held after Stop, Send now, manual mode,
an archived agent, and a closed agent after a restart. Your own daemon, agents and reviews are not touched. It needs the
Paseo desktop app running (for its CLI), `~/.local/bin/review-relay` and a Claude login, and takes 4 to 6
6 minutes. Run it by hand, not in CI: before each release, and after each Paseo update.

Exit codes: 0 all passed, 1 a failure or a process left running, 2 only inconclusive checks, 3 another
run is active. On 1 or 2 the logs are kept in `$TMPDIR/rr-e2e-logs-<time>`. Plan and pass criteria:
[docs/plans/review-relay-e2e.md](../../docs/plans/review-relay-e2e.md).
