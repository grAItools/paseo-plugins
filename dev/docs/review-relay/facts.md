# Review Relay: facts the plugin relies on

What was read in the sources or measured, with its date and versions. The decision records and the design cite these;
the F-numbers are referred to by ID, so keep them.

## Paseo and Review Relay, checked for 0.1 (2026-12-16)

Each was checked against the sources, or by a test, on 2026-12-16, by the 0.1 plan's author. The adversarial reviewer
also checked F1–F9 on its own.
- **core:** statiolake/review-relay at tag v0.11.0, commit 5ba3ee7.
- **SDK:** `@getpaseo/plugin`, `@getpaseo/client` and `@getpaseo/protocol`, all 0.21.3, which matches the installed
  Paseo.
- **daemon:** getpaseo/paseo at tag v0.21.3.

- **F1. One review per root.** There is one review server per workspace root, the root being `git rev-parse
  --show-toplevel` after resolving symlinks. Every front-end joins it, and another takes over when the process running
  it exits.
  - A linked worktree is its own root. paseo-vscode opens the workspace folder, so both sides resolve to the same
    review.
  - Source: core `docs/architecture.md`, `internal/workspace/workspace.go`. Tested end to end with VS Code, the viewer
    and the CLI.
- **F1b. Where reviews are stored.** Comments and the overall comment persist in
  `os.UserConfigDir()/review-relay/workspaces/<first 16 hex chars of sha256(root)>/state.json`, that is
  `$XDG_CONFIG_HOME` or `~/.config` on Linux (core `internal/host/host.go:28-32`), and `$HOME/Library/Application
  Support` on macOS, where Go ignores `XDG_CONFIG_HOME`. Only the session descriptors live under
  `$TMPDIR/review-relay/sessions/`. A test that must not touch real reviews sets `TMPDIR` and `XDG_CONFIG_HOME`, and
  on macOS `HOME`, to temporary folders, and runs every CLI command with `--workspace` on its own temporary root.
- **F2. The `attach` protocol.** `review-relay attach [--workspace PATH]` speaks JSON lines.
  - **`attached`:** carries `endpoint`, `root`, `owner` and `session`. After a handover it prints `attached` again,
    followed by a `state` event.
  - **Events:** `{"type":"event","name":"state","data":{}}` on any change, including reviewed marks and thread moves,
    not only comments.
  - **Requests:** sent on stdin as `{id, method, path, body?}`. Each answer is `{type:"response", id, status, body}`, in
    any order.
  - **While reconnecting, it doesn't read stdin**, so requests are answered late, not with 503. Only requests already in
    flight get 503.
  - **A line that isn't JSON makes it exit.** A failed reconnect prints `{"type":"error"}` and exits.
  - **It exits when stdin closes or on SIGTERM**, and stops the server if it was the one running it. Without
    `--no-start` it runs the server when none is running.
  - Source: core `internal/attach/attach.go`, lines 118–160 and 215–229.
- **F3. Comments.** `GET /v1/comments` returns `{overall, comments}` as one flat list in the order comments were added.
  - **A reply goes at the end of the list, not after its root.** It also moves and reopens its thread.
  - **Fields:** `id`, `parentId` (replies are never nested), `path`, zero-based inclusive `line` and `endLine`, `body`,
    `author`, `source` (`"human"` or `"agent"`), `createdAt`, and `resolved` on the root only.
  - **The API accepts `source:"human"`**, while the CLI always writes `"agent"`. VS Code and the viewer write `"human"`.
  - Source: core `internal/review/store.go` (`append` at line 123) and `model.go`.
- **F4. The upstream instructions can't be reused as they are.** `GET /v1/instructions` contains the current endpoint,
  which changes, and the executable path of the process running the server. The plugin writes its own short rules,
  adapted from core `internal/server/instructions.go`, which is MIT and is credited in a NOTICE.
- **F5. Where binaries are.** paseo-vscode lists its extensions in
  `~/.paseo/plugin-data/paseo-vscode/extensions/extensions.json`, with each entry's `location`. The VSIX ships
  `bin/<os>-<arch>/review-relay` with Go names: `linux-amd64`, `linux-arm64`, `darwin-amd64`, `darwin-arm64`,
  `windows-amd64`, `windows-arm64`. Node's `x64` and `win32` must be mapped to `amd64` and `windows`.
  - paseo-vscode installs no extensions by default and never uninstalls any.
  - On this machine the VSIX was installed by hand and pinned, and `~/.local/bin/review-relay` is the same 0.11.0 file.
