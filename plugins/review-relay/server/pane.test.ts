import assert from "node:assert/strict";
import looseAssert from "node:assert";
import test from "node:test";
import vm from "node:vm";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { allowedRequest, forceHumanSource, inlinePage, PAGE_ASSETS, type PaneDeps, rangedPath, SHIM, ViewerPane } from "./pane.ts";
import { type ViewerChild, Viewers } from "./viewer.ts";
import { shard } from "../client/viewer-shard.ts";
import { ViewerRange } from "../shared/contracts.ts";

// The shim runs inside a fresh vm realm whose objects (Array, Object) differ from this one, so the
// strict import's deepEqual fails on prototype identity: the loose one is the check for its values.
function looseDeepEqual(actual: unknown, expected: unknown, message?: string): void {
  looseAssert.deepEqual(actual, expected, message ?? "");
}

// A page shaped like the viewer's: two stylesheets (one the icon), two scripts.
const PAGE = `<!doctype html>
<html>
<head>
<link rel="icon" href="icon.svg">
<link rel="stylesheet" href="style.css">
</head>
<body>
<script src="highlight/highlight.min.js"></script>
<script src="app.js"></script>
</body>
</html>`;

const files = (overrides: Record<string, string> = {}) =>
  PAGE_ASSETS.map((path) => ({ path, body: overrides[path] ?? `contents of ${path};` }));

test("inlinePage inlines every named file and the shim before app.js", () => {
  const out = inlinePage(PAGE, files({ "app.js": "the app;" }), "/* shim */");
  assert.ok(!out.includes('href="style.css"'), "the stylesheet link is gone");
  assert.ok(!out.includes('src="app.js"'), "the app script tag is gone");
  assert.ok(out.includes("<style>\ncontents of style.css;\n</style>"), "style.css is inlined");
  assert.ok(out.includes("/* shim */\nthe app;"), "the shim precedes app.js contents");
  assert.ok(out.includes("data:image/svg+xml;base64,"), "the icon is a data URL");
  assert.ok(out.includes("contents of highlight/highlight.min.js;"), "highlight is inlined");
});

test("inlinePage places the shim only before app.js, not highlight", () => {
  const out = inlinePage(PAGE, files(), "SHIM()");
  assert.ok(out.indexOf("SHIM()") < out.indexOf("contents of app.js;"));
  assert.ok(out.indexOf("contents of highlight/highlight.min.js;") < out.indexOf("SHIM()"));
});

test("inlinePage fails loudly on a renamed asset", () => {
  const renamed = PAGE.replace("style.css", "styles.css");
  assert.throws(() => inlinePage(renamed, files(), "shim"), /names unknown files: styles\.css/);
});

test("inlinePage fails when a named file was not fetched", () => {
  assert.throws(() => inlinePage(PAGE, files().filter((file) => file.path !== "app.js"), "shim"), /app\.js, which was not fetched/);
});

