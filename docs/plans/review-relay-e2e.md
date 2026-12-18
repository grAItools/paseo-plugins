# Review Relay: end-to-end tests without UI actions

Status: revision 4, approved by review round 3 (findings at the end). Built; extended for 0.2 (download and agent tools) and reworked for 0.3 (send modes, see the end).

## Goal

Test the review-relay plugin end to end without the user clicking or typing in the Paseo app. In scope:

- the commands (`/review-relay`, `review`, `submit`, `off`, `view`, an unknown argument);
- Immediate sending, Review mode and submit, merging;
- a daemon restart;
- an archived agent;
- a closed agent reopened by a message, which two manual attempts could not show.

The rendering of rows, the pill and the plugin names stays a manual glance. Since 0.3 the UI smoke test (at the end) checks the pill and the rows.

The script must never touch the user's Paseo daemon, agents, projects or reviews.

## Evidence

Each claim is marked **[measured]** (read from help text, type files or files on this machine, 2026-12-17) or **[assumed]** (to be checked by step 0 or the run).

- [measured] `paseo daemon run --home <path>` runs a local daemon in the foreground, and `paseo daemon stop --home <path>` stops the daemon of that home. Both are in the CLI bundled with the app (`/tmp/.mount_paseo*/resources/bin/paseo`, Paseo 0.21.5).
- [measured] The listen address is `daemon.listen` in `<home>/config.json`; the user's is `127.0.0.1:6767`. The same file has `daemon.relay.enabled`, `daemon.mcp.injectIntoAgents`, `pluginsEnabled` and `plugins.<id>`.
- [assumed] A fresh home with its own `config.json` (another port, relay off) starts a second daemon that doesn't conflict with the desktop-managed one. The pid file, sockets and database are per home: `~/.paseo/paseo.pid` and `paseo.db` are measured; nothing outside the home is known to be shared.
- [measured] `/run/user/1000/paseo-vscode-1000.sock` exists, per user and not per home. It belongs to paseo-vscode, so the test home installs only review-relay.
- [measured] `@getpaseo/client` 0.21.3 is in `node_modules` only as a dependency of `@getpaseo/plugin`, not declared by us. Its `./node` export has `createHostClient(connection, config)`, which returns a `DaemonClient`. Its `localCredential` transport option "reads the credential of the daemon on this machine listening on `listen`". `DaemonClientCore.invokePluginRpc(pluginId, method, input)` (`daemon-client-core.d.ts:1750`) calls a plugin RPC, and `fetchAgentTimeline` reads an agent's timeline.
- [assumed] How the local credential is found for a home other than `~/.paseo` (`<home>/local-credential` exists in the user's home).
- [measured] The plugin's binary lookup reads `$PASEO_HOME/plugin-data/paseo-vscode/extensions/extensions.json`, which the test home won't have. So the test sets the `binaryPath` setting to `~/.local/bin/review-relay` (0.12.0).
- [measured] Review Relay keeps review state under `$XDG_CONFIG_HOME/review-relay/workspaces/` and descriptors under `$TMPDIR`. An earlier delegated test damaged the user's review data because it did not redirect these.
- [measured] The review server accepts `POST /v1/comments` with `source: "human"`, which stands in for VS Code. The plugin's own integration test already uses this.
- [assumed] An agent in the test daemon can use the user's provider logins. Claude Code keeps its login in `~/.claude`, outside the Paseo home. opencode's home is inside the Paseo home (`~/.paseo/opencode-home`), so an in-house opencode agent probably has no login there. The provider is chosen in step 0.
- [measured] Agent creation takes an `env` record (`protocol/dist/messages.d.ts:2588`), and the daemon config has `agents.resumeOnStartup` (`:107`).
- [measured] The plugin restores its connections lazily, on the first RPC, subscription or hook (`index.server.ts`, design "Starting up lazily"): after a daemon restart nothing is watched until something calls it.
- [measured] The plugin's messages tell the agent to run the `review-relay` CLI (`server/messages.ts:24-40`, `:52-64`). The binary lookup reads `PASEO_HOME`, else `~/.paseo` (`server/binary.ts:41-44`).
- [measured] Before each send, the plugin writes the agent's `reviewRelay.pending` metadata (with the new `messageId`) and only then calls `send` (`server/connections.ts:774-779`).
- [measured] Paseo's message queue is the SQLite table `agent_message_queue_items` in `<home>/paseo.db`, readable with `node:sqlite` opened read-only (used this way on the live home, 2026-12-16).
- [measured] Agent records have `lastStatus` (e.g. `closed`), `archivedAt` and `resumeOnStartup`. The daemon log has "Agent resumed from persistence" with the agent id and the connection that caused it. On the live daemon, opening an agent's tab in the app resumed it, which spoiled both manual closed-agent attempts. A daemon with no app attached avoids that.

## Isolation

The test is a script, `plugins/review-relay/e2e/run.mjs`, run by hand and never in CI. It creates one temporary root `T` (`mkdtemp`) and puts everything in it:

- `T/home`: the Paseo home, with a `config.json` listening on `127.0.0.1:<free port>`, relay off, Paseo tools on with every built-in group off (0.2, for the plugin's tools), and only review-relay installed (from the working tree, through `paseo plugin install <dir> --home T/home`, or by writing `plugins.review-relay` in the config [assumed: which one works]);
- `T/tmp` and `T/config`: `TMPDIR` and `XDG_CONFIG_HOME`. The daemon gets them together with `PASEO_HOME=T/home`, and so does every test agent, through the `env` of its creation, so the plugin, the watcher, the viewer and an agent's own `review-relay` calls all use only these;
- `T/repo`: a git repository with one commit. This is the agents' working directory and the review root.

Rules the script follows:
- The user's daemon is never addressed: every CLI call has `--home T/home`, and every client connects to the test port.
- The plugin's messages tell agents to run the CLI, so an agent's environment must be proven before any plugin message reaches it: step 0 has the agent print `TMPDIR`, `XDG_CONFIG_HOME` and `PASEO_HOME` from its shell, and the run stops unless all three equal the test values. The script still checks delivery in the timeline and doesn't depend on the agent's replies.
- `agents.resumeOnStartup` is false in the test config, so starting the daemon resumes no agent.
- Cleanup, in `finally`, in this order:
  1. take a snapshot (below) of the daemon and its descendants, even if the daemon already exited;
  2. `paseo daemon stop --home T/home` (graceful), then `--force` with the same `--home` only if it didn't exit within 15 seconds, waiting 10 more;
  3. close every SDK client and subscription, and take another snapshot;
  4. wait up to 15 seconds for the snapshot set (the daemon included) to exit;
  5. for each pid still alive whose start time still matches the snapshot, send SIGTERM, wait up to 5 seconds, then SIGKILL. One pid at a time, never by name or pattern;
  6. recheck, then `rm -rf T` on that exact path, only if it is under `os.tmpdir()/rr-e2e-`. If anything still runs, keep `T`, print the pids, and fail. No `pkill`, no globs.
  Copying the logs before cleanup, on a failed or inconclusive run, can't skip it: each file is copied on its own and an error is only printed.
- The snapshot (cleanup steps 1 and 3): the daemon's own pid and start time, and its descendants from `/proc` (parent chain to the daemon pid, or a cwd or `PASEO_HOME` under `T`) as pid plus start time, and keep that set; after a stop, orphans are reparented, so the snapshot is what counts. Repeat the snapshot after each step, so short-lived viewers and watchers are known too. This catches `review-relay --no-window` viewers, whose command line doesn't contain `T`;
- One run at a time: a lock file in `os.tmpdir()`, held while it runs.

## Steps

0. **Spike, with a stop rule.** It tests every assumption the later steps rest on:
   - start the test daemon, connect with `createHostClient`, list agents (expect none);
   - install only review-relay (either mechanism; record which works);
   - write `binaryPath` and `mode` through the plugin's settings document (`settingsRpc(id).read/write` with its revision check, `plugin/dist/settings.d.ts:32-68`), and read them back;
   - create one agent with the test `env`, have it print the three variables, assert them, and assert the turn succeeded (not an authentication error in the timeline);
   - connect it, find the test review server from the descriptor under `T/tmp`, post one human comment there, and see the message arrive;
   - find what step 4 needs to order events: how the test daemon's log shows the plugin's metadata write and its send request for an agent (the live log shows `session: agent.metadata.update.request` with the agent id and `clientId: plugin:review-relay`; the send request is not yet seen), ideally with the `messageId`. If no send request can be identified, step 4 reports the closed-agent result as "inconclusive" rather than guess;
   - choose the provider: the cheapest that works in a fresh home. Claude Haiku at low effort if the in-house ones have no login.
   - If the daemon can't run beside the user's, or the client can't connect, stop and report: the plan falls back to layer 1 below on the live daemon, which needs the user's go-ahead.
   - Download (0.2): the daemon gets `REVIEW_RELAY_DOWNLOAD_BASE_URL` pointing at a `node:http` server on 127.0.0.1, which serves the pinned release archive for this platform, fetched from GitHub at the start of the run. First it serves a copy with one byte changed: `review.install` must fail on the checksum mismatch, name the local URL, and leave the plugin's bin folder empty. Then the real archive: `review.install` must install into `T/home/plugin-data/review-relay/bin/<pinned version>/`, and that binary must report the pinned version. If GitHub can't be reached, both checks are inconclusive.
1. **Commands.** In the test daemon, with agent A:
   - `review.usage` with "bogus": an "Unknown argument" row;
   - `review.send-now` before connecting: a "Not connected" row;
   - `review.disconnect` before connecting: "Not connected";
   - `review.connect`: a start message;
   - `review.send-now` with nothing waiting: "Nothing waiting to send";
   - `review.disconnect`: "Disconnected", and the agent's `reviewRelay` metadata cleared;
   - `review.viewer`: a URL on 127.0.0.1 that answers HTTP 200.
   - Agent tools (0.2): after `off`, A keeps the tools until it reopens (disconnect doesn't reload); a prompt to call `review_relay_list_comments` must get the not-connected refusal.
2. **Comments.** Reconnect A. Every wait polls state against a monotonic deadline; none expects an exact time.
   - Batching: post two human comments 4 seconds apart; expect exactly one message with both, no earlier than the quiet time after the second and before a deadline.
   - Merging: first make A busy, so that message stays queued: send A a prompt that runs `sleep 120` (a busy turn queues plugin messages, as measured live). Poll until the plugin's item is in A's queue, post a third comment, and assert one replacement message listing all three and exactly one queue item. Then interrupt A's turn.
   - Held after Stop: A at a permission prompt, a comment queued, then its turn cancelled, so Paseo holds the queue. After the quiet time nothing has been delivered and `review.status` says `held`. A new comment then delivers the held thread in exactly one message, with the new one. Held again, Send now delivers it in exactly one message, and nothing is held afterwards.
   - Agent tools (0.2): the start message names the `review_relay_*` tools, and the batched message names them as well as the command line. In manual mode, post two human comments, then send one prompt asking A to answer the first with `review_relay_reply` and resolve the second with `review_relay_resolve`: the reply must land in the review as A's (`author: "Agent"`, `source: "agent"`), the second thread must be resolved, A must use the tools and not the shell, and neither thread may send a notification.
   - "Send now" during the quiet time sends at once.
   - Manual mode, written through the settings document as in step 0: nothing is sent until `review.send-now`.
3. **Archived agent.** Post a comment, then archive A within the quiet time. Expect no message, no row and `archivedAt` unchanged. (Until 0.2 the comment came after the archive. One run then found the review gone, most likely a race: the plugin stops `review-relay attach` when no agent of the root is connected, and nothing holds the review in the test, where VS Code does in real use.) The thread waits: connect agent B and expect the start message to list it.
4. **Restart and the closed agent.** This step uses its own review, so earlier unanswered threads can't interfere: a second repository `T/repo2` and an agent C created there with the test `env`.
   - Baseline: connect C, wait for its start message to be delivered and its turn to end, and check through `review.status` that nothing waits. C is idle.
   - Stop the test daemon and start it again.
   - Wake the plugin: call `review.hello`, then poll `review.status` for C until it is connected and online with nothing waiting.
   - Read C without per-agent daemon calls: from its record (`T/home/agents/…`), `lastStatus` is `closed` and the `reviewRelay` metadata is there with no `pending`; from `T/home/paseo.db`, read-only, C's queue is empty. From here until the verdict, the script makes no per-agent call on C, so nothing but the plugin can resume it.
   - Control: an agent D, created in `T/repo2` and closed by the same restart, never connected. The script does the plugin's reads (`fetchAgent`, `listAgentQueue`) and a metadata write on D, four times, two seconds apart, and checks after each that D wasn't resumed.
   - Post one comment with a unique body. A read-only watcher polls C's queue rows in `paseo.db` every 50 ms, since a row is deleted once dispatched.
   - Pass needs all of: the plugin's metadata write for C, then "Agent resumed from persistence" for C, not earlier; D stayed closed; the resume within 1 second of the queue row's `enqueued_at` (the daemon loads the agent while it handles the send, so the two are logged within a millisecond of each other in either order and can't be ordered); the queue row's body has the unique text and its id equals the `messageId` of the delivered user message; C's turn after it ends without error.
   - Inconclusive: any of these links missing, a resume before the metadata write (an earlier plugin read reopened C), D resumed (a write alone reopens a closed agent, so the cause can't be told), the queue unreadable, or a delivered message without a `messageId`. Fail: no resume of C after the comment.
5. **Report.** Each step prints pass or fail with the evidence, such as row texts, timestamps and log lines. The run saves the daemon log under `T`, and copies it to the scratch directory before cleanup when a step fails.

## Not covered

- How rows and the names are drawn beyond the UI smoke test's checks: a manual glance after a release.
- The client side of the slash command, which maps the typed text to an RPC. A unit test that runs `index.client.tsx` with a fake client covers that, separately from this script.
- paseo-vscode and VS Code themselves.

## Cost

Steps 1 to 4 create three agents (A, B, and C for the restart) and a few turns: each delivered message starts one, and step 4's clean baseline adds a start turn and a notification turn. Using a cheap model with short prompts, and telling agents to answer in one line, keeps each turn small.

## What the runs measured

Built as `plugins/review-relay/e2e/lib.mjs` and `run.mjs`, run on 2026-12-17 with Claude Haiku 5.5 agents. Facts the runs settled:
- Step 0 holds: a second daemon runs from `paseo daemon run --home` beside the desktop one, and `createHostClient` connects to its port without a credential. `paseo plugin install <dir> --home` installs the working tree. The settings RPCs are `settings.review-relay.read` and `write`, and an agent's shell gets the variables from its creation `env`. The user's daemon answered throughout every run, and cleanup left no process.
- The config key is `agents.resumeOnStartup`; `daemon.resumeOnStartup` is rejected.
- The daemon log records the plugin's metadata writes, but not its sends. "Agent resumed from persistence" has the agent and the client, but no request id. A queue row is deleted once dispatched, so the script polls `paseo.db` read-only every 50 ms to see it.
- That leaves the cause of a resume ambiguous: the closed agent was resumed after the plugin's metadata write and at the same millisecond the message was queued. Step 4 now has a control agent D, closed like C, that gets the plugin's reads and a metadata write but no message. D stayed closed, so **a message from the plugin reopens a closed agent, and its reads and metadata writes do not**. This settles the case the manual tests could not see.
- A long `sleep` did not keep a Claude turn open, so the merge test holds the agent at a permission prompt and then denies it.
- **Cancelling a turn holds the agent's queue:** Paseo keeps queued messages, the plugin's included, undelivered while the agent is idle, until the next message to it. Fixed in review-relay 0.1.2 (see [review-relay.md](review-relay.md#012)); step 2 now covers it: the hold survives the plugin's timers, and a new comment or Send now delivers the held thread once.
- Deviations from the plan: the quiet time is 8 seconds (the logic is the same as 30); step 4 adds the control agent D, so four agents in all.

## Review log

Round 1, In-house Senior Engineer (Kimi K3.1 Pro), 2026-12-17: changes requested. Each finding was checked against the source and accepted.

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

Round 3, same reviewer: approved, no blocking findings. Applied: step 0 finds how the log shows the plugin's send request, or step 4 reports "inconclusive"; the cleanup snapshot comes before the stop and includes the daemon's own pid; the cost counts three agents.

### Implementation review

Round 1, In-house Senior Engineer (Kimi K3.1 Pro), on `e2e/lib.mjs` and `e2e/run.mjs`: nine findings, changes requested. All applied but one: a strict "queued before resumed" order, which the measurements rule out (the two are logged within a millisecond of each other, in either order). The control agent D answers the same question instead.

Round 2, In-house Engineer (GLM-5.3, high effort; the first reviewer's server was down): approved. It judged the relaxed step 4 criteria the stronger test, and found the safety rules held. Applied:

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

## Changes for 0.3

0.3 replaced the quiet timer and manual mode with Immediate and Review modes ([review-relay-0.3.md](review-relay-0.3.md)). Steps 0 to 3 above describe 0.2 (step 4 stands); the run now checks instead:
- step 0: a 0.2 settings document (with `mode`, `quietSeconds`, `maxWaitSeconds`) seeded before the install still reads `ready`;
- step 1: `review.submit` before connecting and with nothing waiting;
- step 2: a comment is sent within 5 seconds; an overall change alone sends nothing and the next comment's message mentions it; Review mode holds two comments, and the submit sends one message with both and returns to Immediate; the tool checks run in Review mode, and the empty submit after them sends nothing; merge and held-after-Stop as before, with `review.submit` in place of Send now. Batching, "Send now during the quiet time" and manual mode are gone;
- step 3: the comment before the archive is made in Review mode.

## UI smoke test (0.3)

`plugins/review-relay/e2e/ui.mjs` is a UI smoke test, about 2 minutes, run from the repo root with
`nice node plugins/review-relay/e2e/ui.mjs`. It reuses the e2e harness (`e2e/lib.mjs`): a throwaway Paseo daemon with
its own home and port, with `features.webUi.enabled` in its `config.json`, so the real Paseo web app is served from
the daemon's own address. One Claude Haiku agent is connected.

It drives that app in headless Firefox over WebDriver BiDi (`e2e/browser.mjs`: Firefox's own `--remote-debugging-port`,
the `ws` package already in `node_modules`, no browser download, no Playwright). Its 13 checks, in order:

- the connect RPC succeeds;
- the app asks to allow the plugin, and the test allows it;
- the pill shows `Review · 0 waiting` and its label isn't cut;
- the plugin's chat rows render;
- the popover opens with the Immediate | Review switch and no send button;
- pressing Review gives `Review · 0 pending` and the server reports Review mode, and that label isn't cut;
- a comment posted then is held (`Review · 1 pending`, "Submit review (1)", nothing sent);
- Submit review sends it and returns to Immediate;
- pressing Immediate with a held comment submits it;
- Disconnect removes the pill.

It passed 13/13. It needs Firefox on `PATH` beyond what `run.mjs` needs. It shares `run.mjs`'s lock, so the two never
run at once. On failure it keeps the test folder with screenshots in its `ui/` subfolder. Exit codes: 0 all passed,
1 a failure or a process left running, 3 another run active.

The harness now picks the Paseo app mount that is actually running (after an app update the old mount can linger), and
finds the CLI before creating its temp folder.
