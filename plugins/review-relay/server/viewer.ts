import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { ChildProcess } from "node:child_process";
import type { Clock } from "./types.ts";

/**
 * Web viewers of a review (`review-relay --no-window`), one per root and view. The viewer is its
 * own process with its own port: the review server only serves the API. It prints its URL on the
 * first stdout line. A browser open holds it until the plugin stops; pane leases expire after 90
 * seconds without renewal. A viewer stops as soon as nothing holds it.
 */
export type ViewKind = "branch" | "files";

export const VIEWER_LEASE_MS = 90_000;

export interface ViewerChild {
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  once(event: "exit", listener: (code: number | null) => void): unknown;
  once(event: "error", listener: (error: Error) => void): unknown;
}

export interface ViewerOptions {
  spawn?: (command: string, args: string[], options: { cwd: string; stdio: "pipe" }) => ViewerChild;
  terminate?: (child: ViewerChild) => Promise<void>;
  startTimeoutMs?: number;
  clock?: Clock;
}

interface Running {
  child: ViewerChild;
  url: Promise<string>;
  /** Mirrors `url`'s settlement, so `peek` stays synchronous. */
  urlStatus: "pending" | "fulfilled" | "rejected";
  urlValue: string | null;
  /** Browser tabs cannot renew, so the original RPC keeps the viewer until plugin shutdown. */
  browserHold: boolean;
  /** Pane lease id -> its expiry, in the clock's epoch milliseconds. */
  leases: Map<string, number>;
  expiryTimer?: unknown;
}

/** A complete stdout line holding the URL: a chunk can end mid-URL. */
const URL_LINE = /^(https?:\/\/\S+)[ \t]*\r?\n/m;

const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function viewArgs(kind: ViewKind): string[] {
  // --branch: everything this branch changes, uncommitted work included. Plain: the files of root.
  return kind === "branch" ? ["--no-window", "--branch"] : ["--no-window"];
}

export class Viewers {
  private readonly running = new Map<string, Running>();
  private stopped = false;
  private readonly clock: Clock;

  /** The pane's inlined page, one entry per viewer process; dropped when the process exits. */
  pageCache: Map<string, Promise<string>> | null = null;

  private readonly options: ViewerOptions;

  constructor(options: ViewerOptions = {}) {
    this.options = options;
    this.clock = options.clock ?? realClock;
  }

  /** Opens a browser-held viewer. Its hold ends only when the plugin stops. */
  open(root: string, binaryPath: string, kind: ViewKind): Promise<string> {
    if (this.stopped) return Promise.reject(new Error("review-relay is stopping"));
    const key = viewerKey(root, kind);
    const existing = this.running.get(key);
    if (existing) {
      existing.browserHold = true;
      this.scheduleExpiry(key, existing);
      return existing.url;
    }
    return this.start(root, binaryPath, kind, true);
  }

  /** Starts or reuses a viewer held by one pane lease, newly acquired or recovered. */
  acquire(root: string, binaryPath: string, kind: ViewKind, leaseId: string): Promise<string> {
    if (this.stopped) return Promise.reject(new Error("review-relay is stopping"));
    const key = viewerKey(root, kind);
    const existing = this.running.get(key);
    if (existing) {
      existing.leases.set(leaseId, this.clock.now() + VIEWER_LEASE_MS);
      this.scheduleExpiry(key, existing);
      return existing.url;
    }
    return this.start(root, binaryPath, kind, false, leaseId);
  }

  /**
   * Renews a live viewer's lease without starting a replacement. False tells the pane to recover
   * through its page RPC, which acquires the lease again and reloads the frame.
   */
  renew(root: string, kind: ViewKind, leaseId: string): boolean {
    const key = viewerKey(root, kind);
    const entry = this.running.get(key);
    if (this.stopped || !entry) return false;
    entry.leases.set(leaseId, this.clock.now() + VIEWER_LEASE_MS);
    this.scheduleExpiry(key, entry);
    return true;
  }

  /** Releases one pane lease and stops the viewer when no browser hold or other lease remains. */
  async release(root: string, kind: ViewKind, leaseId: string): Promise<void> {
    const key = viewerKey(root, kind);
    const entry = this.running.get(key);
    if (!entry) return;
    entry.leases.delete(leaseId);
    this.scheduleExpiry(key, entry);
    await this.stopIfUnused(key, entry);
  }

  /**
   * The URL of the viewer for root and kind when one runs, null otherwise. Starts nothing: requests
   * whose viewer has gone fail so the pane can recover, and events never bring a viewer up alone.
   */
  peek(root: string, kind: ViewKind): string | null {
    const entry = this.running.get(viewerKey(root, kind));
    if (!entry) return null;
    return entry.urlStatus === "fulfilled" ? entry.urlValue : null;
  }

