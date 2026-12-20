# 0027. Lease pane viewers and recover the frame once after a failure burst

- Status: Accepted
- Date: 2026-12-20

## Context

The first pane implementation kept every viewer until the plugin stopped. That is necessary for a browser tab, which
has no resident plugin component, but not for a workspace pane. A sleeping phone could also leave its frame behind
while the pane and its viewer's lease expired. The recovery must not turn the viewer's polling into a flood of
concurrent page loads.

The SDK's `PluginTheme` exposes colours but no light/dark appearance. Review Relay's embedded viewer has no documented
`Hello.theme` colour hook.

## Decision

- `review.viewer.page` takes a pane-generated `leaseId` and acquires or renews a 90-second hold. A separate
  `review.viewer.lease` RPC renews it every 30 seconds and releases it on unmount. Expiry and release stop a process
  only when no other pane lease and no browser hold remains.
- A renewal extends only a live process and answers `running: false` when it is gone. A `/v1` request also fails rather
  than starting or holding a replacement. Either failure makes the panel call `page` again and replace the frame.
  One attempt covers a burst of failures; a successful bridged request rearms recovery for a later burst. Failed
  recovery becomes the pane's visible error state, with Retry, never an automatic loop.
- `review.viewer` keeps its browser hold until plugin shutdown. It accepts `workspaceId` as well as `agentId`, so an
  unconnected workspace pane can offer the desktop browser fallback too. Startup and asset-layout failures also get
  a Retry button and, where `navigation.openBrowser` exists, that fallback.
- The page call returns the root's connected agent id and title. Connection changes emit an `agent` subscription
  event. The chip uses `navigation.openAgent` when available; with no agent it names `/review-relay` as the way to
  connect.
- The host sends its colours with the frame handshake and after theme changes. The panel infers light/dark from the
  luminance of `surface0`. The shim sets `Hello.theme`, `color-scheme`, `data-paseo-theme`, seven `--paseo-*` custom
  properties, and the body's base background and foreground. It does not fork or comprehensively replace the viewer's
  own styles.
- The frame handshake waits for handle attachment, the page's hello and `HtmlFrame.onLoad`, then yields one macrotask
  before sending ready and flushing queued responses, so the first API replies cannot be lost while `HtmlFrame` resets
  its outbox. A later hello in the same generation, from a document the frame reloaded, gets ready again. Each hello
  also advances a document epoch; responses from an older epoch are dropped. Unit tests cover the gating, repeated
  hello and epoch checks. The outbox flush and macrotask are covered by the e2e first-frame check.

## Consequences

- Unused viewer processes end, while several panes and a browser tab can share one process without expiring each
  other's holds. The lease rules have fake-clock unit tests.
- A phone has useful failure text and an explicit retry path even without `openBrowser`. Native rendering and input
  still need the user's post-release phone check.
- The original 0.21.6 requirement stands: its web bundle exports `HtmlFrame`. The namespace-import guard and browser
  fallback remain for other apps without it.
