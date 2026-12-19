// The viewer pane's server half (ADR 0019, option B2): the viewer page inlined into one HTML
// string with a shim, the page's `/v1` requests forwarded to the viewer process, and the viewer's
// SSE events relayed to the pane's subscription. Pure helpers are unit-tested in pane.test.ts.
import type { SubscriptionInput, SubscriptionEvent } from "@getpaseo/plugin";
import type { viewerEventsSubscription } from "../shared/contracts.ts";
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
  /** Where the SSE reader writes what happened, for the plugin log. */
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

// ---- Chunking ----------------------------------------------------------------------------------

/** Host-to-page messages are 4 MB at most in `HtmlFrame`; keep clear with 3.5 MB pieces. */
export const CHUNK_SIZE = 3.5 * 1024 * 1024;

/**
 * Splits one host-to-page message when its JSON exceeds `size` characters: the shim reassembles
 * `{shard: {id, count}, index, piece}` messages by concatenating the pieces in order. A message
 * that fits is returned alone. Pieces are raw JSON text, so concatenation is exact.
 */
export function chunkMessage(message: unknown, size = CHUNK_SIZE): unknown[] {
  const whole = JSON.stringify(message);
  if (whole === undefined || whole.length <= size) return [message];
  const id = Math.random().toString(36).slice(2);
  const pieces: string[] = [];
  for (let at = 0; at < whole.length; at += size) pieces.push(whole.slice(at, at + size));
  return pieces.map((piece, index) => ({ shard: { id, count: pieces.length }, index, piece }));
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
  /** root+kind -> inlined page, dropped when the viewer process for it restarts. */
  private readonly pages = new Map<string, Promise<string>>();

  constructor(viewers: Viewers, deps: PaneDeps) {
    this.viewers = viewers;
    this.deps = deps;
    this.fetcher = deps.fetch ?? ((url, init) => fetch(url, init));
    viewers.pageCache = this.pages;
  }

  /**
   * The inlined page for the workspace's review root and kind, starting the viewer when none runs.
   * The page is cached per viewer process: `Viewers.open` drops the entry when it restarts one.
   */
  async page(workspaceId: string, kind: ViewKind): Promise<string> {
    const root = await this.deps.resolveRoot(workspaceId);
    const key = `${kind}\0${root}`;
    const cached = this.pages.get(key);
    if (cached) return cached;
    const built = this.buildPage(root, kind);
    built.catch(() => this.pages.delete(key)); // a failure is not cached; the next call retries
    this.pages.set(key, built);
    return built;
  }

  private async buildPage(root: string, kind: ViewKind): Promise<string> {
    const binaryPath = await this.deps.resolveBinary();
    if (!binaryPath) throw new Error("no review-relay binary found");
    const url = await this.viewers.open(root, binaryPath, kind);
    const base = url.endsWith("/") ? url : `${url}/`;
    const index = await this.fetchText(base, "/");
    const bodies = await Promise.all(PAGE_ASSETS.map((asset) => this.fetchText(base, `/${asset}`)));
    return inlinePage(
      index,
      PAGE_ASSETS.map((path, i) => ({ path, body: bodies[i]! })),
      SHIM,
    );
  }

  private async fetchText(base: string, path: string): Promise<string> {
    const response = await this.fetcher(base + path.slice(1));
    if (!response.ok) throw new Error(`fetching ${path} from the viewer: HTTP ${response.status}`);
    return response.text();
  }

  /**
   * Forwards one of the page's `/v1` requests to the workspace's viewer, after the allowlist and
   * `source: "human"` forcing. Returns the viewer's status and body; only a bridge failure (no
   * viewer, a refused request, a dead process) rejects.
   */
  async request(workspaceId: string, kind: ViewKind, method: string, path: string, body: unknown): Promise<{ status: number; body: unknown }> {
    const root = await this.deps.resolveRoot(workspaceId);
    const binaryPath = await this.deps.resolveBinary();
    if (!binaryPath) throw new Error("no review-relay binary found");
    const url = await this.viewers.open(root, binaryPath, kind);
    if (!allowedRequest(method, path)) throw new Error(`the viewer pane refuses ${method} ${path}`);
    this.deps.log?.(`pane request: ${method} ${path}`);
    const response = await this.fetcher(`${url.replace(/\/$/, "")}${path}`, {
      method,
      ...(body === undefined
        ? {}
        : { body: JSON.stringify(forceHumanSource(method, path, body)), headers: { "content-type": "application/json" } }),
    });
    return { status: response.status, body: await parseBody(response) };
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
    void this.followEvents(input, context);
    return () => undefined;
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
 * host -> page: `ready` (the host saw `hello`); `response {id, status, body}` or
 *   `error {id, message}`; `event {name, data}`. Any of these may arrive sharded as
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
      hostReady.resolve();
    } else if (message.type === "event") {
      for (const listener of [...hostListeners]) listener(message);
    }
  }

  const hostReady = Promise.withResolvers();
  send({ type: "hello" });

  // fetch: only the page's own /v1 calls cross the bridge; anything else stays native.
  const nativeFetch = window.fetch;
  window.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    if (!String(url).startsWith("/v1/")) return nativeFetch(input, init);
    const id = nextId++;
    const answer = Promise.withResolvers();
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