test("inlinePage leaves nothing to fetch behind", () => {
  const out = inlinePage(PAGE, files(), "shim");
  assert.ok(!/href="(?!data:)/.test(out), "no non-data href remains");
  assert.ok(!/<script\b[^>]*src=/.test(out), "no script src remains");
});

test("the allowlist takes every call the page makes and nothing else", () => {
  const id = "0f79d3a2-6b68-4c9e-9d43-9a5f2f04b111";
  const allowed = [
    ["GET", "/v1/session"],
    ["GET", "/v1/files"],
    ["GET", "/v1/comments"],
    ["GET", "/v1/view?path=a.txt"],
    ["GET", "/v1/view?path=a.txt&full=1"],
    ["GET", "/v1/instructions"],
    ["POST", "/v1/comments"],
    ["POST", `/v1/comments/${id}/replies`],
    ["PATCH", `/v1/comments/${id}`],
    ["PUT", `/v1/comments/${id}/resolved`],
    ["DELETE", `/v1/comments/${id}`],
    ["PUT", "/v1/overall"],
    ["PUT", "/v1/reviewed"],
    ["DELETE", "/v1/reviewed"],
    ["PUT", "/v1/layout"],
    ["DELETE", "/v1/comments"],
    ["DELETE", "/v1/review"],
  ];
  for (const [method, path] of allowed) assert.ok(allowedRequest(method, path), `${method} ${path}`);
  const refused = [
    ["GET", "/v1/events"],
    ["POST", "/v1/session"],
    ["GET", "/"],
    ["DELETE", `/v1/comments/${id}/replies`],
    ["PATCH", "/v1/comments"],
    ["GET", `/v1/comments/${id}`],
    ["PUT", "/v1/../etc/passwd"],
    ["PATCH", "/v1/comments/not-a-uuid"],
    ["DELETE", "/v1/comments/short-id"],
    ["TRACE", "/v1/comments"],
  ];
  for (const [method, path] of refused) assert.ok(!allowedRequest(method, path), `${method} ${path}`);
});

test("comment writes get source: human forced", () => {
  assert.deepEqual(forceHumanSource("POST", "/v1/comments", { path: "a.txt", line: 1, body: "x", source: "agent" }), {
    path: "a.txt",
    line: 1,
    body: "x",
    source: "human",
  });
  assert.deepEqual(forceHumanSource("POST", "/v1/comments/0f79d3a2-6b68-4c9e-9d43-9a5f2f04b111/replies", { body: "y" }), {
    body: "y",
    source: "human",
  });
  assert.deepEqual(forceHumanSource("PATCH", "/v1/comments/0f79d3a2-6b68-4c9e-9d43-9a5f2f04b111", { body: "z" }), {
    body: "z",
    source: "human",
  });
});

test("reads and non-comment writes keep their body", () => {
  assert.deepEqual(forceHumanSource("GET", "/v1/comments", { source: "agent" }), { source: "agent" });
  assert.deepEqual(forceHumanSource("PUT", "/v1/overall", { overall: "x" }), { overall: "x" });
  assert.equal(forceHumanSource("POST", "/v1/comments", undefined), undefined);
  assert.deepEqual(forceHumanSource("POST", "/v1/comments", ["array"]), ["array"]);
});

test("the real shim reassembles client shards byte for byte", async () => {
  const window = fakeWindow();
  runShim(window);
  const pending = window.fetch("/v1/view?path=quotes.ts");
  await settle();
  const request = posted<{ type: "request"; id: number }>(window, "request");
  const message = { v: 1 as const, type: "response" as const, id: request.id, status: 200, body: "评审😀\"\\".repeat(400_000) };
  for (const piece of shard(message)) post(window, piece);
  const response = await pending;
  looseDeepEqual(await response.text(), JSON.stringify(message.body));
});

// ---- ViewerPane.page, served by a fake viewer --------------------------------------------------

class FakeViewerChild extends EventEmitter implements ViewerChild {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
}

/** A Viewers whose spawn fakes the process, and a fetch that serves a small viewer. */
function paneHarness(
  overrides: Pick<PaneDeps, "comparisons" | "commits" | "log"> & { answer?: (path: string) => string | undefined } = {},
) {
  const spawned: FakeViewerChild[] = [];
  const connectionListeners = new Set<(root: string) => void>();
  let agent: { id: string; title: string } | null = { id: "agent-a", title: "Review agent" };
  const viewers = new Viewers({
    spawn: (_command, _args, _options) => {
      const child = new FakeViewerChild();
      spawned.push(child);
      return child;
    },
    terminate: async () => undefined,
    startTimeoutMs: 500,
  });
  const fetched: string[] = [];
  /** Each `/v1` request as sent: method, path, and the diff arguments if it has any. */
  const sent: string[] = [];
  const pane = new ViewerPane(viewers, {
    // The page's asset bodies are the fetch count, not their content, that this harness checks.
    fetch: async (url, init) => {
      const { pathname: path, searchParams } = new URL(url);
      fetched.push(path);
      if (path.startsWith("/v1/")) sent.push([init?.method ?? "GET", path, searchParams.get("args")].filter(Boolean).join(" "));
      const body = overrides.answer?.(path) ?? (path === "/" ? PAGE : path.includes("icon") ? "<svg/>" : `/* ${path} */`);
      return new Response(body, { status: 200 });
    },
    resolveRoot: async (workspaceId) => {
      if (workspaceId === "ws") return "/repo";
      throw new Error(`unknown workspace ${workspaceId}`);
    },
    resolveBinary: async () => "/bin/review-relay",
    connectedAgent: async () => agent,
    onConnectionChange: (listener) => {
      connectionListeners.add(listener);
      return () => connectionListeners.delete(listener);
    },
    ...(overrides.comparisons ? { comparisons: overrides.comparisons } : {}),
    ...(overrides.commits ? { commits: overrides.commits } : {}),
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  const printed = new Set<FakeViewerChild>();
  /** Waits for the newest unstarted viewer and prints its URL, as the binary's first stdout line. */
  const startViewer = async () => {
    for (let at = 0; at < 100; at += 1) {
      const child = spawned.find((entry) => !printed.has(entry));
      if (child) {
        printed.add(child);
        child.stdout.write(`http://127.0.0.1:${9 + printed.size}/\n`);
        return;
      }
      await settle();
    }
    throw new Error("no viewer to start");
  };
  const changeAgent = (next: { id: string; title: string } | null) => {
    agent = next;
    for (const listener of connectionListeners) listener("/repo");
  };
  return { pane, viewers, spawned, fetched, sent, startViewer, changeAgent };
}

test("the first page is built once and served twice from the cache", async () => {
  const harness = paneHarness();
  const first = harness.pane.page("ws", "branch", "lease-a");
  await harness.startViewer();
  const { html, agent } = await first;
  assert.ok(html.includes("data:image/svg+xml;base64,PHN2Zy8+"), "the icon is inlined as a data URL");
  assert.deepEqual(agent, { id: "agent-a", title: "Review agent" });
  // The first page request fetched / and the four assets exactly once.
  assert.equal(harness.fetched.filter((path) => path === "/").length, 1);

  const second = await harness.pane.page("ws", "branch", "lease-a");
  assert.equal(second.html, html, "the cached page is the same string");
  assert.equal(harness.fetched.filter((path) => path === "/").length, 1, "no refetch on the second call");
  await harness.viewers.stop();
});

test("a viewer restart drops the cached page; the next call rebuilds it", async () => {
  const harness = paneHarness();
  const first = harness.pane.page("ws", "branch", "lease-a");
  await harness.startViewer();
  await first;
  // The viewer process exits and the next page call restarts it.
  harness.spawned[0]!.emit("exit", 0);
  const rebuilt = harness.pane.page("ws", "branch", "lease-a");
  await harness.startViewer();
  const { html } = await rebuilt;
  assert.ok(html.includes("data:image/svg+xml;base64,"), "the rebuilt page inlines the icon again");
  assert.equal(harness.fetched.filter((path) => path === "/").length, 2, "the restart refetched the page");
  await harness.viewers.stop();
});

test("requests do not revive a stopped viewer; page recovery acquires a new process", async () => {
  const harness = paneHarness();
  const first = harness.pane.page("ws", "branch", "lease-a");
  await harness.startViewer();
  await first;
  harness.spawned[0]!.emit("exit", 0);

  assert.equal(await harness.pane.lease("ws", "branch", "lease-a", "renew").then((answer) => answer.running), false);
  await assert.rejects(
    harness.pane.request("ws", "branch", "GET", "/v1/comments", undefined),
    /viewer is not running/,
  );
  assert.equal(harness.spawned.length, 1, "neither renewal nor a request started a process");

  const recovered = harness.pane.page("ws", "branch", "lease-a");
  await harness.startViewer();
  await recovered;
  assert.equal(harness.spawned.length, 2);
  await harness.pane.lease("ws", "branch", "lease-a", "release");
  await harness.viewers.stop();
});

test("the event subscription publishes agent changes without an initial event racing the page", async (t) => {
  const harness = paneHarness();
  const controller = new AbortController();
  const seen: { name: string; data?: unknown }[] = [];
  const cleanup = await harness.pane.events(
    { workspaceId: "ws", kind: "branch" },
    {
      signal: controller.signal,
      push: async (event) => {
        seen.push(event);
      },
    },
  );
  t.after(async () => {
    cleanup();
    await harness.viewers.stop();
  });
  const waitForEvents = async (count: number) => {
    for (let turn = 0; turn < 20 && seen.length < count; turn += 1) await settle();
    assert.equal(seen.length, count, "the agent event arrived");
  };
  for (let turn = 0; turn < 5; turn += 1) await settle();
  assert.deepEqual(seen, [], "the page response owns the initial agent");

  harness.changeAgent({ id: "agent-b", title: "Another agent" });
  await waitForEvents(1);
  assert.deepEqual(seen.at(-1), { name: "agent", data: { id: "agent-b", title: "Another agent" } });
  harness.changeAgent(null);
  await waitForEvents(2);
  assert.deepEqual(seen.at(-1), { name: "agent", data: null });
});

const MERGE_BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const FILES = { files: [], diff: { args: ["--merge-base", "origin/main"], base: { name: "origin/main", commit: MERGE_BASE } } };

/** A started pane whose viewer answers every `/v1` request with `body`. */
async function comparingPane(
  kind: "branch" | "files",
  body: unknown,
  comparisons: PaneDeps["comparisons"],
  commits?: PaneDeps["commits"],
) {
  const logged: string[] = [];
  const harness = paneHarness({
    comparisons,
    commits,
    log: (line) => logged.push(line),
    answer: (path) => (path.startsWith("/v1/") ? JSON.stringify(body) : undefined),
  });
  const page = harness.pane.page("ws", kind, "lease-a");
  await harness.startViewer();
  await page;
  return { ...harness, logged };
}

test("a branch file list carries its target and source; other answers carry neither", async (t) => {
  const source = { branch: "feature", commit: HEAD, uncommitted: true };
  const { pane, viewers } = await comparingPane("branch", FILES, {
    read: async (root, target) => (assert.equal(root, "/repo"), { target, source, commits: 3, gone: false }),
  });
  t.after(() => viewers.stop());
  assert.deepEqual(await pane.request("ws", "branch", "GET", "/v1/files", undefined), {
    status: 200,
    body: FILES,
    comparison: { target: { name: "origin/main", commit: MERGE_BASE }, source, commits: 3, gone: false },
  });
  assert.ok(!("comparison" in (await pane.request("ws", "branch", "GET", "/v1/comments", undefined))));
});

test("the files view compares nothing and runs no git", async (t) => {
  const { pane, viewers } = await comparingPane("files", { files: [], diff: null }, {
    read: async () => assert.fail("git ran"),
  });
  t.after(() => viewers.stop());
  assert.equal((await pane.request("ws", "files", "GET", "/v1/files", undefined)).comparison, null);
});

test("a git failure costs the comparison, not the file list, and is logged once", async (t) => {
  const { pane, viewers, logged } = await comparingPane("branch", FILES, {
    read: async () => Promise.reject(new Error("git is gone")),
  });
  t.after(() => viewers.stop());
  for (let poll = 0; poll < 3; poll += 1) {
    assert.deepEqual(await pane.request("ws", "branch", "GET", "/v1/files", undefined), { status: 200, body: FILES, comparison: null });
  }
  assert.deepEqual(logged, ["pane comparison failed: git is gone"]);
});

test("a file list goes out without a comparison while git has not answered", async (t) => {
  const { pane, viewers } = await comparingPane("branch", FILES, { read: async () => undefined });
  t.after(() => viewers.stop());
  assert.deepEqual(await pane.request("ws", "branch", "GET", "/v1/files", undefined), { status: 200, body: FILES });
});

const NO_COMPARISON: PaneDeps["comparisons"] = { read: async () => undefined };
const PART = { base: "c".repeat(40), head: null };
const OLD = { base: "c".repeat(40), head: "d".repeat(40) };

test("a range reaches every request that draws or marks the diff, and no other", async (t) => {
  const { pane, viewers, sent } = await comparingPane("branch", FILES, NO_COMPARISON);
  t.after(() => viewers.stop());
  await pane.request("ws", "branch", "GET", "/v1/files", undefined); // the branch's target is known from here
  sent.length = 0;
  await pane.request("ws", "branch", "GET", "/v1/files", undefined, PART);
  await pane.request("ws", "branch", "GET", "/v1/view?path=a%26b.ts&full=1", undefined, PART);
  await pane.request("ws", "branch", "PUT", "/v1/reviewed", { path: "a", hash: "b" }, OLD);
  await pane.request("ws", "branch", "DELETE", "/v1/reviewed", undefined, { base: "HEAD", head: null });
  await pane.request("ws", "branch", "GET", "/v1/session", undefined, PART);
  assert.deepEqual(sent, [
    `GET /v1/files ["${PART.base}"]`,
    `GET /v1/view ["${PART.base}"]`,
    `PUT /v1/reviewed ["${OLD.base}","${OLD.head}"]`,
    `DELETE /v1/reviewed ["HEAD"]`,
    "GET /v1/session",
  ]);
  assert.match(rangedPath("/v1/view?path=a%26b.ts&full=1", PART), /^\/v1\/view\?path=a%26b\.ts&full=1&args=/);
});

test("the page cannot pass diff arguments of its own", async (t) => {
  const { pane, viewers, sent } = await comparingPane("branch", FILES, NO_COMPARISON);
  t.after(() => viewers.stop());
  const args = encodeURIComponent('["--output=/tmp/x"]');
  // Two are names that fetch turns into `args`; the last has a key the page never sends.
  for (const query of [`args=${args}`, `path=a&args=${args}`, `scope=${args}`, `%61rgs=${args}`, `ar\tgs=${args}`, `path=a;args=${args}&other=1`]) {
    await assert.rejects(pane.request("ws", "branch", "GET", `/v1/files?${query}`, undefined), /refuses the query key/, query);
    await assert.rejects(pane.request("ws", "branch", "GET", `/v1/files?${query}`, undefined, PART), /refuses the query key/, query);
  }
  assert.deepEqual(sent, []);
  assert.equal(rangedPath("/v1/view?path=a%26b.ts&full=1"), "/v1/view?path=a%26b.ts&full=1", "the page's own keys pass");
});

test("only full commit ids, and HEAD without an end, make a range", () => {
  for (const range of [PART, OLD, { base: "HEAD", head: null }]) assert.ok(ViewerRange.safeParse(range).success);
  for (const range of [
    { base: "--output=/tmp/x", head: null },
    { base: `${PART.base}\n--output=/tmp/x`, head: null },
    { base: "main", head: null },
    { base: PART.base, head: "HEAD" },
    { base: "HEAD", head: PART.base },
  ]) assert.ok(!ViewerRange.safeParse(range).success, JSON.stringify(range));
});

test("older commits show no comments and take none", async (t) => {
  const review = { overall: "note", comments: [{ id: "1", path: "a", line: 3 }] };
  const { pane, viewers, sent } = await comparingPane("branch", review, NO_COMPARISON);
  t.after(() => viewers.stop());
  const request = (method: string, path: string, range = OLD as typeof OLD | typeof PART) =>
    pane.request("ws", "branch", method, path, method === "GET" ? undefined : {}, range);
  assert.deepEqual((await request("GET", "/v1/comments")).body, { overall: "note", comments: [] });
  assert.deepEqual((await request("GET", "/v1/comments", PART)).body, review);
  sent.length = 0;
  for (const [method, path] of [["POST", "/v1/comments"], ["DELETE", "/v1/comments"], ["DELETE", "/v1/review"]] as const) {
    assert.equal((await request(method, path)).status, 409, `${method} ${path}`);
  }
  assert.deepEqual(sent, [], "a refused write never reaches the review");
  for (const path of ["/v1/overall", "/v1/layout", "/v1/reviewed"]) assert.equal((await request("PUT", path)).status, 200, path);
  assert.equal((await request("POST", "/v1/comments", PART)).status, 200);
});

test("a range keeps the branch's target name, asked for only when no list gave it", async (t) => {
  const names: string[] = [];
  const { pane, viewers, sent } = await comparingPane("branch", FILES, {
    read: async (_root, target, range) => (names.push(`${target.name} ${range?.base}`), undefined),
  });
  t.after(() => viewers.stop());
  await pane.request("ws", "branch", "GET", "/v1/files", undefined, PART);
  await pane.request("ws", "branch", "GET", "/v1/files", undefined, PART);
  assert.deepEqual(names, [`origin/main ${PART.base}`, `origin/main ${PART.base}`]);
  assert.deepEqual(sent, [`GET /v1/files ["${PART.base}"]`, "GET /v1/files", `GET /v1/files ["${PART.base}"]`]);
});

test("the commits are those since the whole branch's merge base", async (t) => {
  const listed = { commits: [{ commit: HEAD, parent: MERGE_BASE, subject: "one", date: "2026-12-24T12:00:00Z" }], more: false };
  const { pane, viewers } = await comparingPane("branch", FILES, NO_COMPARISON, async (root, base) => {
    assert.deepEqual([root, base], ["/repo", MERGE_BASE]);
    return listed;
  });
  t.after(() => viewers.stop());
  assert.deepEqual(await pane.commits("ws"), listed);
});

// ---- The shim, run in a fake frame -------------------------------------------------------------

/** What the shim needs of `window`; the fake frame posts host messages through `post`. */
interface FakeWindow {
  __reviewRelayPane: boolean | undefined;
  Hello?: { theme?: unknown };
  document?: {
    documentElement: {
      dataset: Record<string, string>;
      style: { colorScheme: string; setProperty(name: string, value: string): void; values?: Record<string, string> };
    };
    body: { style: { background: string; color: string } };
  };
  parent: { posted: unknown[]; postMessage(message: unknown): void };
  addEventListener(name: string, listener: (event: { data: unknown }) => void): void;
  listeners: Record<string, Array<(event: { data: unknown }) => void>>;
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  EventSource?: unknown;
  navigator: { clipboard?: { writeText(text: string): Promise<void> } };
}

/** The last host message of a shape, narrowed. */
function posted<T extends { type: string }>(window: FakeWindow, type: T["type"]): T {
  for (let at = window.parent.posted.length - 1; at >= 0; at -= 1) {
    const message = window.parent.posted[at]!;
    if (typeof message === "object" && message !== null && "type" in message && message.type === type) return message as T;
  }
  throw new Error(`no posted message of type ${type}`);
}

/** One macrotask: promises queued by the shim settle before this resolves. */
const settle = () => new Promise<void>((resolve) => queueMicrotask(() => resolve()));

function fakeWindow(): FakeWindow {
  const window: FakeWindow = {
    __reviewRelayPane: undefined,
    parent: { posted: [], postMessage(message: unknown) { window.parent.posted.push(message); } },
    listeners: {},
    // The shim only falls back to native fetch off /v1; the tests never take that path.
    fetch: () => {
      throw new Error("native fetch must not be called for /v1");
    },
    navigator: {},
    addEventListener(name, listener) {
      (window.listeners[name] ??= []).push(listener);
    },
  };
  return window;
}

function runShim(window: FakeWindow, PromiseImplementation: PromiseConstructor = Promise) {
  // Response is what the bridged fetch resolves with; the vm realm has no DOM globals.
  vm.runInNewContext(SHIM.replace(/^\n/, ""), { window, navigator: window.navigator, Promise: PromiseImplementation, Response }, { timeout: 2_000 });
}

/** Posts a host message into the shim as the frame would. */
function post(window: FakeWindow, message: unknown) {
  for (const listener of window.listeners.message ?? []) listener({ data: message });
}

test("the shim sends hello, and a ready answer resolves the EventSource's open", async () => {
  const window = fakeWindow();
  runShim(window);
  looseDeepEqual(window.parent.posted, [{ v: 1, type: "hello" }]);

  const PaneEventSource = window.EventSource as new () => {
    readyState: number;
    addEventListener(name: string, listener: (event: { data: string }) => void): void;
  };
  const source = new PaneEventSource();
  const seen: string[] = [];
  source.addEventListener("open", () => seen.push("open"));
  post(window, { v: 1, type: "ready" });
  await settle();
  await settle();
  looseDeepEqual(seen, ["open"]);
  assert.equal(source.readyState, 1);
});

test("the shim works without Promise.withResolvers on older WebViews", async () => {
  const window = fakeWindow();
  const LegacyPromise = function (executor: ConstructorParameters<PromiseConstructor>[0]) {
    return new Promise(executor);
  } as unknown as PromiseConstructor & { withResolvers: undefined };
  LegacyPromise.withResolvers = undefined;
  runShim(window, LegacyPromise);
  const pending = window.fetch("/v1/files");
  await settle();
  const request = posted<{ type: "request"; id: number }>(window, "request");
  post(window, { v: 1, type: "response", id: request.id, status: 200, body: { files: [] } });
  looseDeepEqual(await (await pending).json(), { files: [] });
});

test("the shim applies the host theme and exposes it as Hello.theme", async () => {
  const window = fakeWindow();
  const variables: Record<string, string> = {};
  window.document = {
    documentElement: {
      dataset: {},
      style: {
        colorScheme: "light",
        values: variables,
        setProperty(name, value) {
          variables[name] = value;
        },
      },
    },
    body: { style: { background: "", color: "" } },
  };
  runShim(window);
  const theme = {
    mode: "dark",
    colors: {
      surface0: "#101010",
      surface1: "#202020",
      surface2: "#303030",
      border: "#404040",
      foreground: "#eeeeee",
      foregroundMuted: "#aaaaaa",
      accent: "#8080ff",
    },
  };
  post(window, { v: 1, type: "ready", theme });
  looseDeepEqual(window.Hello, { theme });
  assert.equal(window.document.documentElement.dataset.paseoTheme, "dark");
  assert.equal(window.document.documentElement.style.colorScheme, "dark");
  assert.equal(variables["--paseo-background"], "#101010");
  assert.equal(variables["--paseo-accent"], "#8080ff");
  assert.equal(window.document.body.style.background, "#101010");
  assert.equal(window.document.body.style.color, "#eeeeee");
});

test("the shim bridges fetch to a postMessage round trip and back", async () => {
  const window = fakeWindow();
  runShim(window);
  const pending = window.fetch("/v1/files", { method: "GET" });
  await settle();
  const request = posted<{ type: "request"; id: number; method: string; path: string }>(window, "request");
  assert.equal(request.method, "GET");
  assert.equal(request.path, "/v1/files");

  post(window, { v: 1, type: "response", id: request.id, status: 200, body: { files: [{ path: "a.txt" }] } });
  const response = await pending;
  assert.equal(response.status, 200);
  looseDeepEqual(await response.json(), { files: [{ path: "a.txt" }] });
});

test("the shim turns an error answer into a rejected fetch", async () => {
  const window = fakeWindow();
  runShim(window);
  const pending = window.fetch("/v1/comments", { method: "POST", body: JSON.stringify({ body: "hi" }) });
  await settle();
  const request = posted<{ type: "request"; id: number; method: string; body: unknown }>(window, "request");
  assert.equal(request.method, "POST");
  looseDeepEqual(request.body, { body: "hi" });
  post(window, { v: 1, type: "error", id: request.id, message: "no viewer" });
  await assert.rejects(pending, /no viewer/);
});

test("the shim reassembles sharded host messages", async () => {
  const window = fakeWindow();
  runShim(window);
  const PaneEventSource = window.EventSource as new () => {
    addEventListener(name: string, listener: (event: { data: string }) => void): void;
  };
  const source = new PaneEventSource();
  const seen: unknown[] = [];
  source.addEventListener("navigate", (event) => seen.push(JSON.parse(event.data)));
  post(window, { v: 1, type: "ready" });

  const whole = JSON.stringify({ v: 1, type: "event", name: "navigate", data: { path: "a.txt", line: 3 } });
  const pieces = [whole.slice(0, 40), whole.slice(40, 80), whole.slice(80)];
  pieces.forEach((piece, index) => post(window, { v: 1, shard: { id: "s", count: pieces.length }, index, piece }));
  await settle();
  looseDeepEqual(seen, [{ path: "a.txt", line: 3 }]);
});

test("the shim forwards clipboard writes to the host", async () => {
  const window = fakeWindow();
  runShim(window);
  const clipboard = window.navigator.clipboard;
  assert.ok(clipboard, "the shim installed a clipboard");
  await clipboard.writeText("comment id");
  looseDeepEqual(window.parent.posted.at(-1), { v: 1, type: "clipboard", text: "comment id" });
});

test("the shim is idempotent when run twice", () => {
  const window = fakeWindow();
  runShim(window);
  const before = window.parent.posted.length;
  runShim(window);
  assert.equal(window.parent.posted.length, before, "the second run returns early");
});

test("the shim stays small and guards double installation", () => {
  assert.ok(SHIM.includes("window.__reviewRelayPane"));
  assert.ok(SHIM.length < 8_000, `shim stays small (${SHIM.length} bytes)`);
});
