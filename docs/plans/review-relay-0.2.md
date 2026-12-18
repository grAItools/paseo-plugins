# Review Relay 0.2: viewer pane, agent tools, binary download

Status: design accepted 2026-12-17 (decisions below), reviewed and approved in two rounds. 0.2.0 (agent tools, binary download) built 2026-12-18, see [Built in 0.2.0](#built-in-020); the viewer pane moved to 0.4.0, not started; 0.3.0 is the send modes ([review-relay-0.3.md](review-relay-0.3.md)). Facts are marked **read** (seen in source or docs) or **inferred**. Sources:
- `SDK`: `node_modules/@getpaseo/plugin/dist`, version 0.21.3.
- `hooks.md`: https://paseo.sh/docs/plugins/hooks.md.
- `RR`: github.com/statiolake/review-relay at tag v0.12.0.
- `vscode`: the installed paseo-vscode plugin.

## Goals

1. **Viewer pane.** The review viewer opens as a pane in the workspace, from the "+" menu and `/review-relay view`, instead of a browser tab. It must also work when the app runs on another machine than the daemon (web app, phone).
2. **Agent tools.** A connected agent answers threads with tools instead of running the `review-relay` CLI. The agent then needs no shell access and no permission rule for the binary.
3. **Binary download.** With the user's consent, the plugin installs a pinned `review-relay` when none is found. The download is checked against SHA-256 hashes kept in the source.

## Rules

- **The VS Code workflow stays as it is.** Comments and questions written in VS Code (paseo-vscode) or the viewer reach the connected agent as today: the watcher sees the change, the plugin queues a message (batched in 0.2; sent at once, or held for a review, since 0.3), and the agent's replies appear in place, in VS Code too. Nothing in 0.2 changes that path. Tools are an addition, the messages keep naming the command line, and replies made with tools land in the same review, so VS Code shows them.
- **Simple plugin logic comes before features.** Ideas from Review Relay's DevHub front-end are taken only when they need no new state in the plugin.

The three share one idea: **only the daemon's machine talks to Review Relay.** The app reaches the review through the plugin's RPCs, which work wherever the Paseo connection works.

## Shared facts

- **`attach` carries any request (read).** stdin takes `{id, method, path, body?}` and stdout returns `{type:"response", id, status, body}` (RR `attach.go`). Nothing restricts the method. Our `watcher.ts` already has a generic `request(method, path, body)`, retried only for GET, but `WatcherPort` exposes only `fetchComments`.
- **The review server's `/v1` API (read, RR `internal/server/server.go`):**
  - comments: `GET /v1/comments`, `POST /v1/comments`, `POST /v1/comments/{id}/replies`, `PATCH /v1/comments/{id}`, `PUT /v1/comments/{id}/resolved`, `DELETE /v1/comments/{id}`;
  - the overall comment: `PUT /v1/overall`;
  - the viewer page's calls: `GET /v1/session`, `/v1/files`, `/v1/view?path=`, `PUT /v1/reviewed`, `PUT /v1/layout`, `GET /v1/instructions`, `DELETE /v1/reviewed|comments|review`;
  - an event stream: `GET /v1/events` (SSE).
  The server refuses unknown JSON fields. Comment ids are UUIDs.
- **Access control (read).** The server and the viewer both listen on hard-coded `127.0.0.1:0`. Their only guard is `Host == addr` with no `Origin` header (`server.go:139-153`, `viewer.go:168-180`). There is no token and no flag to bind elsewhere.
- **A bug found on the way (read).** `watcher.ts:420` reads `body.message` for the error detail, but the server sends `{"error": …}` (`server.go:187`), so server error text is lost today. Fix it in 0.2 and test it.

## 1. Viewer pane

### Facts

- **paseo-vscode (read):**
  - it uses `addWorkspacePanel` and renders a DOM `<iframe>` on web only (`index.client.tsx:13`), with no native support;
  - the iframe loads a proxy the plugin runs on `127.0.0.1`, protected by a secret path segment;
  - remote use needs the user's own HTTPS reverse proxy plus a `publicUrl` setting (`docs/remote-access.md`).
- **The SDK has no URL WebView (read).** `client/ui` offers `DocumentFrame` (local `blob:` and `file:` only) and `HtmlFrame`:
  - it takes an `html` string;
  - it runs in an iframe on web and a WebView on iOS and Android, sandboxed: no storage, cookies or navigation;
  - it talks to the host by `postMessage` both ways, 4 MB per message;
  - its network access is limited to `https` and `wss` origins listed in `csp`, so `http://127.0.0.1` is impossible (`ui.d.ts:200-277`).
- **`navigation.openBrowser` is Electron-only (read)**, and opens on the app's machine. That's why `/review-relay view` can't work for a remote app today.
- **The viewer page is small and funnels all its traffic through two places (read, RR `internal/viewer/assets/`):**
  - **Size:** `index.html` 6 KB, `app.js` 70 KB, `style.css` 20 KB, `highlight.min.js` 122 KB, all MIT.
  - **Traffic:** every HTTP call goes through one helper, `api(method, url, body)`, which calls `fetch`. Events come from one `new EventSource('/v1/events')`, which listens for `state` and `navigate`.
  - **Polling:** the page polls `files` and `view` every `POLL_MS`.
  - **Clipboard:** it uses `navigator.clipboard.writeText`.
- **The viewer binary is a page server plus a proxy (read, `viewer.go:125-160`).**
  - It serves the page and forwards `/v1/*`, event stream included, to the review server, adding `args=<diff args>` to each query.
  - For `--branch`, those arguments are `--merge-base <base>`, where the binary itself detects the base: the default branch of upstream (`main.go:132-140`, `workspace.DetectBaseBranch`).
  - Its guard accepts a Node `fetch`, since the `Host` is the loopback address and there is no `Origin`.
- **DevHub (read).** Review Relay's own front-end doesn't embed the HTTP viewer. It runs a port of the page that talks only through a message bridge (`devhub/page/app.js`). This is the same model as below.

### Options

- **A. iframe on a plugin proxy (the paseo-vscode way).**
  - Web and desktop only.
  - Remote use needs the user's TLS reverse proxy.
  - The proxy must rewrite `Host`, strip `Origin`, and rewrite the page's root-absolute `/v1/` URLs.
  - It is brittle across Review Relay upgrades, and gives nothing on phones.
- **B. The viewer page in an `HtmlFrame`, bridged over plugin RPC.** It works wherever the Paseo app works, phones included, and opens no port. It is the DevHub model, but it reuses the viewer page as it is, plus a small shim. There are two ways to feed it:
  - **B1. A copy of the page in the plugin.** The plugin carries a copy of the page and sends `/v1` requests through the watcher.
    - The copy drifts from the binary actually in use, which the user updates by hand with VS Code. The server rejects unknown fields.
    - The plugin would also have to reimplement branch-base detection.
  - **B2. The binary's own viewer, reached by the plugin server (recommended).**
    - The plugin keeps the `review-relay --no-window` process it starts today, on loopback.
    - It fetches the page from that process and proxies `/v1` to it. It also reads the process's event stream on the server side.
    - The page always matches the binary. `--branch`, `args` and `navigate` work as in a browser. Nothing is copied into the plugin.
- **C. A hybrid of A and B.** Twice the surface; rejected.

### Design B2

- **The page.** A new RPC, `review.viewer.page {workspaceId, kind}`:
  - starts or reuses the `--no-window` viewer for the root and kind, as `server/viewer.ts` does today;
  - fetches the four files `/` names (`icon.svg`, `style.css`, `highlight/highlight.min.js`, `app.js`) from it, and fails if `/` names any other;
  - returns one HTML string, with those files inlined (the icon as a `data:` URL) and a shim script placed before `app.js`.
  The page is about 220 KB, fetched once per pane open and cached per viewer process.
- **The shim, in the page:**
  - `window.fetch` for `/v1/…` posts `{type:"request", id, method, path, body}` to the host and resolves with `{status, body}` from the host's reply, as a `Response`.
  - `window.EventSource` for `/v1/events` returns an object that gets `open`, `state` and `navigate` events from host messages.
  - `navigator.clipboard.writeText` is forwarded to the host, if the sandbox blocks it.
- **The panel: `client/viewer-panel.tsx`.**
  - It is registered with `addWorkspacePanel({ id: "review", params: z.object({ kind: z.enum(["branch","files"]).default("branch") }) })`.
  - Its params accept `{}`, so it should appear in the "+" launcher. This is inferred: the reference says panels whose params reject `{}` are left out of parameterless launchers.
  - It renders `<HtmlFrame fill html={page} onMessage={…} ref={frame} />`.
  - Requests go to a new RPC, `review.viewer.request {workspaceId, kind, method, path, body}`. Events come from a subscription, `review.viewer.events {workspaceId, kind}`, one per pane, since each kind has its own viewer process. With no viewer running for that kind, the subscription starts none: it waits until `review.viewer.page` has started one. It follows the current viewer process, reading `/v1/events` again when the process restarts.
- **The server: `server/viewer.ts` is extended.**
  - **Root:** it resolves the review root from the workspace's directory, as connect does.
  - **Requests:** it forwards them to the viewer process with a Node `fetch`, after these checks:
    - an allowlist of the methods and paths the page uses;
    - `source:"human"` forced on comment writes from the page.
  - **Events:** the subscription reads the viewer's `/v1/events` SSE stream and relays `state` and `navigate`.
  - **Lifetime.** A viewer process is kept while anything holds it:
    - a pane holds a lease it renews every 30 s, released on unmount or after 90 s without renewal;
    - a browser-tab open (the fallback, `review.viewer`) holds it until the plugin stops, as today, since a browser tab can't renew.
    The process stops when no lease and no browser-tab hold remain.
  - **Recovery.** A pane whose request fails because the viewer is gone (a phone app that slept past its lease, for example) calls `review.viewer.page` again. That restarts the viewer and reloads the frame.
- **`/review-relay view [files]`** opens the panel with `workspaceLayout.open` instead of the browser. The slash command's context has `workspaceLayout` (read, SDK `client/contracts.d.ts:493-503`).
- **No version coupling.** The page and the API come from the same binary.

### Risks

- **`HtmlFrame` with a large, keyboard-heavy page.** It has a Vim-style cursor, shortcuts and a finder. Focus, keys, scrolling and `fill` behaviour on desktop, web and phones are unknown, so spike 1 comes first.
- **Load.** The page polls `files` and `view`, and each poll is now an RPC through the daemon. Expected to be fine; measure it in the spike.
- **App version.**
  - The installed 0.21.5 desktop app's web bundle contains `HtmlFrame` (read: found in its JS bundle). Whether the native apps have it is unknown.
  - The docs give no version for it ("not yet assigned").
  - A plain `import { HtmlFrame }` could break the whole client entry on an app without it, if the host links plugin imports as ESM. Instead the panel reads it from a namespace import, `import * as ui from "@getpaseo/plugin/client/ui"`, then `typeof ui.HtmlFrame === "function"`. A missing property is `undefined`, not a link error. When it is missing, the panel offers today's `openBrowser`. Spike 3 checks this on the oldest app at hand.
- **The page depends on the viewer's HTML layout.** The plugin inlines the files the page names, so a renamed asset in a later Review Relay breaks inlining. Fail loudly and fall back to the browser tab.

## 2. Agent tools

### Facts

- **Definition (read, SDK `agent-tools.d.ts`; `hooks.md`).**
  - `defineAgentTool({ name, description, input: zod, execute(input, { agent, paseo, signal }) })` returns `{text?, structuredContent?, isError?}`. Names match `^[a-z][a-z0-9_]*$`.
  - Tools are attached only in an `agent.open.before` hook, per session.
  - Paseo delivers them over MCP or natively, depending on the provider. The hook's `request.capabilities.tools` says whether this session can get them.
- **Reruns (read, `hooks.md` "Attach tools to agents").** The hook reruns for every open session only when the plugin starts, stops or reloads. A metadata change, such as connect, does not rerun it.
  - If the tools differ from the session's, the session reopens before its next idle prompt. If nothing differs, it keeps running untouched.
  - `paseo.agents.ref(id).reload()` applies a change at once, but interrupts a running turn.
- **Unknown:**
  - whether a tool call asks the user for permission (Claude in `default` mode, for example);
  - which providers actually get plugin tools, beyond OpenCode and OMP, which the docs name;
  - the minimum Paseo version.

### Tools

All are named `review_relay_*`, act on the review the calling agent is connected to, and go through `watcher.request`:

| Tool | Request | Notes |
|---|---|---|
| `list_comments {path?, unresolved = true}` | `GET /v1/comments` | Returns threads as text (id, path:line, author, body) and `structuredContent` |
| `reply {commentId, body, path?, line?, endLine?}` | `POST /v1/comments/{id}/replies` | A reply moves the thread, as with the CLI. Without a location, the thread's own is used. `source:"agent"` and author `Agent` are forced |
| `add_comment {path, line, endLine?, body}` | `POST /v1/comments` | Zero-based lines, as in the messages |
| `resolve {commentId, resolved = true}` | `PUT /v1/comments/{id}/resolved` | The description says only when the user asks |
| `edit_comment {commentId, body}` | `PATCH /v1/comments/{id}` | Only the agent's own comments (`source:"agent"`); there is no CLI command for this today |

Rules for every tool:
- **After a restart:** each call first awaits `connections.ensureRestored()`. Otherwise a tool called right after a daemon restart, before the plugin's scan has finished, would be wrongly refused.
- **Refusals:** a caller not connected (`agents.get(id)` and `roots.get(root).agentId` must both match) or a subagent (`parentAgentId` set) gets `isError` and "Not connected to Review Relay; ask the user to run /review-relay".
- **One review per call:** a call's requests all go to the root the agent was connected to when the call began; if it is connected elsewhere by the next request, that request is refused, so a read and its write never span two reviews.
- **Inputs:** `commentId` must match a UUID before it enters a path. `source` is never an input.
- **Retries:** writes are not retried.
- **Left out:** delete, clear and the overall-comment write. They are the human's, in the pane.

### Which agents get the tools

- **A. Connected agents only (recommended).**
  - The hook attaches the tools when `request.metadata.reviewRelay.connected` and `capabilities.tools` hold, and records that it did.
  - Unconnected agents get nothing, so they are left as they are: no reopen when the plugin loads, and no tools cluttering every agent's context.
  - **On `/review-relay`:** the plugin writes the metadata, then calls `reload()` only if the agent is idle and `backgroundWork.list()` is empty. Then it sends the start message. A reload keeps the conversation but kills the agent's background shells (spike 1 below), so an agent running a dev server or similar is not reloaded. Its tools come at the next natural reopen, and the messages name the command line meanwhile.
  - **During a turn:** connecting during a turn is rare. The start message then uses the CLI, as today, and the tools come at the next plugin reload or daemon restart.
  - **On `off`:** the tools go at the next reopen, and calls are refused meanwhile.
- **B. Every interactive top-level agent.** The tools are refused at call time when the agent isn't connected. This needs no reload on connect, but it reopens every agent once whenever the plugin loads or reloads. It also adds five tool schemas to every agent you run.

### Messages

The start and notification messages say "answer with the `review_relay_*` tools if you have them; otherwise run …", and keep the binary path and commands. They can't rely on a per-agent flag:
- a queued message is written before the session it lands in opens;
- the plugin forgets the flag when the daemon restarts.

So the messages name both ways, and the plugin doesn't track which one the agent has.

### Risks

- A tool call may need permission, which would cancel the gain. Spike 2 measures it per provider.
- Claude reaches plugin tools over MCP, and the docs mention a minimum Claude Code version for external MCP.
- The plan's note F7 says adding an `agent.open.before` hook reopened every agent. The current docs say an unchanged session is left alone. Spike 2 checks this, since option A depends on it.

## 3. Binary download

### Facts

- **Release assets (read, RR v0.12.0).**
  - `review-relay-{linux,darwin,windows}-{amd64,arm64}.tar.gz` and `SHA256SUMS`. The release script `scripts/release-assets.sh` makes both.
  - The GitHub release API also gives each asset's digest.
  - Releases are immutable, per the publish script.
  - There are no signatures.
- **Archive layout (read, downloaded and listed here).**
  - The linux-amd64 archive holds one entry, `review-relay` (mode 0755), with no licence file.
  - Its SHA-256 `a7dc1bec…ca64eb` matches `SHA256SUMS`.
- **The VSIX bundles all six platforms' binaries (read).**
- **The SDK has no download helper and no data-directory API (read).** Plugin server code is unsandboxed: `fetch`, `node:crypto` and `node:fs` are allowed. paseo-vscode keeps its data in `<PASEO_HOME>/plugin-data/<id>/` by convention.
- **Consent (read, `publishing.md`).** The registry requires disclosure and explicit consent before any runtime download, and declining must leave the plugin working. We don't list in the registry, but we follow the rule anyway.

### Design

- **Pin: `server/pin.ts`.**
  - `PIN = { version: "0.12.0", assets: { "linux-amd64": "<sha256>", … all six } }`.
  - A script, `scripts/pin-review-relay.mjs <tag>`, fills it from `SHA256SUMS` and cross-checks it against the API digests.
- **Where it goes.** `<PASEO_HOME>/plugin-data/review-relay/bin/<version>/review-relay[.exe]`. A versioned directory means an upgrade never replaces a running binary.
- **Install steps:**
  1. Download to `bin/.tmp-<random>/`.
  2. Hash the archive while streaming, and compare it with the pin before reading it. A mismatch deletes the temporary directory and stops.
  3. Extract with `node:zlib` and a small reader for one tar entry (about 40 lines), so Windows needs no `tar`. Only an entry named `review-relay[.exe]` is accepted.
  4. Set the mode to 0755, then run `review-relay version` and require the pinned version.
  5. Rename the directory into place.
  The download has a deadline (5 min overall, 120 s per read) and each version run has 15 s; concurrent requests share one install promise.
- **Lookup order:**
  1. the `binaryPath` setting;
  2. the VS Code extension's binary, so VS Code and the agent share one version;
  3. the newest downloaded version at or above the minimum, so a pin bump never makes a working download unused;
  4. `PATH`.
  The rule that an old binary is an error stays. When the extension and the download differ in version, the popover shows both.
- **Consent.** Nothing downloads by itself.
  - The settings screen gets a button: "Download Review Relay 0.12.0 (3.4 MB from github.com/statiolake/review-relay)".
  - `/review-relay install` does the same.
  - When no binary is found, the error row says so and names both.
  - After a pin bump, the old download keeps working. The button and the popover then offer the new version, and nothing is fetched silently.
- **Errors**, each a chat row or popover line:
  - no build for this platform;
  - the download failed (with the URL and reason);
  - the checksum doesn't match ("nothing was installed");
  - the version check failed.
- **Clean-up.** Older version directories are listed in the popover, and a "Remove old versions" action deletes them by exact path.

### Risks

- macOS may quarantine a downloaded binary. Files written by Node usually carry no quarantine flag, but this is untested: we have no Mac.
- The pin protects against a changed asset, not against a bad release. Bumping the pin is a reviewed PR.

## Order and spikes

Spikes come first. Each runs on the throwaway test daemon, never the live one: a test plugin with an `agent.open.before` hook could reopen every open agent there.

1. **Tools spike (first; gates 0.2.0).** A test plugin attaches one tool through `agent.open.before`, in a test config with Paseo tools on (the end-to-end config turned them off until 0.2). The hook logs `request.capabilities.tools`. Checks, with a Claude agent in `default` and `bypassPermissions`:
   - whether the tool is delivered, and the name the agent sees;
   - whether a call asks for permission;
   - whether an unconnected agent is reopened when the plugin reloads;
   - registering the hook at once and after a delay, and whether the tools survive a plugin reload;
   - what `reload()` costs an idle agent: its conversation, the time, and its background shells. If it is disruptive, connect skips the reload and tools arrive at the next natural open, since the messages name both ways.
   OpenCode can't log in inside the test home, and credentials are not copied there, so it stays untested and Claude decides. A result against option A goes back to the user.
2. **Pane spike, headless half.** A Node script against a `--no-window` viewer the plugin starts on the test daemon:
   - fetch and inline the page;
   - send writes (`POST`, `PUT`, `DELETE`) with Node `fetch`;
   - read `/v1/events`;
   - measure the largest `/v1/view` answer against the 4 MB message limit.
3. **Pane spike, rendering half.** This needs the real app. First check whether the app can add the test daemon as a host. If it can't, ask the user before installing anything on the live daemon: a separate plugin id with no hooks, with 0.1.2 left alone. The phone check needs the user.

## Spike results (2026-12-17)

**Tools spike** (scratchpad `spike/spike-tools.mjs`, `spike-bg.mjs`). Throwaway daemon with Paseo tools on and every built-in group off. Three Claude Haiku agents.
- **Delivery.** The hook got `capabilities.tools: true` for every Claude session. A connected agent saw the tool as `mcp__paseo__rr_spike_echo`, loaded on demand through Claude's tool search, and called it.
- **Permission.** None was asked, even in `default` mode.
- **Reload on connect.** `ref.reload()` of an idle agent took 0.6 s, and the agent still remembered its conversation. **It killed the agent's background shell** (`sleep 600`).
  - `listAgentBackgroundWork` (the plugin's `ref.backgroundWork.list()`) lists such a shell as `{kind:"shell", command, canStop}`, so the plugin can tell beforehand.
- **Plugin reload.** The hook reran with `reason:"refresh"` for every open agent. The unconnected agent was not reopened, since its tools didn't change. The connected agent kept its tool.
- **Late registration.** Registering the hook 2 s after start, as the plugin does, made no difference.
- **Not tested.** OpenCode, which has no login inside the test home.
- **Verdict:** option A holds, with the reload rule above.

**Pane spike, headless half** (scratchpad `spike/spike-pane.mjs`). A `review-relay --no-window` viewer in an isolated repository, reached from Node.
- **The page.** `/` names four files: `icon.svg`, `style.css`, `highlight/highlight.min.js` and `app.js`. Together they are 219 KB.
- **The API.** `/v1/session` has no version field.
- **Writes.** Add, reply, edit, resolve, the overall comment and delete all succeed from Node. A request with an `Origin` header is refused with 403, so the bridge must never send one.
- **Events.** `/v1/events` gives one `state` event per change.
- **Branch view.** `--branch` found the base from `origin`'s default branch and listed committed and uncommitted changes.
- **Size.** `/v1/view` of a new 20,000-line file is 2.1 MB, about half of `HtmlFrame`'s 4 MB per message. The bridge splits larger answers into chunks.

**Pane spike, rendering half.** Not done: it needs the real app.

Releases:
- **0.2.0:** the binary download, the agent tools, and the `body.error` fix. Both features are server-side and testable end to end.
- **0.3.0:** the viewer pane. It is the largest piece and depends on spike 1 in the real app.
- Agent tools go through the watcher. The pane goes through the viewer process the plugin already runs. Neither opens a port the app must reach.

Each release adds end-to-end checks. The end-to-end config turns Paseo tools on for 0.2, with every built-in group off, as in the tools spike; plugin tools follow that switch.
- the tools reply and resolve, and refuse an unconnected agent;
- a download into the test home against a local file server with a matching and a wrong checksum;
- the pane's request RPC and event subscription;
- that a 2.1 MB `/v1/view` answer passes through the plugin RPC as well as the frame.

## Decisions (2026-12-17)

1. Tools go to connected agents only (option A).
2. A downloaded binary comes before `PATH` in the lookup.
3. The browser-tab viewer stays as the fallback for apps without `HtmlFrame`.

## Ideas from DevHub

DevHub is Review Relay's own front-end for statiolake's DevHub (`devhub/` in RR; read: its README, `src/ui/frame.ts`, `src/ui/review.ts`, `src/machine/protocol.ts`).
- **Its model differs from ours.**
  - The binary serves only the diff: files, views and marks.
  - Comments live in DevHub's storage as pending or sent.
  - "Send review" sends the pending comments and the overall comment as one message to an agent the person picks. The agent answers in its chat, never in the review.
- **We keep our model**, with threads answered in place, because that is what makes VS Code show the agent's replies.

Taken, since neither adds state to the plugin:
- **The theme.** DevHub hands its theme to the page at start (`Hello.theme`). The pane passes Paseo's colours and light or dark mode into the frame, so the viewer matches the app. This lives in the shim and the panel only.
- **The agent chip.** DevHub shows the agent a send goes to as a chip that opens it. The pane shows "Connected to <agent>": `review.viewer.page` also returns the root's connected agent (id and title), which `Connections` already keeps per root, and the event subscription repeats it when it changes. A press opens the agent's tab (`navigation.openAgent`), and with no agent connected it says to run `/review-relay` in one.

Not taken:
- **Pending and sent per thread, and a "Send review" step.** These would need new state, and auto and manual mode already cover sending.
- **Questions that skip the quiet time.** VS Code comments carry no question flag, and it would add a path to the sender.
- **Picking the agent inside the page.** `/review-relay` in the agent stays the one way to connect.
- **The narrow layout.** That's the page's own work, which we don't fork.
- **"Review this file".** Paseo gives a plugin no current editor file and cursor.
- **Comments on picked browser elements.**

## Checks that guard the VS Code workflow

The end-to-end test already posts comments as `source:"human"` through the review server, as VS Code does, and checks they reach the agent. 0.2 adds:
- A reply made with `review_relay_reply` appears in `GET /v1/comments` as an agent reply on that thread, which is what VS Code reads. It doesn't make the plugin send a new message, since its last comment is the agent's.
- With tools on, a comment posted afterwards still arrives in one batched message, and the message still names the command line.

0.3 adds:
- A comment written in the pane is `source:"human"`, and reaches the agent like one from VS Code.

## Built in 0.2.0

Built by two delegated agents in worktrees, each diff reviewed against this plan, then merged into `review-relay-0.2`.

**Agent tools** as designed in section 2: five `review_relay_*` tools, attached in `agent.open.before` to interactive sessions with tools and stored Review Relay state; `ensureRestored` before every check; writes always as the agent; reload on connect only when the agent is idle with no background work. Known limitation: the idle check and the reload are two calls, so a turn the user starts between them is interrupted; `reload()` in the 0.21.3 SDK has no only-if-idle option.

**Binary download** as designed in section 3, with these differences:
- The release archives are GNU tar (magic `ustar␠␠\0`), not POSIX ustar. The first reader accepted only POSIX and refused the real archive; its unit tests built POSIX archives by hand, so only the end-to-end run, which serves the real release, found it. The reader now accepts both, and a unit test builds its archive with `tar --format=gnu`.
- Each `<binary> version` run inside the installer has a 15 s deadline. The download has 5 min overall and 120 s per read, and a download that fails or times out is aborted.
- A `bin/<pin>` folder whose binary doesn't work is replaced by the next install; the design left it in place, which made every retry fail.
- The real-binary unit test (`watcher.integration.test.ts`) is now opt-in, `REVIEW_RELAY_INTEGRATION=1`; the end-to-end test covers the real binary.
- Deferred to the first pin bump, since all three need a second version to matter: the popover showing both versions when the extension and a download differ, offering the new version after a bump, and "Remove old versions". The button doesn't show the download size.

**Error text fix.** The watcher reads `body.error` from the server's error answers, falling back to `message`.

**The other five archives:** the installer, with a stub version run, verified and extracted the real 0.12.0 archives of linux-arm64, darwin-amd64, darwin-arm64, windows-amd64 and windows-arm64 (the last two as `review-relay.exe`). Only the linux-amd64 binary was executed. This was a scratch run, not a committed test.

**Test results, 2026-12-18, after the PR review fixes:** typecheck clean; 190 unit tests, 189 pass and 1 skipped (the opt-in real-binary test); end-to-end 42 of 42, nothing left running. Two earlier end-to-end runs failed: one on the GNU tar reader above, one in the test's archive step, most likely a race, now avoided (see [review-relay-e2e.md](review-relay-e2e.md), step 3).

**End-to-end checks added** (see [review-relay-e2e.md](review-relay-e2e.md)): after `off`, the agent still has the tools until it reopens, and a call is refused; the start message and the batched message name the tools; in one turn the agent replies with `review_relay_reply` (the reply lands as the agent's) and resolves a thread with `review_relay_resolve`, with no shell call and no notification for either thread; a download with a wrong checksum installs nothing; the real pinned release installs into the test home and runs.

## Review log

In-house Engineer (GLM-5.3, high effort), 2026-12-17.

**Round 1: changes requested.** Every finding was checked against the sources and accepted:
- the viewer lease would have stopped a viewer still used by a browser tab;
- tools could be refused right after a daemon restart;
- a plain `HtmlFrame` import could break the whole client entry on an older app;
- the page's icon was missing;
- the end-to-end config needs tools on;
- events were not tied to a pane's kind;
- a pane had no recovery after its viewer stopped;
- `reply` couldn't move a thread.

**Round 2: approved.** Two nits were applied: a stale note in the spike section, and the event subscription following a restarted viewer.
