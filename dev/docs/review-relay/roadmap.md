# Review Relay: roadmap

Work that is designed or offered but not built. Each item names where its decision is recorded.

## 0.5.0: viewer pane — release follow-up

Built: the binary's own viewer page in an `HtmlFrame`, bridged over plugin RPC ([ADR
0019](adr/0019-viewer-pane-over-plugin-rpc.md)). Workspace and `/review-relay view [files]` panes, leased processes,
bounded recovery, informative errors, theme and the connected-agent chip are implemented ([ADR
0027](adr/0027-lease-pane-viewers-and-recover-the-frame.md)). Only the daemon talks to Review Relay ([ADR
0016](adr/0016-only-the-daemon-talks-to-review-relay.md)). The browser tab remains the desktop fallback.

Web rendering and input were automated with real keys, pointer and wheel actions; desktop passed the user's manual
check ([facts](facts.md#pane-spike)). The kept test is `plugins/review-relay/e2e/pane.mjs`, including a large response,
agent delivery and process-kill recovery ([e2e](e2e.md#viewer-pane-test-050)).

Left after release:

- Try the pane on iOS and Android, including its own startup/recovery errors, keyboard and scrolling. Phones are
  untested; there is no desktop browser fallback there.
- Investigate why React Query's `useQuery` stayed pending in a workspace panel only if a future panel needs it. The
  viewer does not rely on it: direct `useRpc` calls are bounded and keyed on their inputs.
- Unit-test the SSE half of `ViewerPane.events` (`followEvents`, `relaySse`: framing, bad JSON, following a
  restarted viewer). Only the e2e check "a comment added outside the pane shows up through events" covers it now.

## Deferred from 0.2.0

The binary download left these for the first pin bump, since all need a second version to matter ([ADR
0018](adr/0018-pinned-download-with-consent.md)):

- the popover showing both versions when the extension and a download differ;
- offering the new version after a bump, and fetching nothing silently;
- "Remove old versions", which deletes older version folders by exact path;
- the download size on the button.

## Later

- The full instructions added to the system prompt, if it turns out to be needed, with the reopen cost (F7) made clear
  ([ADR 0002](adr/0002-self-contained-messages.md)).
- paseo-vscode's dev-container mode, or a daemon on a different machine from the editor (out of scope since 0.1).

## Offered, not built

- In Review mode, `review_relay_list_comments` could leave out the threads not yet submitted, so an agent does not see
  them before the submit ([ADR 0021](adr/0021-immediate-and-review-modes.md)).
