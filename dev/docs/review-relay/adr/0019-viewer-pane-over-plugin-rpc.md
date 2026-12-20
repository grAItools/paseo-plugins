# 0019. Show the viewer in a pane: the binary's own page in an `HtmlFrame`, bridged over plugin RPC

- Status: Accepted
- Date: 2026-12-17

## Context

Planned for 0.4.0, the pane moved to 0.5.0.

`/review-relay view` opens the viewer in a Paseo browser tab, which works only in the desktop app and on the daemon's
machine. The goal is a pane in the workspace, from the "+" menu and the command, that also works when the app runs
elsewhere (web app, phone). The SDK has no URL WebView: `HtmlFrame` takes an HTML string, runs sandboxed in an iframe or
a WebView, talks to the host by `postMessage` (4 MB per message), and can reach only `https` and `wss` origins listed in
its CSP. The viewer page is small and sends all its traffic through one `fetch` helper and one `EventSource`
([facts.md](../facts.md#viewer-pane)).

## Decision

Option B2: the plugin server fetches the page from the `review-relay --no-window` viewer it already runs, inlines its
four files with a shim, and returns it to an `HtmlFrame` panel. The shim sends the page's `/v1` requests and events to
the host, which passes them to plugin RPCs and a subscription that reach the viewer process on loopback.

- The page always matches the binary in use; `--branch`, `args` and `navigate` work as in a browser; nothing is copied
  into the plugin.
- The browser-tab viewer stays as the fallback for apps without `HtmlFrame` (decision 3 of 2026-12-17).

## Alternatives

- A. An iframe on a plugin proxy, as paseo-vscode does. Web and desktop only, remote use needs the user's TLS reverse
  proxy, the proxy must rewrite `Host`, `Origin` and the page's URLs, it is brittle across Review Relay upgrades, and it
  gives nothing on phones.
- B1. A copy of the page in the plugin. It drifts from the binary the user updates by hand, the server rejects unknown
  fields, and the plugin would have to reimplement branch-base detection.
- C. A hybrid of A and B. Twice the surface.

## Consequences

- Rendering, real keyboard and pointer input, comments, events and a roughly 1 MB response passed the web app checks;
  the desktop app also passed the user's manual check. Native phone checks remain for after release.
- The page depends on the viewer's HTML layout; a renamed asset breaks inlining, which fails loudly with a clear pane
  error and an optional browser-tab fallback instead of rendering a partial page.
- Process holds, bounded recovery, theme and the agent chip are decided in
  [ADR 0027](0027-lease-pane-viewers-and-recover-the-frame.md).