- **F5b. Open VSX had a separate review implementation.** Measured on 2026-12-16: the Open VSX build of the Review
  Relay extension, version 0.4.3, ran its own review server and did not share reviews with the 0.11+ core. It was
  replaced with the GitHub VSIX. This is why the README and OVERVIEW say that 0.4.3 "keeps a review of its own".
- **F6. Sending to agents.**
  - `paseo.agents.ref(id).send(text, { activeTurnBehavior: "queue", messageId })` waits for the agent's turn to end.
    Without that option a plugin's send interrupts the turn.
  - `ref(id).queue.list()` returns `{held, items}`. Each item's `id` is the `messageId` given to `send`: daemon
    `agent-messages/delivery.ts:1330`, `const id = message.messageId ?? randomUUID()`.
  - The queue is kept in SQLite (`sqlite-store.ts`) and restored when the daemon starts, so a queued message survives a
    restart.
  - A queued message waits while the agent has a permission prompt open (`delivery.ts:731`).
  - `ref(id).queue.withdraw(id)` returns `{withdrawn:true, item}` or `{withdrawn:false,
    reason:"not_found"|"already_dispatching"}`. A withdrawal is final (`delivery.ts:1505-1517`).
  - **A send repeated with the same `messageId`** while the first is still queued returns the queued entry instead of
    adding a second one (`delivery.ts:1331-1336`, `1433-1441`). Both checks look only at the inbox, so once the first
    has been dispatched, a repeat is sent again. A retry is therefore safe from duplicates only while the first is still
    queued. A duplicate costs the agent one extra turn and is otherwise harmless, since it reads the current list.
  - **A send unarchives the agent.** The daemon defaults `unarchive` to true (`delivery.ts:1192`, `1353`), and the SDK's
    send options have no `unarchive` field (`daemon-client-core.d.ts:225-241`). The plugin must check `archivedAt`
    itself before each send.
  - **A queued send to a closed agent reopens it.** This was not tested by the 0.1 plan's author: Claude Enhancements'
    usage guard relies on it to restart closed agents (`plugins/claude-enhancements/server/guard.ts`, [its ADR
    0009](../claude-enhancements/adr/0009-restart-with-a-queued-message.md)). Manual step 6 was to check it; the
    end-to-end test settled it ([e2e.md](e2e.md#what-the-runs-measured)).
  - After a user Stop, queue items stay listed with `held:true`, and an item can be in state `dispatching`. A message
    sent to a stopped agent starts a turn at once (`delivery.ts:1071-1077`). This is accepted.
  - `ref(id).setMetadata(patch)` stores plugin data on an agent, and `agents.list()` (paged) returns agents with that
    metadata and their `status`. It takes an `includeArchived` option (`protocol/dist/messages.d.ts:1563`), so archived
    agents are presumably left out by default.
  - `ref(id).refresh()` updates the handle's `status` and `archivedAt`, which are null until a snapshot is loaded
    (`client/dist/index.d.ts:370-403`).
  - `ref(id).timeline.append(item)` adds a plugin row to the chat, drawn by a client `addTimelineRenderer`.
  - Source: SDK `client/dist/index.d.ts`, `daemon-client-core.d.ts`, `protocol/dist/messages.d.ts`.
- **F7. The server context and hooks.**
  - `PluginServerContext` has no Paseo client. Only RPC and subscription handlers, and hooks, receive `paseo`.
  - A hook added while the plugin is still loading can be missed. claude-enhancements adds its hooks after 2 seconds.
  - `agent.turn.before`, `agent.turn.after`, `agent.archive.after` and `agent.close.after` only notify, and give `agent`
    with `cwd`, `workspaceId` and `metadata`.
  - `workspace.archive.after` gives only `workspace`.
  - Settings registered with `registerSettings` have `read()` and `subscribe(listener)`.
  - claude-enhancements gets its first client from an RPC that its client code calls as each app loads, and from its
    turn hooks (`index.server.ts:52-75`). It keeps that client for timers, on the assumption that it lives as long as
    the plugin process, which was checked on Paseo 0.19.3 only (`index.server.ts:60`).
  - Adding or removing an `agent.open.before` hook reopens every open agent, which ends their crons and wake-ups.
    (Corrected by the 0.2 tools spike: a session whose tools don't change is not reopened; see [Tools
    spike](#tools-spike).)
  - Source: SDK `server/contracts.d.ts` and `server/lifecycle.d.ts`, and `plugins/claude-enhancements/index.server.ts`
    lines 15–16 and 48–52.
- **F8. Contexts that know the agent.**
  - `addSlashCommand({context:"agent"})` gives the agent and workspace snapshots. Its `onSubmit` returns nothing, so
    there's no command result.
  - `addComposerPillItem` and its popover get `workspaceId` and `agentId`.
  - Source: SDK `client/contracts.d.ts`.
- **F9. Opening the built-in browser.** `navigation.openBrowser` exists only on screens and panels, and only in the
  desktop app. The viewer accepts loopback connections only. Tested: the viewer works in a Paseo tab on this machine.

## Review Relay server and viewer

Read in 0.2's design, 2026-12-17. Facts are marked **read** (seen in source or docs) or **inferred**. Sources:
- `SDK`: `node_modules/@getpaseo/plugin/dist`, version 0.21.3.
- `hooks.md`: https://paseo.sh/docs/plugins/hooks.md.
- `RR`: github.com/statiolake/review-relay at tag v0.12.0.
- `vscode`: the installed paseo-vscode plugin.

- **`attach` carries any request (read).** stdin takes `{id, method, path, body?}` and stdout returns `{type:"response",
  id, status, body}` (RR `attach.go`). Nothing restricts the method. Our `watcher.ts` already has a generic
  `request(method, path, body)`, retried only for GET, but `WatcherPort` exposes only `fetchComments`.
- **The review server's `/v1` API (read, RR `internal/server/server.go`):**
  - comments: `GET /v1/comments`, `POST /v1/comments`, `POST /v1/comments/{id}/replies`, `PATCH /v1/comments/{id}`, `PUT
    /v1/comments/{id}/resolved`, `DELETE /v1/comments/{id}`;
  - the overall comment: `PUT /v1/overall`;
  - the viewer page's calls: `GET /v1/session`, `/v1/files`, `/v1/view?path=`, `PUT /v1/reviewed`, `PUT /v1/layout`,
    `GET /v1/instructions`, `DELETE /v1/reviewed|comments|review`;
  - an event stream: `GET /v1/events` (SSE). The server refuses unknown JSON fields. Comment ids are UUIDs.
- **Access control (read).** The server and the viewer both listen on hard-coded `127.0.0.1:0`. Their only guard is
  `Host == addr` with no `Origin` header (`server.go:139-153`, `viewer.go:168-180`). There is no token and no flag to
  bind elsewhere.

## Viewer pane

- **paseo-vscode (read):**
  - it uses `addWorkspacePanel` and renders a DOM `<iframe>` on web only (`index.client.tsx:13`), with no native
    support;
  - the iframe loads a proxy the plugin runs on `127.0.0.1`, protected by a secret path segment;
  - remote use needs the user's own HTTPS reverse proxy plus a `publicUrl` setting (`docs/remote-access.md`).
- **The SDK has no URL WebView (read).** `client/ui` offers `DocumentFrame` (local `blob:` and `file:` only) and
  `HtmlFrame`:
  - it takes an `html` string;
  - it runs in an iframe on web and a WebView on iOS and Android, sandboxed: no storage, cookies or navigation;
  - it talks to the host by `postMessage` both ways, 4 MB per message;
  - its network access is limited to `https` and `wss` origins listed in `csp`, so `http://127.0.0.1` is impossible
    (`ui.d.ts:200-277`).
- **`navigation.openBrowser` is Electron-only (read)**, and opens on the app's machine. That's why the browser fallback
  cannot work for a remote app or a phone.
- **The viewer page is small and funnels all its traffic through two places (read, RR `internal/viewer/assets/`):**
  - **Size:** `index.html` 6 KB, `app.js` 70 KB, `style.css` 20 KB, `highlight.min.js` 122 KB, all MIT.
  - **Traffic:** every HTTP call goes through one helper, `api(method, url, body)`, which calls `fetch`. Events come
    from one `new EventSource('/v1/events')`, which listens for `state` and `navigate`.
  - **Polling:** the page polls `files` and `view` every `POLL_MS`.
  - **Clipboard:** it uses `navigator.clipboard.writeText`.
- **The viewer binary is a page server plus a proxy (read, `viewer.go:125-160`).**
  - It serves the page and forwards `/v1/*`, event stream included, to the review server, adding `args=<diff args>` to
    each query.
  - For `--branch`, those arguments are `--merge-base <base>`, where the binary itself detects the base: the default
    branch of upstream (`main.go:132-140`, `workspace.DetectBaseBranch`).
  - Its guard accepts a Node `fetch`, since the `Host` is the loopback address and there is no `Origin`.
- **DevHub (read).** Review Relay's own front-end doesn't embed the HTTP viewer. It runs a port of the page that talks
  only through a message bridge (`devhub/page/app.js`). This is the model chosen for the pane ([ADR
  0019](adr/0019-viewer-pane-over-plugin-rpc.md)).
- **Paseo 0.21.6 has `HtmlFrame` in web (grep, 2026-12-20).** The mounted app's
  `/tmp/.mount_paseo.azb9Z7/resources/app-dist/_expo/static/js/web/` bundle exports `HtmlFrame` from the client UI
  module and defines it with `forwardRef`. The minimum requirement remains >=0.21.6, with the runtime guard retained.

## Agent tools

- **Definition (read, SDK `agent-tools.d.ts`; `hooks.md`).**
  - `defineAgentTool({ name, description, input: zod, execute(input, { agent, paseo, signal }) })` returns `{text?,
    structuredContent?, isError?}`. Names match `^[a-z][a-z0-9_]*$`.
  - Tools are attached only in an `agent.open.before` hook, per session.
  - Paseo delivers them over MCP or natively, depending on the provider. The hook's `request.capabilities.tools` says
    whether this session can get them.
- **Reruns (read, `hooks.md` "Attach tools to agents").** The hook reruns for every open session only when the plugin
  starts, stops or reloads. A metadata change, such as connect, does not rerun it.
  - If the tools differ from the session's, the session reopens before its next idle prompt. If nothing differs, it
    keeps running untouched.
  - `paseo.agents.ref(id).reload()` applies a change at once, but interrupts a running turn.
- **Unknown:**
  - the minimum Claude Code version for external MCP, through which Claude reaches plugin tools (the docs mention one);
  - whether a tool call asks the user for permission (Claude in `default` mode, for example; the spike found none);
  - which providers actually get plugin tools, beyond OpenCode and OMP, which the docs name;
  - the minimum Paseo version.

## Binary releases

- **Release assets (read, RR v0.12.0).**
  - `review-relay-{linux,darwin,windows}-{amd64,arm64}.tar.gz` and `SHA256SUMS`. The release script
    `scripts/release-assets.sh` makes both.
  - The GitHub release API also gives each asset's digest.
  - Releases are immutable, per the publish script.
  - There are no signatures.
- **Archive layout (read, downloaded and listed here).**
  - The linux-amd64 archive holds one entry, `review-relay` (mode 0755), with no licence file.
  - Its SHA-256 `a7dc1bec…ca64eb` matches `SHA256SUMS`.
- **The VSIX bundles all six platforms' binaries (read).**
- **The SDK has no download helper and no data-directory API (read).** Plugin server code is unsandboxed: `fetch`,
  `node:crypto` and `node:fs` are allowed. paseo-vscode keeps its data in `<PASEO_HOME>/plugin-data/<id>/` by
  convention.
- **Consent (read, `publishing.md`).** The registry requires disclosure and explicit consent before any runtime
  download, and declining must leave the plugin working. We don't list in the registry, but we follow the rule anyway.

## Settings store

Read for 0.3, 2026-12-18: the live daemon stores
`{"version":1,"values":{"binaryPath":"","mode":"auto","quietSeconds":0,"maxWaitSeconds":120}}` in
`<PASEO_HOME>/plugin-settings/review-relay/review-relay.json`. The schema's Zod object drops unknown keys; whether the
daemon's store accepts that document was not read, so the e2e checks it (step 0).

## Measured

### Paseo 0.21.5 app (2026-12-16)

- **The app refused the whole client entry** because the timeline renderer kind `review-relay.event` failed the app's
  `/^[a-z][a-z0-9-]*$/` check, so no slash command, pill or settings screen registered. Now `review-relay-event`, with a
  test. Client load errors show only in the app log (`~/.config/Paseo/logs/main.log`, `[Plugins] Failed to evaluate`),
  not in `paseo plugin logs`.
- **`~/.local/bin/paseo` (the AppImage) does not install plugins:** it treats `plugin install <dir>` as opening the
  folder as a project and exits 0. The CLI bundled in the running app (`/tmp/.mount_paseo*/resources/bin/paseo`)
  installs, reloads and shows logs.

### Tools spike

On 2026-12-17 (scratchpad `spike/spike-tools.mjs`, `spike-bg.mjs`). Throwaway daemon with Paseo tools on and every
built-in group off. Three Claude Haiku agents.
- **Delivery.** The hook got `capabilities.tools: true` for every Claude session. A connected agent saw the tool as
  `mcp__paseo__rr_spike_echo`, loaded on demand through Claude's tool search, and called it.
- **Permission.** None was asked, even in `default` mode.
- **Reload on connect.** `ref.reload()` of an idle agent took 0.6 s, and the agent still remembered its conversation.
  **It killed the agent's background shell** (`sleep 600`).
  - `listAgentBackgroundWork` (the plugin's `ref.backgroundWork.list()`) lists such a shell as `{kind:"shell", command,
    canStop}`, so the plugin can tell beforehand.
- **Plugin reload.** The hook reran with `reason:"refresh"` for every open agent. The unconnected agent was not
  reopened, since its tools didn't change. The connected agent kept its tool.
- **Late registration.** Registering the hook 2 s after start, as the plugin does, made no difference.
- **Not tested.** OpenCode, which has no login inside the test home.
- **Verdict:** option A ([ADR 0017](adr/0017-agent-tools-for-connected-agents-only.md)) holds, with the reload rule
  above.

### Pane spike

**Headless half**, 2026-12-17 (scratchpad `spike/spike-pane.mjs`). A `review-relay --no-window` viewer in an isolated
repository, reached from Node.
- **The page.** `/` names four files: `icon.svg`, `style.css`, `highlight/highlight.min.js` and `app.js`. Together they
  are 219 KB.
- **The API.** `/v1/session` has no version field.
- **Writes.** Add, reply, edit, resolve, the overall comment and delete all succeed from Node. A request with an
  `Origin` header is refused with 403, so the bridge must never send one.
- **Events.** `/v1/events` gives one `state` event per change.
- **Branch view.** `--branch` found the base from `origin`'s default branch and listed committed and uncommitted
  changes.
- **Size.** `/v1/view` of a new 20,000-line file is 2.1 MB, about half of `HtmlFrame`'s 4 MB per message. The bridge
  splits larger answers into chunks.

**Rendering half, web**, 2026-12-20 (what became `plugins/review-relay/e2e/pane.mjs`, then on the `spike/viewer-pane`
branch).
Paseo 0.22.1's web app on a throwaway daemon, in headless Firefox over WebDriver BiDi. All 12 checks pass with real
input.
- **`HtmlFrame`** is a `forwardRef` component, an object, so `typeof ui.HtmlFrame === "function"` is false. The panel
  checks `ui.HtmlFrame == null` instead.
- **The frame.** It is one iframe with `sandbox="allow-scripts"` and a `srcdoc` of 237 KB (the page plus the host's own
  preamble), 1080×828 px in a 1400×900 window. The parent cannot read its `contentDocument` (null); BiDi lists it as a
  child browsing context with URL `about:srcdoc`.
- **React Query in a panel.** A `useQuery` for the page stayed pending forever, though the RPC answered in under 300 ms
  when called directly. The panel calls `useRpc`'s function in an effect instead: the page arrives in about 90 ms.
- **The tab menu** (Ctrl+T, `paseo/workspace.tab.menu.open`) lists "Review", and opens the panel with `{}` params. The
  harness's click on the "+" button opened no menu in headless Firefox; whether a real click does is for the manual
  check.
- **Rendering.** The file list, the highlighted diff and the comments sidebar render.
- **Input.** Real keys (`}` to the next file, Ctrl+E for the finder, typing in it, Enter), a real wheel scroll
  (`scrollTop` 0 to 600) and a real click on a line number all reach the viewer inside the frame. In headless Firefox,
  `document.hasFocus()` is false in every document, and a click on an inert element in the frame does not route later
  keys into it; focusing the iframe element from the page does. A user's click is expected to behave like a browser's,
  which the manual check confirms.
- **Writes.** A comment written in the pane arrives as `source: "human"` and shows in the pane's thread list.
- **Events.** A comment added through `review-relay attach` shows in the pane without a reload.
- **Size.** A 20,000-line `/v1/view` (0.99 MB here) passes the bridge in 75 to 177 ms, and the frame renders the file.
- **Idle cost.** The page polls about 1.2 requests a second through the bridge (70 to 78 in 60 s), each one an RPC.
- **Console.** No errors from the pane or the frame. At start the app warned, "[Plugins] Failed to load catalog …
  WebSocket not open".

**Rendering half, desktop**, 2026-12-20. The user ran the manual checks in the 0.22.1 desktop app, with a pane-only
build installed under its own plugin ID, and reports the pane "seems to work". The "+" click was not reported on
separately.

**Rendering half, native.** Not done: the user tries the phone app after the release.

### Automating the app checks

Evaluated 2026-12-20.
- **Web: automated.** The now-kept `pane.mjs` drives Paseo's web app in headless Firefox over WebDriver BiDi, which
  reaches the frame as a child browsing context. Its original checks covered everything above but the "+" click.
- **Paseo's own browser tools** (`browser_*` over MCP, a tab in the desktop app): not usable for the pane. They were
  probed with a page holding a `sandbox="allow-scripts"` srcdoc frame:
  - the snapshot shows the frame as a bare `iframe` node with no refs inside;
  - with the iframe focused from the page, `browser_keypress` did not reach the frame (the background tab's document
    reports no focus);
  - after a batch of calls the host stopped answering (15 s timeouts) until the tab was closed.
  The route also needs an agent in the loop, so it cannot run as a script.
- **Desktop (Electron).** Possible in principle: the app's Chromium accepts `--remote-debugging-port`, and the bundle
  reads `PASEO_HOME`. Not tried: the app manages a built-in daemon (`manageBuiltInDaemon`), so a test run must be shown
  not to touch the live one first. No Xvfb is installed, and the session runs on Wayland.
- **Phones.** `adb` and `/dev/kvm` are present, but no SDK, emulator or device. Unknown: whether an installable Paseo
  Android build exists, and whether its WebView can be inspected (release builds usually disable WebView debugging).
  iOS needs macOS. The phone check stays manual.

### Held after Stop

Measured by the end-to-end test on a test daemon (Paseo 0.21.5), 2026-12-17: stopping a turn makes Paseo hold the
agent's queue. Queued items stay, with `held: true`, while the agent is idle. The next queued send to the agent releases
the hold, and the held items are dispatched first. `queue.promote(id, "steer" | "interrupt")` also releases it;
`"queue"` is refused.

On 2026-12-18, a spike on a throwaway daemon (Paseo 0.21.5, Claude Haiku), with the plugin's message queued and the
agent stopped at a permission prompt:
- Stop fires `agent.turn.after` with `outcome: { kind: "canceled", reason: "Interrupted" }`, and the queue is already
  held when the hook runs (6 to 12 ms after the cancel).
- A user message sent to the idle agent while the queue is held runs first; the hold is released, and the held review
  message is dispatched right after the user's turn, which ends with `"completed"`. So the held message does not go
  ahead of the user's prompt. (The first paragraph's "the held items are dispatched first" was measured with a queued
  send, such as the plugin's own.)
- Withdrawing the only held item also clears `held`; a user message then runs alone.

So 0.2.0 already sends the held message after the user's next turn. What it doesn't do is rebuild it: threads answered
during that turn are still listed, and the message lists what was waiting at the time of the Stop.

### Folded turns

Seen on 2026-12-19 by the UI smoke test, in the web app served by Paseo 0.22.1:
- An answered turn that ran tools or sent earlier replies folds everything before its last reply behind a summary row
  under its user message, such as "Ran 1 command" or "Ran 2 commands, used 1 other tool, and review relay list
  comments"; a turn that only replies stays open. Paseo's `agent-stream/turn-collapse/model.ts` (read on `main`)
  hides every item in that span except turn triggers, compactions and provider switches. That includes plugin rows.
  The label depends on the tools the agent used.
- So the plugin's rows that land inside a turn are folded once the turn is answered:
  - "Connected to Review Relay at …", written after the start message;
  - "Review submitted …", written after the message that carries the review.
  The daemon's timeline still holds them, and opening the summary shows them. Rows written while the agent is idle,
  after its last reply, stay in view, such as "Review started …" and "Disconnected from Review Relay".
- Both app bundles at hand, 0.21.6 and 0.22.1, carry the fold. On 0.22.1 the connect row was folded in both runs; on
  0.21.6 the UI test's old connect-row check failed once in six runs, probably the same fold.
