# Review Relay: development documents

What the plugin does for its users is in [its README](../../../plugins/review-relay/README.md) and
[OVERVIEW](../../../plugins/review-relay/OVERVIEW.md); what changed in each version is in [its
changelog](../../../plugins/review-relay/CHANGELOG.md).

- [design.md](design.md): how the plugin works now: stored state, restore, the binary, watchers, sending, connecting,
  messages, agent tools, client, RPCs, files and known limits.
- [facts.md](facts.md): what was read or measured about Paseo and Review Relay, F1 to F9 and later, with dates.
- [e2e.md](e2e.md): the end-to-end test and the UI smoke test: isolation, steps, pass criteria and what the runs
  measured.
- [roadmap.md](roadmap.md): designed or offered work not built yet, and release follow-up checks.
- [history.md](history.md): what each version planned, tested and changed from its plan.
- [reviews.md](reviews.md): the review logs of the plans and the code.

## Decision records

- [0001](adr/0001-one-attach-watcher-per-root.md)
  **Accepted.** Watch each review through one `review-relay attach` child per root.
- [0002](adr/0002-self-contained-messages.md)
  **Accepted.** Tell agents through self-contained queued messages, not the system prompt.
- [0003](adr/0003-state-in-agent-metadata.md)
  **Accepted.** Store each connection's state in the agent's metadata, before each send.
- [0004](adr/0004-restore-lazily.md)
  **Accepted.** Restore connections lazily, from the first call or hook.
- [0005](adr/0005-one-chain-per-root.md)
  **Accepted.** Run each root's work in order on one promise chain.
- [0006](adr/0006-replace-a-queued-message.md)
  **Accepted.** Replace a queued message: send the new one, then withdraw the old.
- [0007](adr/0007-forget-archived-agents.md)
  **Accepted.** Only forget archived agents, never write to them.
- [0008](adr/0008-one-agent-per-root.md)
  **Accepted.** Connect one agent per root, and hand over only after the start message.
- [0009](adr/0009-batch-with-a-quiet-timer.md)
  **Superseded by 0021 and 0023.** Batch comments with a quiet timer, with a manual mode and a retry tick.
- [0010](adr/0010-no-automatic-resend.md)
  **Accepted.** Do not resend a delivered message automatically.
- [0011](adr/0011-one-slash-command-answered-with-rows.md)
  **Accepted.** One `/review-relay` command, answered with chat rows.
- [0012](adr/0012-look-up-the-binary-on-every-use.md)
  **Accepted.** Look up the binary on every connect and send, and refuse old versions.
- [0013](adr/0013-display-name.md)
  **Accepted.** Show the plugin as "grAItools Review Relay", keep the ID.
- [0014](adr/0014-end-to-end-tests-on-a-throwaway-daemon.md)
  **Accepted.** Test end to end on a throwaway Paseo daemon, by hand.
- [0015](adr/0015-never-release-a-held-queue.md)
  **Accepted.** Never release a held queue, and withdraw a held message before replacing it.
- [0016](adr/0016-only-the-daemon-talks-to-review-relay.md)
  **Accepted.** Keep the VS Code workflow, and let only the daemon's machine talk to Review Relay.
- [0017](adr/0017-agent-tools-for-connected-agents-only.md)
  **Accepted.** Give the agent tools to connected agents only.
- [0018](adr/0018-pinned-download-with-consent.md)
  **Accepted.** Download a pinned Review Relay release, only when the user asks.
- [0019](adr/0019-viewer-pane-over-plugin-rpc.md)
  **Accepted.** Show the viewer in a pane: the binary's own page in an `HtmlFrame`, bridged over plugin RPC.
- [0020](adr/0020-keep-threads-answered-in-place.md)
  **Accepted.** Keep threads answered in place; take only stateless ideas from DevHub.
- [0021](adr/0021-immediate-and-review-modes.md)
  **Accepted.** Send each comment at once, or hold them for a review, per agent.
- [0022](adr/0022-overall-comment-rides-along.md)
  **Accepted.** A change to the overall comment alone sends nothing.
- [0023](adr/0023-no-retry-timer.md)
  **Accepted.** No retry timer: a failed send shows in the pill and is resent on demand.
- [0024](adr/0024-mark-messages-unconfirmed-until-sent.md)
  **Accepted.** Store an unconfirmed mark with each message until its send succeeds.
- [0025](adr/0025-ui-smoke-test-in-headless-firefox.md)
  **Accepted.** Smoke-test the UI in headless Firefox over WebDriver BiDi.
- [0026](adr/0026-show-the-binary-lookup-in-the-settings.md)
  **Accepted.** Show the binary lookup in the settings.
- [0027](adr/0027-lease-pane-viewers-and-recover-the-frame.md)
  **Accepted.** Lease pane viewers and recover the frame once after a failure burst.
- [0028](adr/0028-comparison-rides-on-the-file-list.md)
  **Accepted.** Name the compared branches above the pane, read with each file list.
- [0029](adr/0029-review-a-part-of-the-branch.md)
  **Accepted.** Review a part of the branch by overriding the diff per request; older commits are read-only.
