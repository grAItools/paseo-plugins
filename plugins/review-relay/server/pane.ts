// The viewer pane's server half (ADR 0019, option B2): the viewer page inlined into one HTML
// string with a shim, the page's `/v1` requests forwarded to the viewer process, and the viewer's
// SSE events relayed to the pane's subscription. Pure helpers are unit-tested in pane.test.ts.
import type { SubscriptionInput, SubscriptionEvent } from "@getpaseo/plugin";
import type { BranchCommit, ViewerAgent, ViewerComparison, ViewerRange, viewerEventsSubscription } from "../shared/contracts.ts";
import { branchCommits, Comparisons, targetOf, type Target } from "./comparison.ts";
import { type ViewKind, Viewers } from "./viewer.ts";

/** A `fetch` the pane uses to reach the viewer: Node's, in production. Never sends an `Origin` header. */
export type PaneFetch = (url: string, init?: RequestInit) => Promise<Response>;

/** How the pane finds a viewer's URL for a workspace: resolves the root, reuses or starts nothing. */
export interface PaneDeps {
  fetch?: PaneFetch;
  /** Resolves a review root for a workspace id, as connect does; rejects when unknown. */
  resolveRoot(workspaceId: string): Promise<string>;
  /** The binary to start a viewer with; null when none is found. */
  resolveBinary(): Promise<string | null>;
  /** The root's connected agent, with a current title from Paseo. */
  connectedAgent(root: string): Promise<ViewerAgent | null>;
  /** Connection changes for the agent chip; the listener receives the changed root. */
  onConnectionChange(listener: (root: string) => void): () => void;
  /** Reads what the branch view compares; git in the root, in production. */
  comparisons?: Pick<Comparisons, "read">;
  /** Lists the branch's commits since a commit; git in the root, in production. */
  commits?: (root: string, base: string) => Promise<{ commits: BranchCommit[]; more: boolean }>;
  /** Where the SSE reader writes real warnings, for the plugin log. */
  log?(line: string): void;
  /** Timers, for tests. */
  setTimeout?: (fn: () => void, ms: number) => { unref?(): void };
}

// ---- The allowlist (every call the viewer page makes; read from its served app.js) -------------

const ID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

const ALLOWED: readonly (readonly [string, RegExp])[] = [
  ["GET", /^\/v1\/session$/],
  ["GET", /^\/v1\/files$/],
  ["GET", /^\/v1\/comments$/],
  ["GET", /^\/v1\/view$/],
  ["GET", /^\/v1\/instructions$/],
  ["POST", /^\/v1\/comments$/],
  ["POST", new RegExp(`^/v1/comments/${ID}/replies$`)],
  ["PATCH", new RegExp(`^/v1/comments/${ID}$`)],
  ["PUT", new RegExp(`^/v1/comments/${ID}/resolved$`)],
  ["DELETE", new RegExp(`^/v1/comments/${ID}$`)],
  ["PUT", /^\/v1\/overall$/],
  ["PUT", /^\/v1\/reviewed$/],
  ["DELETE", /^\/v1\/reviewed$/],
  ["PUT", /^\/v1\/layout$/],
  ["DELETE", /^\/v1\/comments$/],
  ["DELETE", /^\/v1\/review$/],
];

/** The path without its query: allowlist rules match the path only. */
export function withoutQuery(path: string): string {
  return path.split("?", 1)[0]!;
}

/** True when the method and path are ones the page uses. */
export function allowedRequest(method: string, path: string): boolean {
  return ALLOWED.some(([allowedMethod, pattern]) => allowedMethod === method && pattern.test(withoutQuery(path)));
}

/** The query keys the page uses, both on `/v1/view`. */
const PAGE_QUERY = ["path", "full"];

/**
 * The page's path with the diff arguments of `range` added where the viewer draws or marks a diff
 * (ADR 0029). Review Relay hands `args` to `git diff` as they are, options such as `--output`
 * included, so only this function may set them, and any key the page has no use for is refused.
 */
