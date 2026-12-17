// One `review-relay attach` child per root (plan: "Watchers, one per root"; F2).
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { ChildProcess } from "node:child_process";
import type { EventEmitter } from "node:events";
import { statSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import type { CommentsDoc, WatcherPort } from "./types.ts";

export interface WatcherChild extends EventEmitter {
  readonly pid?: number;
  readonly exitCode: number | null;
  readonly signalCode?: NodeJS.Signals | null;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  kill(signal?: NodeJS.Signals): boolean;
}

export type WatcherSpawn = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdio: "pipe" },
) => WatcherChild;

export interface WatcherOptions {
  log(line: string): void;
  /** Extra environment merged over process.env. */
  env?: NodeJS.ProcessEnv;
  /** Test/process-launch seam. Defaults to Paseo's spawnProcess. */
  spawn?: WatcherSpawn;
  requestTimeoutMs?: number;
  backoffMs?: number[];
  offlineRetryMs?: number;
  stopGraceMs?: number;
  retryDelayMs?: number;
  /**
   * Finds the binary again before each restart, so a Review Relay update (or the removal of the old
   * version's folder) takes effect without reloading the plugin. Null or a failure keeps the old path.
   */
  resolveBinary?: () => Promise<string | null>;
  /** Test seam: replaces the check that the root and the binary exist. Returns the problem, or null. */
  checkPaths?: (root: string, binaryPath: string) => string | null;
}

/** The port startWatcher returns: WatcherPort, whose `request` is the generic attach request. */
export type Watcher = WatcherPort;

interface ReadyWaiter {
  resolve(): void;
  reject(error: Error): void;
}

interface PendingRequest {
  method: string;
  path: string;
  body: unknown;
  retriesLeft: number;
  id: number;
  resolve(value: unknown): void;
  reject(error: Error): void;
  settled: boolean;
  requestTimer?: NodeJS.Timeout;
  retryTimer?: NodeJS.Timeout;
}

interface ChildError {
  message: string;
  permanent: boolean;
}

const DEFAULT_BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000];

