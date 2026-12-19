import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { ChildProcess } from "node:child_process";

/**
 * Web viewers of a review (`review-relay --no-window`), one per root and view. The viewer is its
 * own process with its own port: the review server only serves the API. It prints its URL on the
 * first stdout line and serves until it exits, so each one is kept until the plugin stops.
 */
export type ViewKind = "branch" | "files";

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
}

interface Running {
  child: ViewerChild;
  url: Promise<string>;
  /** Mirrors `url`'s settlement, so `peek` stays synchronous. */
  urlStatus: "pending" | "fulfilled" | "rejected";
  urlValue: string | null;
}

/** A complete stdout line holding the URL: a chunk can end mid-URL. */
const URL_LINE = /^(https?:\/\/\S+)[ \t]*\r?\n/m;

export function viewArgs(kind: ViewKind): string[] {
  // --branch: everything this branch changes, uncommitted work included. Plain: the files of root.
  return kind === "branch" ? ["--no-window", "--branch"] : ["--no-window"];
}

export class Viewers {
  private readonly running = new Map<string, Running>();
  private stopped = false;

  /** The pane's inlined page, one entry per viewer process; dropped when the process exits. */
  pageCache: Map<string, Promise<string>> | null = null;

  private readonly options: ViewerOptions;

  constructor(options: ViewerOptions = {}) {
    this.options = options;
  }

  /** Returns the URL of the viewer for root and kind, starting it when none runs. */
  open(root: string, binaryPath: string, kind: ViewKind): Promise<string> {
    if (this.stopped) return Promise.reject(new Error("review-relay is stopping"));
    const key = `${kind}\0${root}`;
    const existing = this.running.get(key);
    if (existing) return existing.url;

    const url = this.start(root, binaryPath, kind);
    return url;
  }

  /**
   * The URL of the viewer for root and kind when one runs, null otherwise. Starts nothing: the
   * event subscription must not bring a viewer up on its own (ADR 0019).
   */
  peek(root: string, kind: ViewKind): string | null {
    const entry = this.running.get(`${kind}\0${root}`);
    if (!entry) return null;
    return entry.urlStatus === "fulfilled" ? entry.urlValue : null;
  }

  private start(root: string, binaryPath: string, kind: ViewKind): Promise<string> {
    const key = `${kind}\0${root}`;
    const spawn =
      this.options.spawn ??
      ((command, args, spawnOptions) => spawnProcess(command, args, spawnOptions) as unknown as ViewerChild);
    const child = spawn(binaryPath, viewArgs(kind), { cwd: root, stdio: "pipe" });
    const timeoutMs = this.options.startTimeoutMs ?? 15_000;
    const url = new Promise<string>((resolve, reject) => {
      let out = "";
      let err = "";
      const timer = setTimeout(() => fail(new Error("the viewer printed no URL")), timeoutMs);
      timer.unref?.();
      const fail = (error: Error) => {
        clearTimeout(timer);
        if (this.running.get(key)?.child === child) this.running.delete(key);
        reject(error);
        void this.kill(child);
      };
      child.stdout?.on("data", (chunk: Buffer | string) => {
        out += chunk.toString();
        const match = URL_LINE.exec(out);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]!);
        }
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        err = (err + chunk.toString()).slice(-2000);
      });
      child.once("error", (error) => fail(error));
      child.once("exit", (code) => {
        if (this.running.get(key)?.child === child) {
          this.running.delete(key);
          // The pane's cached page came from this process; it is stale the moment the process is gone.
          this.pageCache?.delete(key);
        }
        clearTimeout(timer);
        const detail = err.trim().split("\n").pop();
        reject(new Error(`the viewer exited (code ${code})${detail ? `: ${detail}` : ""}`));
      });
    });
    // Unobserved rejections of a viewer nobody waits on any more must not crash the plugin.
    url.then(
      (value) => {
        if (this.running.get(key)?.child === child) {
          this.running.get(key)!.urlStatus = "fulfilled";
          this.running.get(key)!.urlValue = value;
        }
      },
      () => undefined,
    );
    url.catch(() => undefined);
    this.running.set(key, { child, url, urlStatus: "pending", urlValue: null });
    return url;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const children = [...this.running.values()].map((entry) => entry.child);
    this.running.clear();
    await Promise.all(children.map((child) => this.kill(child)));
  }

  private async kill(child: ViewerChild): Promise<void> {
    const terminate = this.options.terminate ?? ((c: ViewerChild) => terminateProcess(c as unknown as ChildProcess));
    await terminate(child).catch(() => undefined);
  }
}