export function rangedPath(path: string, range?: ViewerRange): string {
  // Parsed the way fetch parses it: a check of the raw text could miss what fetch then sends.
  const url = new URL(path, "http://viewer.invalid");
  const refused = [...url.searchParams.keys()].find((key) => !PAGE_QUERY.includes(key));
  if (refused !== undefined) throw new Error(`the viewer pane refuses the query key ${JSON.stringify(refused)}`);
  if (range && /^\/v1\/(files|view|reviewed)$/.test(url.pathname)) {
    url.searchParams.set("args", JSON.stringify(range.head === null ? [range.base] : [range.base, range.head]));
  }
  return `${url.pathname}${url.search}`;
}

/**
 * True for a write that a range of older commits cannot take. A comment stores its line in the file
 * on disk and no commit, so one written on, or moved by, an older version lands on another line. Review
 * marks, the layout and the overall comment name no line.
 */
function refusedOnOldCommits(method: string, path: string): boolean {
  return method !== "GET" && !/^\/v1\/(reviewed|layout|overall)$/.test(withoutQuery(path));
}

/**
 * Forces `source: "human"` on every body the page writes to a comment endpoint. The API accepts it
 * and the viewer always sends it (facts.md F3); the bridge never lets a page claim to be an agent.
 */
export function forceHumanSource(method: string, path: string, body: unknown): unknown {
  const writesComment =
    (method === "POST" && (/^\/v1\/comments$/.test(withoutQuery(path)) || /\/replies$/.test(withoutQuery(path)))) ||
    (method === "PATCH" && /^\/v1\/comments\//.test(withoutQuery(path)));
  if (!writesComment || typeof body !== "object" || body === null || Array.isArray(body)) return body;
  return { ...(body as Record<string, unknown>), source: "human" };
}

// ---- Page inlining -----------------------------------------------------------------------------

/** The four files the page names: fetched from the viewer, in this order. */
export const PAGE_ASSETS = ["icon.svg", "style.css", "highlight/highlight.min.js", "app.js"] as const;

const MIME: Record<string, string> = { svg: "image/svg+xml", css: "text/css", js: "text/javascript" };

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Inlines the viewer page: each named stylesheet and script becomes its contents (the icon as a
 * `data:` URL), and `shim` is placed immediately before the `app.js` script so it can replace
 * `fetch` and `EventSource` first. Throws, naming the file, when the page names a file we do not
 * know: a renamed asset in a later Review Relay must fail loudly (roadmap risk, and ADR 0019).
 */
export function inlinePage(html: string, files: { path: string; body: string }[], shim: string): string {
  const byPath = new Map(files.map((file) => [file.path, file.body]));

  // Every link's href: the icon (rel="icon") and the stylesheet alike, so a renamed icon fails too.
  const hrefs = [...html.matchAll(/<link\b[^>]*>/gi)]
    .map((tag) => /href=["']([^"']+)["']/i.exec(tag[0])?.[1])
    .filter((href): href is string => Boolean(href));
  const srcs = [...html.matchAll(/<script\b[^>]*>/gi)]
    .map((tag) => /src=["']([^"']+)["']/i.exec(tag[0])?.[1])
    .filter((src): src is string => Boolean(src));
  const named = [...hrefs, ...srcs];
  const unexpected = named.filter((name) => !(PAGE_ASSETS as readonly string[]).includes(name));
  if (unexpected.length > 0) throw new Error(`the viewer page names unknown files: ${unexpected.join(", ")}`);
  const missing = named.filter((name) => !byPath.has(name));
  if (missing.length > 0) throw new Error(`the viewer page names ${missing.join(", ")}, which was not fetched`);

  const bodyOf = (path: string) => {
    const body = byPath.get(path);
    if (body === undefined) throw new Error(`the viewer page names ${path}, which was not fetched`);
    return body;
  };

  let out = html;
  for (const href of hrefs) {
    const tag = new RegExp(`<link\\b[^>]*href=["']${escapeRegExp(href)}["'][^>]*>`, "i");
    if (href === "icon.svg") {
      out = out.replace(tag, `<link rel="icon" href="data:${MIME.svg};base64,${Buffer.from(bodyOf(href), "utf8").toString("base64")}">`);
    } else {
      out = out.replace(tag, () => `<style>\n${bodyOf(href)}\n</style>`);
    }
  }
  for (const src of srcs) {
    const tag = new RegExp(`<script\\b[^>]*src=["']${escapeRegExp(src)}["'][^>]*>\\s*</script>`, "i");
    out = out.replace(tag, () => {
      // The shim goes right before app.js.
      const contents = `${src === "app.js" ? `${shim}\n` : ""}${bodyOf(src)}`;
      return `<script>\n${contents}\n</script>`;
    });
  }
  return out;
}

// ---- The service -------------------------------------------------------------------------------

/**
 * Serves the pane's page and request RPCs and its event subscription. One instance lives as long
 * as the plugin. The page is cached per viewer process (a restart drops it); requests and events
 * are never cached.
 */
export class ViewerPane {
  private readonly viewers: Viewers;
  private readonly deps: PaneDeps;
  private readonly fetcher: PaneFetch;
  private readonly comparisons: Pick<Comparisons, "read">;
  private readonly commitsSince: NonNullable<PaneDeps["commits"]>;
  /** Root -> its target's name: a file list of a range does not carry it. Fixed when a viewer starts. */
  private readonly targetNames = new Map<string, string>();
  /** Roots whose last comparison failed: the page polls, so each failure is logged once. */
  private readonly comparisonFailed = new Set<string>();
  /** root+kind -> inlined page, dropped when the viewer process for it restarts. */
  private readonly pages = new Map<string, Promise<string>>();

  constructor(viewers: Viewers, deps: PaneDeps) {
    this.viewers = viewers;
    this.deps = deps;
    this.fetcher = deps.fetch ?? ((url, init) => fetch(url, init));
    this.comparisons = deps.comparisons ?? new Comparisons();
    this.commitsSince = deps.commits ?? ((root, base) => branchCommits(root, base));
    viewers.pageCache = this.pages;
  }

  /**
   * The inlined page and connected agent for the workspace's review root and kind. Every call
   * acquires or renews this pane's lease, even when HTML comes from the process cache. Recovery
   * uses the same call: a stopped process gets a new cache entry and a newly loaded frame.
   */
  async page(
    workspaceId: string,
    kind: ViewKind,
    leaseId: string,
  ): Promise<{ html: string; agent: ViewerAgent | null }> {
    const root = await this.deps.resolveRoot(workspaceId);
    const binaryPath = await this.deps.resolveBinary();
    if (!binaryPath) throw new Error("no review-relay binary found");
    const url = await this.viewers.acquire(root, binaryPath, kind, leaseId);
    const key = `${kind}\0${root}`;
    let built = this.pages.get(key);
    if (!built) {
      built = this.buildPage(url);
      built.catch(() => {
        if (this.pages.get(key) === built) this.pages.delete(key);
      });
      this.pages.set(key, built);
    }
    const [html, agent] = await Promise.all([built, this.currentAgent(root)]);
    return { html, agent };
  }

  private async buildPage(url: string): Promise<string> {
    const base = url.endsWith("/") ? url : `${url}/`;
    const index = await this.fetchText(base, "/");
    const bodies = await Promise.all(PAGE_ASSETS.map((asset) => this.fetchText(base, `/${asset}`)));
    return inlinePage(
      index,
      PAGE_ASSETS.map((path, i) => ({ path, body: bodies[i]! })),
      SHIM,
    );
  }

  private async currentAgent(root: string): Promise<ViewerAgent | null> {
    try {
      return await this.deps.connectedAgent(root);
    } catch (error) {
      // Agent metadata is decoration, not a reason to lose an otherwise usable review.
      this.deps.log?.(`pane agent lookup failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /** Renews without starting a viewer, or releases the lease on unmount. */
  async lease(
    workspaceId: string,
    kind: ViewKind,
    leaseId: string,
    action: "renew" | "release",
  ): Promise<{ ok: true; running?: boolean }> {
    const root = await this.deps.resolveRoot(workspaceId);
    if (action === "renew") return { ok: true, running: this.viewers.renew(root, kind, leaseId) };
    await this.viewers.release(root, kind, leaseId);
    return { ok: true };
  }

  private async fetchText(base: string, path: string): Promise<string> {
    const response = await this.fetcher(base + path.slice(1));
    if (!response.ok) throw new Error(`fetching ${path} from the viewer: HTTP ${response.status}`);
    return response.text();
  }

  /**
   * Forwards one of the page's `/v1` requests to the workspace's viewer, after the allowlist and
   * `source: "human"` forcing. Returns the viewer's status and body; only a bridge failure (no
   * viewer, a refused request, a dead process) rejects. A file list also carries what it compares
   * (ADR 0028). With `range`, the branch view shows only that part of the branch (ADR 0029).
   */
  async request(
    workspaceId: string,
    kind: ViewKind,
    method: string,
    path: string,
    body: unknown,
    range?: ViewerRange,
  ): Promise<{ status: number; body: unknown; comparison?: ViewerComparison | null }> {
    const root = await this.deps.resolveRoot(workspaceId);
    const url = this.viewers.peek(root, kind);
    if (!url) throw new Error("the viewer is not running; reload its page");
    if (!allowedRequest(method, path)) throw new Error(`the viewer pane refuses ${method} ${path}`);
    const shown = kind === "branch" ? range : undefined;
    const forwarded = rangedPath(path, shown);
    const oldCommits = shown !== undefined && shown.head !== null;
    if (oldCommits && refusedOnOldCommits(method, path)) {
      // An answer, not a rejection: the page shows it, while a rejection reloads the page.
      return { status: 409, body: { error: "older commits are read-only: show changes up to now to comment" } };
    }
    const response = await this.fetcher(`${url.replace(/\/$/, "")}${forwarded}`, {
      method,
      ...(body === undefined
        ? {}
        : { body: JSON.stringify(forceHumanSource(method, path, body)), headers: { "content-type": "application/json" } }),
    });
    const answer = { status: response.status, body: await parseBody(response) };
    if (method !== "GET") return answer;
    if (oldCommits && withoutQuery(path) === "/v1/comments") return { ...answer, body: withoutComments(answer.body) };
    if (withoutQuery(path) !== "/v1/files") return answer;
    const comparison = await this.comparison(root, url, answer.body, shown);
    return comparison === undefined ? answer : { ...answer, comparison };
  }

  /**
   * What a file list compares: null for nothing, undefined while git has not answered yet. Never
   * rejects: the line is no reason to lose the list.
   */
  private async comparison(
    root: string,
    url: string,
    body: unknown,
    range?: ViewerRange,
  ): Promise<ViewerComparison | null | undefined> {
    try {
      const target = range ? await this.rangeTarget(root, url, range) : targetOf(body);
      if (!target) return null;
      if (!range) this.targetNames.set(root, target.name);
      const comparison = await this.comparisons.read(root, target, range);
      this.comparisonFailed.delete(root);
      return comparison;
    } catch (error) {
      if (!this.comparisonFailed.has(root)) {
        this.comparisonFailed.add(root);
        this.deps.log?.(`pane comparison failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      return null;
    }
  }

  /** The branch's target for a range, whose own file list names only the range's base. */
  private async rangeTarget(root: string, url: string, range: ViewerRange): Promise<Target | null> {
    const name = this.targetNames.get(root);
    if (name !== undefined) return { name, commit: range.base };
    // Only after a plugin restart under an open pane: any other pane listed the whole branch first.
    const target = await this.branchTarget(url);
    if (target) this.targetNames.set(root, target.name);
    return target;
  }

  /** The target of the whole branch, from a file list without a range. */
  private async branchTarget(url: string): Promise<Target | null> {
    const response = await this.fetcher(`${url.replace(/\/$/, "")}/v1/files`);
    const body = await parseBody(response);
    if (!response.ok) throw new Error((body as { error?: string } | null)?.error ?? `HTTP ${response.status}`);
    return targetOf(body);
  }

  /** The branch's commits for the picker, newest first; `more` when the oldest are left out. */
  async commits(workspaceId: string): Promise<{ commits: BranchCommit[]; more: boolean }> {
    const root = await this.deps.resolveRoot(workspaceId);
    const url = this.viewers.peek(root, "branch");
    if (!url) throw new Error("the viewer is not running; reload its page");
    // Asked anew: a rebase or a fetch moves the merge base while a range is shown.
    const target = await this.branchTarget(url);
    if (!target) throw new Error("this branch is compared with nothing");
    return this.commitsSince(root, target.commit);
  }

  /**
   * Serves the event subscription: reads the viewer's `/v1/events` SSE and pushes `open`, `state`
   * and `navigate` events. Starts no viewer — it polls for the one `review.viewer.page` started,
   * and follows a restarted viewer by reading the stream again when it ends. Stays open until
   * `signal` aborts.
   */
  async events(
    input: SubscriptionInput<typeof viewerEventsSubscription>,
    context: { push(event: SubscriptionEvent<typeof viewerEventsSubscription>): Promise<void>; signal: AbortSignal },
  ): Promise<() => void> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (context.signal.aborted) abort();
    else context.signal.addEventListener("abort", abort, { once: true });
    const forwarded = { push: context.push, signal: controller.signal };
    void this.followEvents(input, forwarded);
    let disposed = false;
    let stopAgent: (() => void) | undefined;
    void this.followAgent(input, forwarded, (stop) => {
      if (disposed) stop();
      else stopAgent = stop;
    });
    return () => {
      disposed = true;
      controller.abort();
      context.signal.removeEventListener("abort", abort);
      stopAgent?.();
    };
  }

  /** Publishes subsequent agent changes; the page RPC supplies the initial agent without an event race. */
  private async followAgent(
    input: SubscriptionInput<typeof viewerEventsSubscription>,
    context: { push(event: SubscriptionEvent<typeof viewerEventsSubscription>): Promise<void>; signal: AbortSignal },
    onCleanup: (cleanup: () => void) => void,
  ): Promise<void> {
    if (context.signal.aborted) return;
    let root: string;
    try {
      root = await this.deps.resolveRoot(input.workspaceId);
    } catch {
      return;
    }
    if (context.signal.aborted) return;
    let active = true;
    let publishing = Promise.resolve();
    const publish = () => {
      publishing = publishing.then(async () => {
        if (!active || context.signal.aborted) return;
        const agent = await this.currentAgent(root);
        if (active && !context.signal.aborted) await context.push({ name: "agent", data: agent });
      });
    };
    const unsubscribe = this.deps.onConnectionChange((changedRoot) => {
      if (changedRoot === root) publish();
    });
    const stop = () => {
      active = false;
      unsubscribe();
    };
    onCleanup(stop);
    context.signal.addEventListener("abort", stop, { once: true });
  }

  private async followEvents(
    input: SubscriptionInput<typeof viewerEventsSubscription>,
    context: { push(event: SubscriptionEvent<typeof viewerEventsSubscription>): Promise<void>; signal: AbortSignal },
  ): Promise<void> {
    const { workspaceId, kind } = input;
    const log = this.deps.log ?? (() => undefined);
    const wait = this.deps.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
    const retryMs = 1_000;
    while (!context.signal.aborted) {
      const url = await this.viewerUrlForEvents(workspaceId, kind, context.signal, wait);
      if (!url) break;
      if (context.signal.aborted) break;
      try {
        const response = await this.fetcher(`${url.replace(/\/$/, "")}/v1/events`, {
          headers: { accept: "text/event-stream" },
          signal: context.signal,
        });
        if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
        await this.relaySse(response.body, context, context.signal);
        log(`pane events: the viewer's stream ended; following a restart`);
      } catch (error) {
        if (context.signal.aborted) break;
        log(`pane events: ${error instanceof Error ? error.message : String(error)}`);
      }
      // The stream ended (viewer exit or restart) or failed: back off, then look for a viewer again.
      await new Promise<void>((resolve) => {
        wait(resolve, retryMs);
      });
      if (context.signal.aborted) break;
    }
  }

  /** The viewer's URL once one runs for the root, or null when the subscription ends first. */
  private async viewerUrlForEvents(workspaceId: string, kind: ViewKind, signal: AbortSignal, wait: (fn: () => void, ms: number) => void): Promise<string | null> {
    for (;;) {
      if (signal.aborted) return null;
      let root: string;
      try {
        root = await this.deps.resolveRoot(workspaceId);
      } catch {
        root = "";
      }
      const url = root ? this.viewers.peek(root, kind) : null;
      if (url) return url;
      await new Promise<void>((resolve) => {
        wait(resolve, 1_000);
      });
    }
  }

  /** Pushes one event per SSE `event:`/`data:` pair, plus `open` once the stream is live. */
  private async relaySse(
    body: ReadableStream<Uint8Array>,
    context: { push(event: SubscriptionEvent<typeof viewerEventsSubscription>): Promise<void> },
    signal: AbortSignal,
  ): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let sentOpen = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let at: number;
      while ((at = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        const name = /^event:\s*(\S+)/m.exec(block)?.[1];
        const data = /^data:\s*(.*)$/m.exec(block)?.[1];
        if (!name) continue;
        if (!sentOpen) {
          sentOpen = true;
          await context.push({ name: "open" });
        }
        let parsed: unknown;
        if (data !== undefined && data !== "") {
          try {
            parsed = JSON.parse(data);
          } catch {
            parsed = data;
          }
        }
        if (name === "state") await context.push({ name: "state" });
        else if (name === "navigate") await context.push({ name: "navigate", ...(parsed === undefined ? {} : { data: parsed }) });
      }
      if (signal.aborted) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  }
}

/** A review without its comments: their lines are those of the files on disk, not of older commits. */
function withoutComments(body: unknown): unknown {
  return typeof body === "object" && body !== null && "comments" in body ? { ...body, comments: [] } : body;
}

/** The viewer's answer body: parsed JSON when it is JSON, the raw text otherwise. */
async function parseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// ---- The shim, inlined into the page right before app.js ---------------------------------------

/**
 * Runs inside the HtmlFrame. Replaces `window.fetch` for `/v1/…` with postMessage round trips,
 * `EventSource('/v1/events')` with a host-fed stand-in, and `navigator.clipboard.writeText` with a
 * forwarded copy. Protocol `review-relay-pane` v1, all messages `{v: 1, type, …}`:
 *
 * page -> host: `hello` once the listener is up (the handshake the HtmlFrame doc comment asks
 *   for); `request {id, method, path, body}`; `clipboard {text}`.
 * host -> page: `ready` with the current `theme`; `theme` when Paseo's colours change;
 *   `response {id, status, body}` or `error {id, message}`; `event {name, data}`. Any of these may arrive sharded as
 *   `{shard: {id, count}, index, piece}` with JSON-text pieces, reassembled by concatenation.
 */
export const SHIM = String.raw`
(() => {
  if (window.__reviewRelayPane) return;
  window.__reviewRelayPane = true;
  const send = (message) => window.parent.postMessage({ v: 1, ...message }, "*");
  const pending = new Map();
  let nextId = 1;

  // Host messages, sharded when a body exceeds the frame's 4 MB per message.
  const hostListeners = [];
  const shards = new Map();
  window.addEventListener("message", (event) => {
    const message = event.data;
    if (!message || typeof message !== "object" || message.v !== 1) return;
    if (message.shard) {
      let pieces = shards.get(message.shard.id);
      if (!pieces) { pieces = []; shards.set(message.shard.id, pieces); }
      pieces[message.index] = message.piece;
      if (pieces.filter((piece) => piece !== undefined).length < message.shard.count) return;
      shards.delete(message.shard.id);
      deliver(JSON.parse(pieces.join("")));
      return;
    }
    deliver(message);
  });

  function deliver(message) {
    if (message.type === "response" || message.type === "error") {
      const settle = pending.get(message.id);
      if (settle) { pending.delete(message.id); settle(message); }
    } else if (message.type === "ready") {
      applyTheme(message.theme);
      hostReady.resolve();
    } else if (message.type === "theme") {
      applyTheme(message.theme);
    } else if (message.type === "event") {
      for (const listener of [...hostListeners]) listener(message);
    }
  }

  // Review Relay's embedded viewer has no DevHub Hello.theme hook. Keep that global for a page
  // that grows one, set color-scheme, and override only the base colours and Paseo variables.
  function applyTheme(theme) {
    if (!theme || !theme.colors) return;
    window.Hello = Object.assign({}, window.Hello, { theme });
    const doc = window.document;
    if (!doc) return;
    const root = doc.documentElement;
    root.dataset.paseoTheme = theme.mode;
    root.style.colorScheme = theme.mode;
    const values = {
      "--paseo-background": theme.colors.surface0,
      "--paseo-surface": theme.colors.surface1,
      "--paseo-raised": theme.colors.surface2,
      "--paseo-border": theme.colors.border,
      "--paseo-foreground": theme.colors.foreground,
      "--paseo-muted": theme.colors.foregroundMuted,
      "--paseo-accent": theme.colors.accent,
    };
    for (const [name, value] of Object.entries(values)) root.style.setProperty(name, value);
    if (doc.body) {
      doc.body.style.background = theme.colors.surface0;
      doc.body.style.color = theme.colors.foreground;
    }
  }

  // Older iOS/Android WebViews have Promise but no Promise.withResolvers.
  const hostReady = {};
  hostReady.promise = new Promise((resolve, reject) => {
    hostReady.resolve = resolve;
    hostReady.reject = reject;
  });
  send({ type: "hello" });

  // fetch: only the page's own /v1 calls cross the bridge; anything else stays native.
  const nativeFetch = window.fetch;
  window.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    if (!String(url).startsWith("/v1/")) return nativeFetch(input, init);
    const id = nextId++;
    const answer = {};
    answer.promise = new Promise((resolve, reject) => {
      answer.resolve = resolve;
      answer.reject = reject;
    });
    pending.set(id, (message) => {
      if (message.type === "response") answer.resolve(message);
      else answer.reject(new Error(message.message));
    });
    const body = init && init.body !== undefined ? JSON.parse(init.body) : undefined;
    send({ type: "request", id, method: (init && init.method) || "GET", path: url, body });
    const message = await answer.promise;
    return new Response(message.body === undefined ? null : JSON.stringify(message.body), {
      status: message.status,
      headers: { "content-type": "application/json" },
    });
  };

  // EventSource('/v1/events'): a stand-in fed by host events.
  class PaneEventSource {
    constructor() {
      this.readyState = 0;
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this._listeners = new Map();
      hostReady.promise.then(() => {
        this.readyState = 1;
        this._emit("open", undefined);
      });
      hostListeners.push((message) => {
        if (message.name === "state") this._emit("state", message.data);
        else if (message.name === "navigate") this._emit("navigate", message.data);
      });
    }
    addEventListener(name, listener) {
      if (!this._listeners.has(name)) this._listeners.set(name, []);
      this._listeners.get(name).push(listener);
    }
    removeEventListener(name, listener) {
      const list = this._listeners.get(name) || [];
      const at = list.indexOf(listener);
      if (at >= 0) list.splice(at, 1);
    }
    _emit(name, data) {
      const event = { type: name, data: data === undefined ? "{}" : JSON.stringify(data) };
      const handler = this["on" + name];
      if (typeof handler === "function") handler(event);
      for (const listener of [...(this._listeners.get(name) || [])]) listener(event);
    }
    close() { this.readyState = 2; }
  }
  window.EventSource = PaneEventSource;

  // Clipboard: the frame's sandbox has none.
  if (!navigator.clipboard || !navigator.clipboard.writeText) {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: (text) => { send({ type: "clipboard", text }); return Promise.resolve(); } },
      configurable: true,
    });
  }
})();
`;