function defaultSpawn(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdio: "pipe" },
): WatcherChild {
  return spawnProcess(command, args, options);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function unref(timer: NodeJS.Timeout): NodeJS.Timeout {
  timer.unref();
  return timer;
}

/** Starts `<binaryPath> attach --workspace <root>` and returns its port. */
export function startWatcher(root: string, initialBinaryPath: string, options: WatcherOptions): Watcher {
  let binaryPath = initialBinaryPath;
  const spawn = options.spawn ?? defaultSpawn;
  const usesDefaultSpawn = options.spawn === undefined;
  const requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
  const backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
  const offlineRetryMs = options.offlineRetryMs ?? 5 * 60_000;
  const stopGraceMs = options.stopGraceMs ?? 3_000;
  const retryDelayMs = options.retryDelayMs ?? 1_000;

  let status: WatcherPort["status"] = "starting";
  let lastError: string | null = null;
  let child: WatcherChild | null = null;
  let attached = false;
  let hasAttached = false;
  let stopped = false;
  let nextId = 1;
  let consecutiveFailures = 0;
  let restartTimer: NodeJS.Timeout | undefined;
  let resolving = false;
  let stopTimer: NodeJS.Timeout | undefined;
  let stopPromise: Promise<void> | undefined;
  let resolveStopped: (() => void) | undefined;

  const stateListeners = new Set<() => void>();
  const statusListeners = new Set<(status: WatcherPort["status"]) => void>();
  const readyWaiters = new Set<ReadyWaiter>();
  const requests = new Map<number, PendingRequest>();
  const allRequests = new Set<PendingRequest>();
  const waitingRequests = new Set<PendingRequest>();
  const handledChildren = new WeakSet<WatcherChild>();
  const childErrors = new WeakMap<WatcherChild, ChildError>();

  function log(line: string): void {
    try {
      options.log(`[review-relay ${root}] ${line}`);
    } catch {
      // Logging must not break the protocol reader or its listeners.
    }
  }

  function emitState(): void {
    for (const listener of [...stateListeners]) {
      try {
        listener();
      } catch (error) {
        log(`state listener failed: ${errorMessage(error)}`);
      }
    }
  }

  function rejectReady(error: Error): void {
    const waiters = [...readyWaiters];
    readyWaiters.clear();
    for (const waiter of waiters) waiter.reject(error);
  }

  function clearRequestTimer(request: PendingRequest): void {
    if (request.requestTimer !== undefined) {
      clearTimeout(request.requestTimer);
      request.requestTimer = undefined;
    }
  }

  function clearRetryTimer(request: PendingRequest): void {
    if (request.retryTimer !== undefined) {
      clearTimeout(request.retryTimer);
      request.retryTimer = undefined;
    }
  }

  function removeAttempt(request: PendingRequest): void {
    if (requests.get(request.id) === request) requests.delete(request.id);
    clearRequestTimer(request);
  }

  function settleError(request: PendingRequest, message: string): void {
    if (request.settled) return;
    request.settled = true;
    allRequests.delete(request);
    waitingRequests.delete(request);
    removeAttempt(request);
    clearRetryTimer(request);
    request.reject(new Error(message));
  }

  function settleSuccess(request: PendingRequest, value: unknown): void {
    if (request.settled) return;
    request.settled = true;
    allRequests.delete(request);
    waitingRequests.delete(request);
    removeAttempt(request);
    clearRetryTimer(request);
    request.resolve(value);
  }

  function rejectWaiting(message: string): void {
    for (const request of [...waitingRequests]) settleError(request, message);
  }

  function setStatus(next: WatcherPort["status"]): void {
    if (status === next) return;
    status = next;
    if (next === "offline") {
      const message = lastError ?? "review-relay is offline";
      rejectReady(new Error(message));
      rejectWaiting(message);
    }
    for (const listener of [...statusListeners]) {
      try {
        listener(status);
      } catch (error) {
        log(`status listener failed: ${errorMessage(error)}`);
      }
    }
  }

  function missingPathError(): string | null {
    if (options.checkPaths) return options.checkPaths(root, binaryPath);
    if (!usesDefaultSpawn) return null;
    try {
      if (!statSync(root).isDirectory()) return `review root is not a directory: ${root}`;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return `review root is missing: ${root}`;
    }
    try {
      if (!statSync(binaryPath).isFile()) return `review-relay binary is not a file: ${binaryPath}`;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return `review-relay binary is missing: ${binaryPath}`;
    }
    return null;
  }

  function scheduleRestart(): void {
    if (stopped || restartTimer !== undefined || resolving) return;
    const failedPermanently = consecutiveFailures >= 10;
    const delay = failedPermanently
      ? offlineRetryMs
      : (backoffMs[Math.min(consecutiveFailures - 1, backoffMs.length - 1)] ?? 30_000);
    setStatus(failedPermanently ? "offline" : "starting");
    restartTimer = unref(
      setTimeout(() => {
        restartTimer = undefined;
        if (!stopped) relaunch();
      }, delay),
    );
  }

  function recordFailure(message: string): void {
    lastError = message;
    consecutiveFailures += 1;
    scheduleRestart();
  }

  /** With resolveBinary a missing binary may come back under a new path, so keep retrying. */
  function failMissing(message: string): void {
    if (options.resolveBinary) recordFailure(message);
    else failPermanently(message);
  }

  function failPermanently(message: string): void {
    lastError = message;
    setStatus("offline");
  }

  function handleWriteFailure(request: PendingRequest, error: unknown): void {
    failAttempt(request, `could not write ${request.method} ${request.path}: ${errorMessage(error)}`, true);
  }

  function startAttempt(request: PendingRequest): void {
    if (request.settled) return;
    if (stopped) {
      settleError(request, "watcher stopped");
      return;
    }
    if (child === null || !attached || handledChildren.has(child)) {
      if (status === "offline") {
        settleError(request, lastError ?? "review-relay is offline");
      } else {
        // A request waiting for (re)attach also times out, so a restart cannot hold up the
        // caller (the connection manager's per-root chain) for minutes.
        waitingRequests.add(request);
        clearRequestTimer(request);
        request.requestTimer = unref(
          setTimeout(() => {
            request.requestTimer = undefined;
            if (!waitingRequests.delete(request)) return;
            failAttempt(request, `${request.method} ${request.path} timed out waiting for review-relay to attach`, false);
          }, requestTimeoutMs),
        );
      }
      return;
    }

    const requestChild = child;
    request.id = nextId++;
    requests.set(request.id, request);
    clearRequestTimer(request);
    request.requestTimer = unref(
      setTimeout(() => {
        if (requests.get(request.id) !== request) return;
        failAttempt(
          request,
          `${request.method} ${request.path} timed out after ${requestTimeoutMs} ms`,
          false,
        );
      }, requestTimeoutMs),
    );

    const message: { id: number; method: string; path: string; body?: unknown } = {
      id: request.id,
      method: request.method,
      path: request.path,
    };
    if (request.body !== undefined) message.body = request.body;
    let line: string;
    try {
      line = `${JSON.stringify(message)}\n`;
    } catch (error) {
      settleError(request, `could not encode ${request.method} ${request.path}: ${errorMessage(error)}`);
      return;
    }

    try {
      requestChild.stdin.write(line, (error) => {
        if (error && requests.get(request.id) === request) handleWriteFailure(request, error);
      });
    } catch (error) {
      handleWriteFailure(request, error);
    }
  }

  function startOrQueue(request: PendingRequest): void {
    startAttempt(request);
  }

  function failAttempt(request: PendingRequest, message: string, waitForRestart: boolean): void {
    if (request.settled) return;
    removeAttempt(request);
    if (stopped) {
      settleError(request, "watcher stopped");
      return;
    }
    if (request.retriesLeft > 0) {
      request.retriesLeft -= 1;
      if (waitForRestart || child === null || !attached) {
        startOrQueue(request);
        return;
      }
      clearRetryTimer(request);
      request.retryTimer = unref(
        setTimeout(() => {
          request.retryTimer = undefined;
          startOrQueue(request);
        }, retryDelayMs),
      );
      return;
    }
    settleError(request, message);
  }

  function finishChild(exitedChild: WatcherChild, code: number | null, signal: NodeJS.Signals | null): void {
    if (handledChildren.has(exitedChild)) return;
    handledChildren.add(exitedChild);
    attached = false;
    if (child === exitedChild) child = null;

    for (const request of [...new Set(requests.values())]) {
      failAttempt(request, "review-relay exited while the request was in flight", true);
    }

    if (stopped) {
      if (stopTimer !== undefined) {
        clearTimeout(stopTimer);
        stopTimer = undefined;
      }
      resolveStopped?.();
      return;
    }

    const reported = childErrors.get(exitedChild);
    if (reported?.permanent) {
      failPermanently(reported.message);
      return;
    }
    // With resolveBinary, the restart looks for the binary again, and launch checks the paths.
    const missing = options.resolveBinary ? null : missingPathError();
    if (missing !== null) {
      failPermanently(missing);
      return;
    }
    const exit = signal !== null ? `signal ${signal}` : `code ${code ?? "unknown"}`;
    recordFailure(reported?.message ?? `review-relay attach exited with ${exit}`);
  }

  function handleAttached(attachedChild: WatcherChild): void {
    if (stopped || child !== attachedChild || handledChildren.has(attachedChild)) return;
    const reattached = hasAttached;
    hasAttached = true;
    attached = true;
    consecutiveFailures = 0;
    lastError = null;
    setStatus("online");
    for (const waiter of [...readyWaiters]) waiter.resolve();
    readyWaiters.clear();
    for (const request of [...waitingRequests]) {
      waitingRequests.delete(request);
      startAttempt(request);
    }
    if (reattached) emitState();
  }

  function handleResponse(value: Record<string, unknown>): void {
    if (typeof value.id !== "number" || !Number.isInteger(value.id)) return;
    const request = requests.get(value.id);
    if (request === undefined) return; // Timed out, retried, stopped, or otherwise already settled.
    if (typeof value.status !== "number" || !Number.isInteger(value.status)) {
      settleError(request, `invalid response for ${request.method} ${request.path}: missing HTTP status`);
      return;
    }
    const httpStatus = value.status;
    if (httpStatus >= 200 && httpStatus < 300) {
      settleSuccess(request, value.body);
      return;
    }
    const body = value.body as { error?: unknown; message?: unknown } | undefined;
    // The review server writes its error text as {"error": …}; "message" is the fallback for older
    // builds that used it.
    const detailText =
      typeof body?.error === "string" && body.error.length > 0
        ? body.error
        : typeof body?.message === "string" && body.message.length > 0
          ? body.message
          : undefined;
    const detail = detailText === undefined ? "" : `: ${detailText}`;
    failAttempt(
      request,
      `${request.method} ${request.path} failed with HTTP ${httpStatus}${detail}`,
      false,
    );
  }

  function handleStdoutLine(attachedChild: WatcherChild, line: string): void {
    if (line.length === 0) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      log(`ignoring non-JSON stdout: ${line}`);
      return;
    }
    if (typeof value !== "object" || value === null) {
      log(`ignoring non-object stdout: ${line}`);
      return;
    }
    const message = value as Record<string, unknown>;
    if (message.type === "attached") {
      handleAttached(attachedChild);
    } else if (message.type === "response") {
      handleResponse(message);
    } else if (message.type === "event" && message.name === "state") {
      if (!stopped && child === attachedChild && !handledChildren.has(attachedChild)) emitState();
    } else if (message.type === "error") {
      const text = typeof message.message === "string" ? message.message : "review-relay reported an error";
      lastError = text;
      childErrors.set(attachedChild, { message: text, permanent: false });
      log(text);
    } else {
      log(`ignoring unknown stdout message: ${line}`);
    }
  }

  function readLines(
    stream: Readable,
    onLine: (line: string) => void,
    onEnd?: (remainder: string) => void,
  ): void {
    stream.setEncoding("utf8");
    let buffered = "";
    stream.on("data", (chunk: string | Buffer) => {
      buffered += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      for (const line of lines) onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
    });
    stream.on("end", () => {
      if (buffered.length > 0) onEnd?.(buffered);
    });
    stream.on("error", (error) => log(`pipe read failed: ${errorMessage(error)}`));
  }

  function relaunch(): void {
    const resolve = options.resolveBinary;
    if (resolve === undefined) {
      launch();
      return;
    }
    resolving = true;
    void resolve()
      .then(
        (found) => {
          if (found !== null && found !== binaryPath) {
            log(`using ${found} (was ${binaryPath})`);
            binaryPath = found;
          }
        },
        (error) => log(`finding the binary again failed: ${errorMessage(error)}`),
      )
      .then(() => {
        resolving = false;
        if (!stopped) launch();
      });
  }

  function launch(): void {
    if (stopped) return;
    const missing = missingPathError();
    if (missing !== null) {
      failMissing(missing);
      return;
    }

    let launched: WatcherChild;
    try {
      launched = spawn(binaryPath, ["attach", "--workspace", root], {
        cwd: root,
        env: { ...process.env, ...options.env },
        stdio: "pipe",
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const message = `could not start review-relay: ${errorMessage(error)}`;
      if (code === "ENOENT" || code === "ENOTDIR") failMissing(message);
      else recordFailure(message);
      return;
    }

    child = launched;
    attached = false;
    readLines(launched.stdout, (line) => handleStdoutLine(launched, line), (remainder) => {
      handleStdoutLine(launched, remainder);
    });
    readLines(launched.stderr, (line) => log(line), (remainder) => log(remainder));
    launched.stdin.on("error", (error) => log(`stdin failed: ${errorMessage(error)}`));
    launched.on("error", (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      const message = `review-relay process error: ${errorMessage(error)}`;
      lastError = message;
      childErrors.set(launched, { message, permanent: code === "ENOENT" || code === "ENOTDIR" });
      log(message);
    });
    launched.on("exit", (code, signal) => finishChild(launched, code, signal));
    launched.on("close", (code, signal) => finishChild(launched, code, signal));
  }

  function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const normalizedMethod = method.toUpperCase();
    return new Promise<T>((resolve, reject) => {
      const pending: PendingRequest = {
        method: normalizedMethod,
        path,
        body,
        retriesLeft: normalizedMethod === "GET" ? 1 : 0,
        id: 0,
        resolve: (value) => resolve(value as T),
        reject,
        settled: false,
      };
      allRequests.add(pending);
      startOrQueue(pending);
    });
  }

  async function fetchComments(): Promise<CommentsDoc> {
    const value = await request<unknown>("GET", "/v1/comments");
    if (typeof value !== "object" || value === null) {
      throw new Error("GET /v1/comments returned a non-object body");
    }
    const doc = value as { overall?: unknown; comments?: unknown };
    if (typeof doc.overall !== "string" || !Array.isArray(doc.comments)) {
      throw new Error("GET /v1/comments returned an invalid body: expected overall and comments");
    }
    return value as CommentsDoc;
  }

  function stop(): Promise<void> {
    if (stopPromise !== undefined) return stopPromise;
    stopped = true;
    attached = false;
    if (restartTimer !== undefined) {
      clearTimeout(restartTimer);
      restartTimer = undefined;
    }
    for (const request of [...allRequests]) settleError(request, "watcher stopped");
    rejectReady(new Error("watcher stopped"));

    stopPromise = new Promise<void>((resolve) => {
      resolveStopped = resolve;
      const running = child;
      if (running === null || handledChildren.has(running)) {
        resolveStopped?.();
        return;
      }
      try {
        running.stdin.end();
      } catch (error) {
        log(`could not close stdin: ${errorMessage(error)}`);
      }
      if (handledChildren.has(running)) return;
      stopTimer = unref(
        setTimeout(() => {
          stopTimer = undefined;
          if (handledChildren.has(running)) return;
          void terminateProcess(running as ChildProcess).catch((error) => {
            log(`could not terminate review-relay: ${errorMessage(error)}`);
          });
        }, stopGraceMs),
      );
    });
    return stopPromise;
  }

  launch();

  return {
    root,
    get status() {
      return status;
    },
    get lastError() {
      return lastError;
    },
    ready(): Promise<void> {
      if (stopped) return Promise.reject(new Error("watcher stopped"));
      if (status === "online" && attached) return Promise.resolve();
      if (status === "offline") return Promise.reject(new Error(lastError ?? "review-relay is offline"));
      return new Promise<void>((resolve, reject) => readyWaiters.add({ resolve, reject }));
    },
    request,
    fetchComments,
    onState(listener: () => void): () => void {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
    onStatus(listener: (status: WatcherPort["status"]) => void): () => void {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    stop,
  };
}
