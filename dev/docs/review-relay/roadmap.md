# Review Relay: roadmap

Work that is designed or offered but not built. Each item names where its decision is recorded.

## 0.5.0: viewer pane

**Goal.** The review viewer opens as a pane in the workspace, from the "+" menu and `/review-relay view`, instead of a
browser tab. It must also work when the app runs on another machine than the daemon (web app, phone). Decided in [ADR
0019](adr/0019-viewer-pane-over-plugin-rpc.md): the binary's own viewer page in an `HtmlFrame`, bridged over plugin RPC
(option B2), with the browser tab as the fallback. The facts it rests on are in [facts.md](facts.md#viewer-pane), and
the headless half of its spike in [facts.md](facts.md#pane-spike). It follows the rules of [ADR
0016](adr/0016-only-the-daemon-talks-to-review-relay.md).

### Design B2

- **The page.** A new RPC, `review.viewer.page {workspaceId, kind}`:
  - starts or reuses the `--no-window` viewer for the root and kind, as `server/viewer.ts` does today;
  - fetches the four files `/` names (`icon.svg`, `style.css`, `highlight/highlight.min.js`, `app.js`) from it, and
    fails if `/` names any other;
  - returns one HTML string, with those files inlined (the icon as a `data:` URL) and a shim script placed before
    `app.js`. The page is about 220 KB, fetched once per pane open and cached per viewer process.
- **The shim, in the page:**
  - `window.fetch` for `/v1/…` posts `{type:"request", id, method, path, body}` to the host and resolves with `{status,
    body}` from the host's reply, as a `Response`.
  - `window.EventSource` for `/v1/events` returns an object that gets `open`, `state` and `navigate` events from host
    messages.
  - `navigator.clipboard.writeText` is forwarded to the host, if the sandbox blocks it.
- **The panel: `client/viewer-panel.tsx`.**
  - It is registered with `addWorkspacePanel({ id: "review", params: z.object({ kind:
    z.enum(["branch","files"]).default("branch") }) })`.
  - Its params accept `{}`, so it appears in the tab menu (checked on 0.22.1 web, [facts](facts.md#pane-spike)).
  - It renders `<HtmlFrame fill html={page} onMessage={…} ref={frame} />`.
  - Requests go to a new RPC, `review.viewer.request {workspaceId, kind, method, path, body}`. Events come from a
    subscription, `review.viewer.events {workspaceId, kind}`, one per pane, since each kind has its own viewer process.
    With no viewer running for that kind, the subscription starts none: it waits until `review.viewer.page` has started
    one. It follows the current viewer process, reading `/v1/events` again when the process restarts.
- **The server: `server/viewer.ts` is extended.**
  - **Root:** it resolves the review root from the workspace's directory, as connect does.
  - **Requests:** it forwards them to the viewer process with a Node `fetch`, after these checks:
    - an allowlist of the methods and paths the page uses;
    - `source:"human"` forced on comment writes from the page.
  - **Events:** the subscription reads the viewer's `/v1/events` SSE stream and relays `state` and `navigate`.
  - **Lifetime.** A viewer process is kept while anything holds it:
    - a pane holds a lease it renews every 30 s, released on unmount or after 90 s without renewal;
    - a browser-tab open (the fallback, `review.viewer`) holds it until the plugin stops, as today, since a browser tab
      can't renew. The process stops when no lease and no browser-tab hold remain.
  - **Recovery.** A pane whose request fails because the viewer is gone (a phone app that slept past its lease, for
    example) calls `review.viewer.page` again. That restarts the viewer and reloads the frame.
- **`/review-relay view [files]`** opens the panel with `workspaceLayout.open` instead of the browser. The slash
  command's context has `workspaceLayout` (read, SDK `client/contracts.d.ts:493-503`).
- **No version coupling.** The page and the API come from the same binary.

### Taken from DevHub

From [ADR 0020](adr/0020-keep-threads-answered-in-place.md); neither adds state to the plugin.

- **The theme.** DevHub hands its theme to the page at start (`Hello.theme`). The pane passes Paseo's colours and light
  or dark mode into the frame, so the viewer matches the app. This lives in the shim and the panel only.
- **The agent chip.** DevHub shows the agent a send goes to as a chip that opens it. The pane shows "Connected to
  <agent>": `review.viewer.page` also returns the root's connected agent (id and title), which `Connections` already
  keeps per root, and the event subscription repeats it when it changes. A press opens the agent's tab
  (`navigation.openAgent`), and with no agent connected it says to run `/review-relay` in one.

### Risks

- **`HtmlFrame` with a large, keyboard-heavy page.** It has a Vim-style cursor, shortcuts and a finder. Focus, keys,
  scrolling and `fill` behaviour on desktop, web and phones are unknown, so spike 1 comes first.
- **Load.** The page polls `files` and `view`, and each poll is now an RPC through the daemon. Expected to be fine;
  measure it in the spike.
- **App version.**
  - The installed 0.21.5 desktop app's web bundle contains `HtmlFrame` (read: found in its JS bundle). Whether the
    native apps have it is unknown.
  - The docs give no version for it ("not yet assigned").
  - A plain `import { HtmlFrame }` could break the whole client entry on an app without it, if the host links plugin
    imports as ESM. Instead the panel reads it from a namespace import, `import * as ui from
    "@getpaseo/plugin/client/ui"`, then `ui.HtmlFrame == null` (it is a `forwardRef` object, not a function). A
    missing property is `undefined`, not a link error. When it is missing, the panel offers today's `openBrowser`.
    Spike 3 checks this on the oldest app at hand.
- **The page depends on the viewer's HTML layout.** The plugin inlines the files the page names, so a renamed asset in a
  later Review Relay breaks inlining. Fail loudly and fall back to the browser tab.

### Spikes and checks still to do

- **Pane spike, rendering half.** Web done on 0.22.1, and desktop reported working by the user
  ([facts](facts.md#pane-spike)). Left: the phone check, by the user after the release, and the lease and lifetime
  work the spike skipped.
- **Use plain `useRpc` calls in the panel.** React Query stayed pending in a workspace panel; find out why before 0.5.0
  relies on it anywhere.
- Spike 3 also checks the namespace import of `HtmlFrame` on the oldest app at hand.
- End-to-end checks: a 2.1 MB `/v1/view` answer through the plugin RPC and the frame (the spike checked 0.99 MB), and
  that a comment written in the pane reaches the agent like one from VS Code (the spike checked `source:"human"`).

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
