# grAItools Review Relay

A [Paseo](https://paseo.sh) plugin that connects an agent to a [Review
Relay](https://github.com/statiolake/review-relay)
review. You write comment threads in the middle of the code, in VS Code or in the Review Relay viewer; the agent is
told about them, answers in the same threads, and you see the answers in place. Requires Paseo 0.21.6 or later and
Review Relay 0.11.0 or later.

Paseo offers an update for every commit in the repository, even one that changes nothing here. To stay on tagged
releases, install and update with `--ref`; see the [repository README](../../README.md#install).

## Where you review

Every front end joins the same review of the workspace's git root, so you can mix them:

- **Agent chat:** `/review-relay` connects the agent, and `/review-relay review`, `submit`, `off` and `view` control
  it (see [Use](#use)). A pill above the composer shows the state.
- **Review pane:** **Review** in the workspace's **+** or Ctrl+T tab menu, or `/review-relay view [files]`, opens the
  Review Relay viewer as a tab beside the agent. It shows the branch's changes, or every file with `files`, with the
  comment threads.
- **VS Code:** in the VS Code tab of the [paseo-vscode](https://github.com/BrandonGillis/paseo-vscode) plugin, the
  Review Relay extension shows the threads in the editor. Install the extension's VSIX from [Review Relay's GitHub
  releases](https://github.com/statiolake/review-relay/releases), in the same version as the binary: copy it to the
  daemon machine and use **Install from VSIX…** in the Extensions view's **…** menu. Open VSX has only 0.4.3, which
  keeps a review of its own. This plugin then uses the extension's binary (see [Setup](#setup)).

## Use

- `/review-relay` in an agent connects it to the review of its working directory (the git top level). One agent is
  connected to a review at a time: connecting another moves the review to it.
- `/review-relay review` starts a review: comments are held until you submit it. `/review-relay submit` sends them
  and returns to Immediate mode. `/review-relay off` disconnects. `/review-relay install` downloads the pinned Review
  Relay release (see Setup).
- `/review-relay view` opens the review as a workspace pane, showing everything the branch changes, uncommitted work
  included. A line above it names what is compared, target first: `origin/main ← my-branch`, then the commits and
  uncommitted changes since the commit where the two meet. The target is the default branch of the `upstream` or
  `origin` remote as last fetched, else local `main` or `master`. `/review-relay view files` shows every file instead.
- **Choose commits** in the pane shows a part of the branch: only the uncommitted changes, everything from a commit up
  to now (press the commit), or only older commits (press the oldest, then the newest; press one twice for just that
  one). Older commits are read-only and without comments, because comments belong to lines of the current files.
  Changing the choice reloads the pane, so submit any comment you are writing first. **Show all changes** goes back.
- You can also choose **Review** from the workspace's **+** or Ctrl+T tab menu. The pane follows Paseo's light or dark
  theme and shows the connected agent; press that chip to open the agent where the app supports it. An empty chip tells
  you to run `/review-relay` in one.
- The pane renews its viewer while open and reloads itself after a viewer failure, or you can press **Retry**. Its error
  text names the failed startup, repository, asset layout or RPC step. On desktop, **Open in browser tab** is the
  fallback, including on apps without `HtmlFrame`. Phones have no browser fallback, and phone rendering and input are
  untested.
- A pill above the composer shows `Review · N waiting` (Immediate mode), `Review · N pending` (Review mode, N =
  threads not yet sent), `Review · offline`, `Review · on hold` or `Review · failed`. Its popover shows the root, the
  binary and its version, the daemon's `TMPDIR`, and has an Immediate | Review switch, "Submit review" (or "Send"
  when something is unsent or a message is held, "Retry" when a send failed or the review is offline) and "Disconnect".
- Short rows in the agent's chat answer the commands: connected, disconnected, installed, review started, already
  reviewing, review submitted, nothing waiting, not connected, an unknown argument, and errors. A submit in Immediate
  mode that sends writes none: the message is the answer.
- Archiving an agent disconnects it. The plugin forgets it and writes nothing to it; its waiting threads stay in the
  review and go to the next agent you connect.

A thread waits for an answer when it is not resolved and its last comment is from a human. There are two modes, as in
GitHub pull request reviews:

- **Immediate** (each connect starts here): each new or changed human comment is sent to the agent at once.
- **Review**: comments are held. Submitting the review sends one message with every thread not yet sent, then returns
  to Immediate. Switching to Immediate in the pill submits too.

Messages are queued, so they never interrupt a running turn; a message still in the queue is replaced by one that
also lists the newer threads. A change to the overall comment alone sends nothing, since the editors save it while
you type; the next message, or a submit, says it changed. Review Relay has no drafts: held comments are already in the
review, and an agent that lists comments sees them. A failed send is not retried on a timer: the pill shows
`failed` and its Retry (Submit review in Review mode) resends; in Immediate mode the next comment does too.

Stopping the agent's turn makes Paseo hold its queue, the plugin's message included, until the agent's next message.
The plugin never releases the hold on its own. A submit, or in Immediate mode a new comment, sends one message with
the held threads still waiting and any new ones; when nothing is waiting any more, a submit drops the held message.
Starting a review takes a held message back, so its threads go with the submit.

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
3. the newest version this plugin itself downloaded, under `<PASEO_HOME>/plugin-data/review-relay/bin/`, skipping
   versions below 0.11.0;
4. `review-relay` on the daemon's `PATH`.

The first of these that runs is used. If it is older than 0.11.0, the plugin refuses it rather than try the next one,
which would mix versions. Each time `review-relay attach` restarts, the plugin looks for the binary again, so a
running attach keeps its binary until it exits: after updating Review Relay, reload the plugin to switch at once.

The plugin's settings show these four places under "Binary lookup", what each one holds on the daemon machine, and
which binary the plugin uses, so you can see whether you need the download at all. Opening the settings runs
`review-relay version` on the binaries in each place, up to the first one that answers, as the lookup does.

When no binary is found, `/review-relay install` in an agent or the button in the plugin's settings downloads the
unmodified `review-relay` from [Review Relay's GitHub releases](https://github.com/statiolake/review-relay) into the
folder above. The archive is checked against the SHA-256 hash pinned in the plugin, and the binary must report the
pinned version; a mismatch installs nothing. Nothing downloads without that command or button. Older downloads stay on
disk and remain eligible in the lookup.

Agents need permission to run that binary: an agent that asks for each command stops at a
permission prompt, and the queued message waits behind it. Allow the binary in the agent's permission rules.

The daemon, code-server and the agents must agree on `TMPDIR`, where Review Relay keeps the descriptors that let them
find the same review. The popover shows the daemon's value.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| Binary path | empty | An explicit path to `review-relay` |

Below it, "Binary lookup" shows the binary the plugin uses and whether a download is needed; "Check again" runs the
lookup again, and "Show" lists the four places and what each holds.

The send mode is chosen per agent in the pill, not here. 0.2's mode and timing settings are ignored.

## What it touches

For each connected root it runs `review-relay attach` on the daemon machine and reads the review through it. It stores
the threads it has already sent, and the agent's send mode, in the agent's metadata in Paseo (`reviewRelay`). Agent
writes go only through a connected agent's `review_relay_*` tools, as that agent. The pane writes the comments you type
there as human comments. The plugin sends nothing elsewhere.
Archived agents and workspaces are never written to. The pane starts a `review-relay --no-window` viewer per root and
view, listening on 127.0.0.1 only. It stops when no pane lease or desktop browser hold remains; renewals are 30 seconds
apart and a lease expires after 90 seconds without one.

## Develop

```bash
npm run typecheck
npm test
```

`REVIEW_RELAY_DOWNLOAD_BASE_URL` (optional) replaces the GitHub releases base URL the plugin downloads from; the
end-to-end test sets it to a local server. `node scripts/pin-review-relay.mjs v<version>` regenerates
`server/pin.ts` from the release's `SHA256SUMS`, cross-checked against the GitHub release API's digests.

The test that starts the real binary is opt-in (`REVIEW_RELAY_INTEGRATION=1 npm test`). It runs the binary in
`REVIEW_RELAY_BINARY` when set, otherwise it downloads the pinned release into a temporary folder. It runs it with
temporary `TMPDIR`, `XDG_CONFIG_HOME` and `HOME` so it never touches real reviews. The design, its decision records
and its reviews are in [dev/docs/review-relay/](../../dev/docs/review-relay/README.md).

### End-to-end test

From `plugins/review-relay`:

```bash
nice node e2e/run.mjs
```

It starts a second Paseo daemon with its own home, port, `TMPDIR` and `XDG_CONFIG_HOME` under a temporary
folder, installs this working tree there, and drives the plugin and four Claude Haiku agents through its
RPCs: the 0.2 settings document, the download from a local server (a wrong checksum, then the real release), the
commands, Immediate sending, the overall comment, Review mode and submit, the agent tools (reply and resolve), a merge
into a queued message, a message held after Stop, an archived agent, and a closed agent after a restart. Your own
daemon, agents and reviews are not touched. It needs the
Paseo desktop app running (for its CLI), `~/.local/bin/review-relay`, a Claude login and access to GitHub (for the
release archive), and takes 4 to 6
minutes. Run it by hand, not in CI: before each release, and after each Paseo update.

Exit codes: 0 all passed, 1 a failure or a process left running, 2 only inconclusive checks, 3 another
run is active. On 1 or 2 the logs are kept in `$TMPDIR/rr-e2e-logs-<time>`. Plan and pass criteria:
[dev/docs/review-relay/e2e.md](../../dev/docs/review-relay/e2e.md).

The UI smoke test drives the real Paseo web app in headless Firefox, about 2 minutes. Run it from the repository root:

```bash
nice node plugins/review-relay/e2e/ui.mjs
```

The same harness serves the app from the test daemon (`features.webUi.enabled`); `e2e/browser.mjs` drives it over
WebDriver BiDi, with no browser download. With one Haiku agent connected, it checks that the plugin is allowed, the
pill shows and its label isn't cut, the popover's switch puts the agent in Review mode, the chat rows render, a
comment is held and counted, Submit review sends it and returns to Immediate, pressing Immediate submits a held comment
too, Disconnect removes the pill, and the settings page shows the binary lookup. It also needs Firefox on `PATH`. Run
it with `run.mjs`, whose lock it shares. On failure it keeps the test folder, with screenshots in `ui/`;
`REVIEW_RELAY_UI_SHOTS=<folder>` keeps them there even when it passes. Exit codes as above, without 2.

The viewer pane test uses the same isolated daemon, app and browser harness:

```bash
nice node plugins/review-relay/e2e/pane.mjs
```

Its 25 checks cover opening the panel, rendering and theme, the compared branches, the commit picker, the agent chip and
navigation, reopening with the slash command, killing the viewer process and recovering, keyboard and wheel actions,
comments written and received through events, delivery to the connected agent, and a sharded 20,000-line response
through both the RPC bridge and frame. Input uses real keys and wheel actions where headless Firefox delivers them,
otherwise synthetic events proven by their effect; each result names the path used. It needs one Claude Haiku agent. It
shares the other tests' lock and isolation rules; screenshots go to `pane/`, failure logs to `console.log`. Run
`run.mjs`, `ui.mjs` and `pane.mjs` separately before release; none runs in CI. See
[dev/docs/review-relay/e2e.md](../../dev/docs/review-relay/e2e.md#viewer-pane-test-050).