  private start(
    root: string,
    binaryPath: string,
    kind: ViewKind,
    browserHold: boolean,
    leaseId?: string,
  ): Promise<string> {
    const key = viewerKey(root, kind);
    const spawn =
      this.options.spawn ??
      ((command, args, spawnOptions) => spawnProcess(command, args, spawnOptions) as unknown as ViewerChild);
    const child = spawn(binaryPath, viewArgs(kind), { cwd: root, stdio: "pipe" });
    const timeoutMs = this.options.startTimeoutMs ?? 15_000;
    const entry: Running = {
      child,
      url: Promise.resolve(""), // replaced below, before any consumer can observe the entry
      urlStatus: "pending",
      urlValue: null,
      browserHold,
      leases: new Map(leaseId === undefined ? [] : [[leaseId, this.clock.now() + VIEWER_LEASE_MS]]),
    };
    const url = new Promise<string>((resolve, reject) => {
      let out = "";
      let urlFound = false;
      let err = "";
      const timer = setTimeout(() => fail(new Error("the viewer printed no URL")), timeoutMs);
      timer.unref?.();
      const fail = (error: Error) => {
        clearTimeout(timer);
        if (this.running.get(key)?.child === child) this.drop(key, entry);
        reject(error);
        void this.kill(child);
      };
      child.stdout?.on("data", (chunk: Buffer | string) => {
        if (urlFound) return; // The first URL is the only stdout the plugin needs.
        out += chunk.toString();
        const match = URL_LINE.exec(out);
        if (match) {
          urlFound = true;
          out = "";
          clearTimeout(timer);
          resolve(match[1]!);
        }
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        err = (err + chunk.toString()).slice(-2000);
      });
      child.once("error", (error) => fail(error));
      child.once("exit", (code) => {
        if (this.running.get(key)?.child === child) this.drop(key, entry);
        clearTimeout(timer);
        const detail = err.trim().split("\n").pop();
        reject(new Error(`the viewer exited (code ${code})${detail ? `: ${detail}` : ""}`));
      });
    });
    entry.url = url;
    // Unobserved rejections of a viewer nobody waits on any more must not crash the plugin.
    url.then(
      (value) => {
        if (this.running.get(key)?.child === child) {
          entry.urlStatus = "fulfilled";
          entry.urlValue = value;
        }
      },
      () => undefined,
    );
    url.catch(() => undefined);
    this.running.set(key, entry);
    this.scheduleExpiry(key, entry);
    return url;
  }

  /** Schedules the next lease expiry, or immediate collection when this entry has no holders. */
  private scheduleExpiry(key: string, entry: Running): void {
    if (entry.expiryTimer !== undefined) this.clock.clearTimeout(entry.expiryTimer);
    entry.expiryTimer = undefined;
    if (this.running.get(key) !== entry) return;
    if (entry.browserHold) return;
    const expiries = [...entry.leases.values()];
    const delay = expiries.length === 0 ? 0 : Math.max(0, Math.min(...expiries) - this.clock.now());
    const handle = this.clock.setTimeout(() => {
      entry.expiryTimer = undefined;
      if (this.running.get(key) !== entry) return;
      const now = this.clock.now();
      for (const [leaseId, expiresAt] of entry.leases) {
        if (expiresAt <= now) entry.leases.delete(leaseId);
      }
      void this.stopIfUnused(key, entry).then(() => {
        if (this.running.get(key) === entry) this.scheduleExpiry(key, entry);
      });
    }, delay);
    entry.expiryTimer = handle;
    (handle as { unref?(): void } | null)?.unref?.();
  }

  private async stopIfUnused(key: string, entry: Running): Promise<void> {
    if (entry.browserHold || entry.leases.size > 0 || this.running.get(key) !== entry) return;
    this.drop(key, entry);
    await this.kill(entry.child);
  }

  /** Drops a process and every hold tied to it; recovery must acquire a new hold explicitly. */
  private drop(key: string, entry: Running): void {
    if (entry.expiryTimer !== undefined) this.clock.clearTimeout(entry.expiryTimer);
    entry.expiryTimer = undefined;
    this.running.delete(key);
    // The pane's cached page came from this process; it is stale the moment the process is gone.
    this.pageCache?.delete(key);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const entries = [...this.running.entries()];
    this.running.clear();
    for (const [, entry] of entries) {
      if (entry.expiryTimer !== undefined) this.clock.clearTimeout(entry.expiryTimer);
      entry.expiryTimer = undefined;
    }
    await Promise.all(entries.map(([, entry]) => this.kill(entry.child)));
  }

  private async kill(child: ViewerChild): Promise<void> {
    const terminate = this.options.terminate ?? ((c: ViewerChild) => terminateProcess(c as unknown as ChildProcess));
    await terminate(child).catch(() => undefined);
  }
}

function viewerKey(root: string, kind: ViewKind): string {
  return `${kind}\0${root}`;
}
