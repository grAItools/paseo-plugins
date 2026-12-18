// Per-root chains, restore, connect/disconnect, the send path and notifications.
// Plan sections: "State kept on the agent", "Starting up lazily", "The send path",
// "Connecting and disconnecting", "Notifications", "Concurrency".
import type { ReviewStatus } from "../shared/contracts.ts";
import {
  commentsHash,
  decide,
  overallHashOf,
  unansweredMinutes,
  waitingThreads,
} from "./decide.ts";
import { notificationMessage, startMessage } from "./messages.ts";
import type {
  AgentSnapshot,
  BinaryInfo,
  CommentsDoc,
  ConnectionsDeps,
  PendingMessage,
  StoredState,
  WatcherPort,
} from "./types.ts";

export interface ConnectResult {
  ok: boolean;
  root?: string;
  movedFrom?: string;
  error?: string;
}

interface QuietTimer {
  handle: unknown;
  firstChangeAt: number;
  cancelled: boolean;
}

interface RootConnection {
  root: string;
  agentId?: string;
  watcher?: WatcherPort;
  unsubscribers: (() => void)[];
  readyTimeouts: Set<unknown>;
  quiet?: QuietTimer;
  binary?: BinaryInfo;
  commentsHash?: string;
  lastDoc?: CommentsDoc;
  lastDocAt: number;
}

interface AgentConnection {
  root: string;
  workspaceId: string | null;
  dueForRetry: boolean;
  failing: boolean;
  lastError: string | null;
}

interface DeliveryResult {
  ok: boolean;
  reported: boolean;
  forgotten: boolean;
  error?: string;
}

interface DecisionResult {
  ok: boolean;
  sent: number;
  error?: string;
  forgotten?: boolean;
  /** A delivery failure already wrote its timeline row. */
  reported?: boolean;
  /** Nothing was waiting, so nothing was sent. */
  nothing?: boolean;
}

const NOT_CONNECTED = "Not connected to Review Relay. Run /review-relay to connect this agent.";
const USAGE = "Use /review-relay to connect, or add off, send, install or view [files].";
const RETRY_INTERVAL_MS = 60_000;
const WATCHER_READY_MS = 30_000;
const STATUS_CACHE_MS = 5_000;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function cloneState(state: StoredState): StoredState {
  return {
    ...state,
    notified: { ...state.notified },
    pending: state.pending ? { ...state.pending, keys: [...state.pending.keys] } : undefined,
  };
}

function withoutPending(state: StoredState): StoredState {
  const next = cloneState(state);
  delete next.pending;
  return next;
}

/** `state` after its pending message was withdrawn and never replaced: its threads count as not sent. */
function withoutMessage(state: StoredState, message: PendingMessage): StoredState {
  const next = withoutPending(state);
  for (const key of message.keys) delete next.notified[key];
  return next;
}

function sameNotified(a: Record<string, number>, b: Record<string, number>): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  return aKeys.length === bKeys.length && aKeys.every((key) => a[key] === b[key]);
}

export class Connections {
  private readonly roots = new Map<string, RootConnection>();
  private readonly agents = new Map<string, AgentConnection>();
  private readonly chains = new Map<string, Promise<void>>();
  private restorePromise: Promise<void> | null = null;
  private retryInterval: unknown;
  private retryRunning = false;
  private previousMode: "auto" | "manual";
  private stopped = false;
  private readonly deps: ConnectionsDeps;

  constructor(deps: ConnectionsDeps) {
    this.deps = deps;
    this.previousMode = deps.settings().mode;
  }

  /** The scan. One shared promise; cleared on failure so the next caller retries. */
  ensureRestored(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.restorePromise) return this.restorePromise;
    const restoring = this.scan();
    this.restorePromise = restoring;
    void restoring.catch(() => {
      if (this.restorePromise === restoring) this.restorePromise = null;
    });
    return restoring;
  }

  async connect(agentId: string): Promise<ConnectResult> {
    await this.ensureRestored();
    const snapshot = await this.deps.agents.refresh(agentId);
    if (!snapshot || snapshot.archived) return { ok: false, error: "Agent is unavailable or archived" };
    if (!snapshot.cwd) return this.connectError(agentId, "Agent has no working directory");
    const found = await this.deps.findBinary();
    if (!found.ok) return this.connectError(agentId, found.error);

    let root: string;
    try {
      root = await this.deps.resolveRoot(snapshot.cwd);
    } catch (error) {
      return this.connectError(agentId, errorText(error));
    }

    const previousConnection = this.agents.get(agentId);
    if (previousConnection && previousConnection.root !== root) {
      const disconnected = await this.disconnect(agentId);
      if (!disconnected.ok) return { ok: false, root, error: disconnected.error };
    }

    return this.chain(root, async () => {
      const entry = this.root(root);
      let previousState = snapshot.state ? cloneState(snapshot.state) : null;
      const previousRootAgent = entry.agentId;
      const previousAgent = this.agents.get(agentId);
      let stateWritten = false;
      let forgotten = false;
      try {
        const watcher = await this.ensureWatcher(entry, found.binary);
        const doc = await watcher.fetchComments();
        this.rememberDoc(entry, doc);
        // Another connect may have completed while this one waited for the root chain. Read the state
        // to roll back (and any pending message to replace) only now, inside the serialized section.
        const latest = await this.deps.agents.refresh(agentId);
        if (!latest || latest.archived) throw new ConnectFailure("Agent is unavailable or archived", true);
        previousState = latest.state ? cloneState(latest.state) : null;
        const reconnectState = previousState?.root === root ? previousState : null;
        const state: StoredState = {
          connected: true,
          root,
          workspaceId: snapshot.workspaceId,
          connectedAt: this.deps.clock.now(),
          notified: {},
          overallHash: reconnectState ? reconnectState.overallHash : "",
          ...(reconnectState?.pending ? { pending: reconnectState.pending } : {}),
        };
        await this.deps.agents.setState(agentId, state);
        stateWritten = true;
        this.cancelQuiet(entry);
        entry.agentId = agentId;
        this.agents.set(agentId, {
          root,
          workspaceId: snapshot.workspaceId,
          dueForRetry: previousAgent?.root === root ? previousAgent.dueForRetry : false,
          failing: previousAgent?.root === root ? previousAgent.failing : false,
          lastError: null,
        });
        this.syncRetryInterval();
        // A metadata change does not rerun agent.open.before, so the session is reloaded to attach
        // the review_relay_* tools, after the connected state is stored and before the start message.
        try {
          if (await this.deps.agents.reloadIfIdle(agentId)) {
            this.deps.log(`reloaded ${agentId} so the review_relay_* tools attach before the start message`);
          }
        } catch (error) {
          this.deps.log(`reloading ${agentId} after connect failed: ${errorText(error)}`);
        }
        const delivered = await this.deliver(
          agentId,
          waitingThreads(doc).map((thread) => thread.key),
          doc.overall.trim() !== "",
          "start",
          doc,
        );
        if (!delivered.ok) {
          forgotten = delivered.forgotten;
          throw new ConnectFailure(delivered.error ?? "Could not send the start message", delivered.reported);
        }

        let movedFrom: string | undefined;
        if (previousRootAgent && previousRootAgent !== agentId) {
          movedFrom = await this.disconnectOther(previousRootAgent, root);
        }
        await this.append(agentId, "info", `Connected to Review Relay at ${root}`);
        return { ok: true, root, ...(movedFrom ? { movedFrom } : {}) };
      } catch (error) {
        const reported = error instanceof ConnectFailure && error.reported;
        if (forgotten) {
          entry.agentId = previousRootAgent !== agentId ? previousRootAgent : undefined;
          if (previousRootAgent !== agentId && previousAgent) this.agents.set(agentId, previousAgent);
          else if (previousRootAgent !== agentId) this.agents.delete(agentId);
        } else {
          entry.agentId = previousRootAgent;
          if (previousAgent) this.agents.set(agentId, previousAgent);
          else this.agents.delete(agentId);
          if (stateWritten) {
            try {
              await this.deps.agents.setState(agentId, previousState);
            } catch (rollbackError) {
              this.deps.log(`connect rollback failed for ${agentId}: ${errorText(rollbackError)}`);
            }
          }
        }
        if (previousRootAgent) {
          const incumbent = this.agents.get(previousRootAgent);
          if (incumbent?.root === root) incumbent.dueForRetry = true;
        }
        this.syncRetryInterval();
        await this.stopWatcherIfUnused(entry);
        if (!reported && !forgotten) await this.append(agentId, "error", errorText(error));
        return { ok: false, root, error: errorText(error) };
      }
    });
  }

  async disconnect(agentId: string): Promise<{ ok: boolean; error?: string }> {
    await this.ensureRestored();
    const agent = this.agents.get(agentId);
    if (!agent) return { ok: true };
    return this.chain(agent.root, async () => {
      const entry = this.root(agent.root);
      if (entry.agentId !== agentId) return { ok: true };
      const snapshot = await this.deps.agents.refresh(agentId);
      if (!snapshot || snapshot.archived) {
        await this.forgetOnChain(agentId, entry, snapshot?.state ?? null);
        return { ok: true };
      }
      this.cancelQuiet(entry);
      try {
        await this.deps.agents.setState(agentId, null);
      } catch (error) {
        return { ok: false, error: errorText(error) };
      }
      await this.withdrawPending(agentId, snapshot.state);
      entry.agentId = undefined;
      this.agents.delete(agentId);
      this.syncRetryInterval();
      await this.stopWatcherIfUnused(entry);
      await this.append(agentId, "info", "Disconnected from Review Relay");
      return { ok: true };
    });
  }

  /**
   * `/review-relay off` and the pill's Disconnect: like `disconnect`, but says so in the chat when
   * the agent wasn't connected, since the command has no other way to answer.
   */
  async disconnectCommand(agentId: string): Promise<{ ok: boolean; error?: string }> {
    await this.ensureRestored();
    if (!this.agents.has(agentId)) {
      await this.appendIfLive(agentId, "info", NOT_CONNECTED);
      return { ok: true };
    }
    const result = await this.disconnect(agentId);
    if (!result.ok && result.error) await this.appendIfLive(agentId, "error", `Disconnect failed: ${result.error}`);
    return result;
  }

  /** `/review-relay` with an unknown argument. */
  async usage(agentId: string, arg: string): Promise<{ ok: boolean }> {
    await this.appendIfLive(agentId, "error", `Unknown argument "${arg}". ${USAGE}`);
    return { ok: true };
  }

  /** `/review-relay install` succeeded: one row saying where the binary landed. */
  async installed(agentId: string, version: string, binaryPath: string): Promise<void> {
    await this.appendIfLive(agentId, "info", `Installed Review Relay ${version} at ${binaryPath}`);
  }

  /** `/review-relay install` failed: the reason, which already names the URL when there is one. */
  async installFailed(agentId: string, error: string): Promise<void> {
    await this.appendIfLive(agentId, "error", `Install failed: ${error}`);
  }

  /** Delivers every waiting thread now, skipping the quiet timer. Says the outcome in the chat. */
  async sendNow(agentId: string): Promise<{ ok: boolean; sent: number; error?: string }> {
    await this.ensureRestored();
    const agent = this.agents.get(agentId);
    if (!agent) {
      await this.appendIfLive(agentId, "error", NOT_CONNECTED);
      return { ok: false, sent: 0, error: "Agent is not connected" };
    }
    const result = await this.chain(agent.root, () => this.runDecision(agentId, true));
    if (result.nothing) await this.appendIfLive(agentId, "info", "Nothing waiting to send");
    else if (!result.ok && !result.reported && !result.forgotten && result.error) {
      await this.appendIfLive(agentId, "error", `Send failed: ${result.error}`);
    }
    return { ok: result.ok, sent: result.sent, ...(result.error ? { error: result.error } : {}) };
  }

  async status(agentId: string): Promise<Omit<ReviewStatus, "tmpdir">> {
    await this.ensureRestored();
    const mode = this.deps.settings().mode;
    const agent = this.agents.get(agentId);
    if (!agent) return { connected: false, waiting: 0, online: false, mode };
    return this.chain(agent.root, async () => {
      const entry = this.root(agent.root);
      if (entry.agentId !== agentId) return { connected: false, waiting: 0, online: false, mode };
      const current = await this.currentState(agentId, entry, true);
      if (!current) return { connected: false, waiting: 0, online: false, mode };
      const watcher = entry.watcher;
      const online = watcher?.status === "online";
      let doc: CommentsDoc | undefined;
      let fetchError: string | null = null;
      if (online && watcher) {
        if (entry.lastDoc && this.deps.clock.now() - entry.lastDocAt < STATUS_CACHE_MS) {
          doc = entry.lastDoc;
        } else {
          try {
            doc = await watcher.fetchComments();
            this.cacheDoc(entry, doc);
          } catch (error) {
            fetchError = errorText(error);
            doc = entry.lastDoc;
          }
        }
      }
      const waiting = doc && online ? waitingThreads(doc) : [];
      const agentState = this.agents.get(agentId);
      const error = agentState?.lastError ?? watcher?.lastError ?? fetchError ?? undefined;
      const unanswered = mode === "auto" ? unansweredMinutes(waiting, current.notified, this.deps.clock.now()) : undefined;
      const held = current.pending ? await this.isHeld(agentId, current.pending.messageId) : false;
      return {
        connected: true,
        root: agent.root,
        waiting: waiting.length,
        online,
        ...(entry.binary ? { binary: entry.binary.path, version: entry.binary.version } : {}),
        mode,
        ...(unanswered !== undefined ? { unansweredMinutes: unanswered } : {}),
        ...(held ? { held: true } : {}),
        ...(error ? { error } : {}),
      };
    });
  }

  /**
   * The review the agent is connected to now, for the agent tools (tools.ts): every request goes to
   * that root, so a tool's read and its write cannot land in two reviews. Awaits the scan; each
   * request runs on the root's chain, so one made while restore is still starting the watcher waits
   * for it. Throws NotConnectedError, here or from a request, unless the agent is the one connected
   * to that root and the watcher exists.
   */
  async reviewFor(agentId: string): Promise<ReviewRequest> {
    await this.ensureRestored();
    const root = this.agents.get(agentId)?.root;
    if (!root) throw new NotConnectedError();
    return <T = unknown>(method: string, path: string, body?: unknown) =>
      this.chain(root, async () => {
        const entry = this.roots.get(root);
        const watcher = entry?.watcher;
        if (this.agents.get(agentId)?.root !== root || entry?.agentId !== agentId || !watcher) {
          throw new NotConnectedError();
        }
        return watcher.request<T>(method, path, body);
      });
  }


  /** The plugin's message is queued and held, after the user stopped the agent's turn. */
  private async isHeld(agentId: string, messageId: string): Promise<boolean> {
    try {
      return (await this.deps.agents.queueList(agentId)).some((item) => item.id === messageId && item.held === true);
    } catch (error) {
      this.deps.log(`reading the queue of ${agentId} failed: ${errorText(error)}`);
      return false;
    }
  }

  /** agent.archive.after: forget the agent without writing to it. */
  async forgetAgent(agentId: string): Promise<void> {
    await this.ensureRestored();
    const snapshot = await this.deps.agents.refresh(agentId);
    const root = this.agents.get(agentId)?.root ?? snapshot?.state?.root;
    if (!root) return;
    await this.chain(root, async () => {
      const current = await this.deps.agents.refresh(agentId);
      await this.forgetOnChain(agentId, this.root(root), current?.state ?? null);
    });
  }

  /** workspace.archive.after: forget every connected agent stored with this workspace. */
  async forgetWorkspace(workspaceId: string): Promise<void> {
    await this.ensureRestored();
    const work = [...this.agents.entries()].filter(([, agent]) => agent.workspaceId === workspaceId);
    for (const [agentId, agent] of work) {
      await this.deps.agents.refresh(agentId);
      await this.chain(agent.root, async () => {
        const current = await this.deps.agents.refresh(agentId);
        await this.forgetOnChain(agentId, this.root(agent.root), current?.state ?? null);
      });
    }
  }

  /** Settings changed: a switch to auto mode makes connected agents due for a retry. */
  settingsChanged(): void {
    const mode = this.deps.settings().mode;
    if (mode === this.previousMode) return;
    this.previousMode = mode;
    if (mode === "manual") {
      for (const entry of this.roots.values()) this.cancelQuiet(entry);
      return;
    }
    void this.ensureRestored().then(() => {
      for (const agent of this.agents.values()) agent.dueForRetry = true;
    }).catch((error) => this.deps.log(`restore after settings change failed: ${errorText(error)}`));
  }

  /** Plugin cleanup: cancel timers, stop the tick and every watcher. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.retryInterval !== undefined) {
      this.deps.clock.clearInterval(this.retryInterval);
      this.retryInterval = undefined;
    }
    for (const entry of this.roots.values()) {
      this.cancelQuiet(entry);
      for (const handle of entry.readyTimeouts) this.deps.clock.clearTimeout(handle);
      entry.readyTimeouts.clear();
      const watcher = entry.watcher;
      entry.watcher = undefined;
      for (const unsubscribe of entry.unsubscribers.splice(0)) unsubscribe();
      if (watcher) {
        try {
          await watcher.stop();
        } catch (error) {
          this.deps.log(`stopping watcher for ${entry.root} failed: ${errorText(error)}`);
        }
      }
    }
  }

  private async scan(): Promise<void> {
    const snapshots = await this.deps.agents.listAgents();
    const winners = new Map<string, AgentSnapshot>();
    const losers: AgentSnapshot[] = [];
    for (const snapshot of snapshots) {
      if (!snapshot.state || snapshot.archived) continue;
      const root = snapshot.state.root;
      const previous = winners.get(root);
      if (!previous || snapshot.state.connectedAt > previous.state!.connectedAt) {
        if (previous) losers.push(previous);
        winners.set(root, snapshot);
      } else losers.push(snapshot);
    }
    for (const [root, snapshot] of winners) {
      const state = snapshot.state!;
      this.root(root).agentId = snapshot.id;
      this.agents.set(snapshot.id, {
        root,
        workspaceId: state.workspaceId,
        dueForRetry: false,
        failing: false,
        lastError: null,
      });
    }
    this.syncRetryInterval();
    for (const [root, winner] of winners) {
      void this.chain(root, async () => {
        for (const loser of losers.filter((agent) => agent.state?.root === root)) {
          try {
            await this.deps.agents.setState(loser.id, null);
            await this.withdrawPending(loser.id, loser.state);
            await this.append(loser.id, "info", "Moved to another agent");
          } catch (error) {
            this.deps.log(`disconnecting duplicate ${loser.id} failed: ${errorText(error)}`);
          }
        }
        await this.restoreRoot(root, winner.id);
      }).catch((error) => this.deps.log(`restoring ${root} failed: ${errorText(error)}`));
    }
  }

  private async restoreRoot(root: string, agentId: string): Promise<void> {
    if (this.stopped) return;
    const entry = this.root(root);
    if (entry.agentId !== agentId) return;
    try {
      const found = await this.deps.findBinary();
      if (!found.ok) throw new Error(found.error);
      entry.binary = found.binary;
      await this.ensureWatcher(entry, found.binary);
      const current = await this.currentState(agentId, entry, true);
      if (current) await this.runDecision(agentId, false);
    } catch (error) {
      const agent = this.agents.get(agentId);
      if (agent?.root === root) {
        agent.lastError = errorText(error);
        agent.dueForRetry = true;
      }
      this.deps.log(`restoring ${root} failed: ${errorText(error)}`);
    }
  }

  private root(root: string): RootConnection {
    let entry = this.roots.get(root);
    if (!entry) {
      entry = { root, unsubscribers: [], readyTimeouts: new Set(), lastDocAt: -Infinity };
      this.roots.set(root, entry);
    }
    return entry;
  }

  private chain<T>(root: string, work: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(root) ?? Promise.resolve();
    const next = previous.then(work, work);
    const kept = next.then(
      () => undefined,
      (error) => this.deps.log(`work for ${root} failed: ${errorText(error)}`),
    );
    this.chains.set(root, kept);
    return next;
  }

  private async ensureWatcher(entry: RootConnection, binary: BinaryInfo): Promise<WatcherPort> {
    entry.binary = binary;
    if (entry.watcher) return entry.watcher;
    if (this.stopped) throw new Error("Review Relay is stopping");
    const watcher = this.deps.startWatcher(entry.root, binary.path);
    entry.watcher = watcher;
    entry.unsubscribers.push(
      watcher.onState(() => this.onWatcherState(entry, watcher)),
      watcher.onStatus((status) => {
        if (status === "online" && entry.agentId) {
          const agent = this.agents.get(entry.agentId);
          if (agent) agent.lastError = null;
        }
      }),
    );
    let readyTimeout: unknown;
    const timedOut = new Promise<never>((_resolve, reject) => {
      readyTimeout = this.deps.clock.setTimeout(
        () => reject(new Error(`Timed out waiting for Review Relay at ${entry.root}`)),
        WATCHER_READY_MS,
      );
      entry.readyTimeouts.add(readyTimeout);
    });
    try {
      await Promise.race([watcher.ready(), timedOut]);
      return watcher;
    } catch (error) {
      if (entry.watcher === watcher) entry.watcher = undefined;
      for (const unsubscribe of entry.unsubscribers.splice(0)) unsubscribe();
      try {
        await watcher.stop();
      } catch (stopError) {
        this.deps.log(`stopping failed watcher for ${entry.root} failed: ${errorText(stopError)}`);
      }
      throw error;
    } finally {
      if (readyTimeout !== undefined) {
        this.deps.clock.clearTimeout(readyTimeout);
        entry.readyTimeouts.delete(readyTimeout);
      }
    }
  }

  private onWatcherState(entry: RootConnection, watcher: WatcherPort): void {
    void this.chain(entry.root, async () => {
      if (entry.watcher !== watcher || this.stopped) return;
      const doc = await watcher.fetchComments();
      const previousHash = entry.commentsHash;
      this.rememberDoc(entry, doc);
      if (previousHash === undefined || previousHash === entry.commentsHash) return;
      if (this.deps.settings().mode !== "auto" || !entry.agentId) return;
      this.armQuiet(entry);
    }).catch((error) => this.deps.log(`state event for ${entry.root} failed: ${errorText(error)}`));
  }

  private cacheDoc(entry: RootConnection, doc: CommentsDoc): void {
    entry.lastDoc = doc;
    entry.lastDocAt = this.deps.clock.now();
  }

  private rememberDoc(entry: RootConnection, doc: CommentsDoc): void {
    this.cacheDoc(entry, doc);
    entry.commentsHash = commentsHash(doc);
  }

  private armQuiet(entry: RootConnection): void {
    if (this.stopped) return;
    const now = this.deps.clock.now();
    const settings = this.deps.settings();
    const firstChangeAt = entry.quiet?.firstChangeAt ?? now;
    if (entry.quiet) {
      entry.quiet.cancelled = true;
      this.deps.clock.clearTimeout(entry.quiet.handle);
    }
    const at = Math.min(now + settings.quietSeconds * 1000, firstChangeAt + settings.maxWaitSeconds * 1000);
    const timer: QuietTimer = { handle: undefined, firstChangeAt, cancelled: false };
    timer.handle = this.deps.clock.setTimeout(() => {
      if (timer.cancelled) return;
      if (entry.quiet === timer) entry.quiet = undefined;
      void this.chain(entry.root, async () => {
        const agentId = entry.agentId;
        if (agentId) await this.runDecision(agentId, false);
      }).catch((error) => this.deps.log(`quiet decision for ${entry.root} failed: ${errorText(error)}`));
    }, Math.max(0, at - now));
    entry.quiet = timer;
  }

  private syncRetryInterval(): void {
    if (this.stopped || this.agents.size === 0) {
      if (this.retryInterval !== undefined) this.deps.clock.clearInterval(this.retryInterval);
      this.retryInterval = undefined;
      return;
    }
    if (this.retryInterval === undefined) {
      this.retryInterval = this.deps.clock.setInterval(() => void this.retryTick(), RETRY_INTERVAL_MS);
    }
  }

  private cancelQuiet(entry: RootConnection): void {
    if (!entry.quiet) return;
    entry.quiet.cancelled = true;
    this.deps.clock.clearTimeout(entry.quiet.handle);
    entry.quiet = undefined;
  }

  private async retryTick(): Promise<void> {
    if (this.retryRunning || this.stopped) return;
    this.retryRunning = true;
    try {
      await this.ensureRestored();
      if (this.deps.settings().mode !== "auto") return;
      const due = [...this.agents.entries()].filter(([agentId, agent]) => {
        const entry = this.roots.get(agent.root);
        return agent.dueForRetry && entry?.agentId === agentId && !entry.quiet;
      });
      for (const [agentId, agent] of due) {
        await this.chain(agent.root, async () => {
          if (!agent.dueForRetry) return;
          if (this.root(agent.root).watcher) await this.runDecision(agentId, false);
          else await this.restoreRoot(agent.root, agentId);
        });
      }
    } catch (error) {
      this.deps.log(`retry tick failed: ${errorText(error)}`);
    } finally {
      this.retryRunning = false;
    }
  }

  private async currentState(agentId: string, entry: RootConnection, clearPending: boolean): Promise<StoredState | null> {
    if (entry.agentId !== agentId) return null;
    const snapshot = await this.deps.agents.refresh(agentId);
    if (!snapshot || snapshot.archived || !snapshot.state || snapshot.state.root !== entry.root) {
      await this.forgetOnChain(agentId, entry, snapshot?.state ?? null);
      return null;
    }
    let state = cloneState(snapshot.state);
    if (clearPending && state.pending) {
      const pending = state.pending;
      const queue = await this.deps.agents.queueList(agentId);
      const replacementQueued = queue.some((item) => item.id === pending.messageId);
      if (pending.supersedes && replacementQueued) {
        try {
          await this.deps.agents.withdraw(agentId, pending.supersedes);
          const settledPending = { ...pending, keys: [...pending.keys] };
          delete settledPending.supersedes;
          state = { ...state, pending: settledPending };
          await this.deps.agents.setState(agentId, state);
        } catch (error) {
          this.deps.log(`finishing withdrawal for ${agentId} failed: ${errorText(error)}`);
        }
      } else if (!replacementQueued) {
        const supersededQueued =
          pending.supersedes !== undefined && queue.some((item) => item.id === pending.supersedes);
        // When M1 is still queued, keep tracking it as `pending`, so the next send merges with and
        // withdraws it, and a disconnect or forget still withdraws it.
        state = supersededQueued
          ? { ...state, pending: { messageId: pending.supersedes!, keys: [...pending.keys], overall: pending.overall, sentAt: pending.sentAt } }
          : withoutPending(state);
        if (pending.supersedes) {
          // M2 may never have reached the queue. Remove M2's claimed notifications so the next
          // decision sends every one of its keys again; a duplicate is safer than a lost thread.
          for (const key of pending.keys) delete state.notified[key];
          // A status poll can be the caller: make sure the retry tick sends them even if no
          // comment changes again.
          const agent = this.agents.get(agentId);
          if (agent) agent.dueForRetry = true;
        }
        await this.deps.agents.setState(agentId, state);
      }
    }
    return state;
  }

  private async runDecision(agentId: string, sendAll: boolean): Promise<DecisionResult> {
    const agent = this.agents.get(agentId);
    if (!agent) return { ok: true, sent: 0 };
    const entry = this.root(agent.root);
    if (entry.agentId !== agentId || (!sendAll && this.deps.settings().mode !== "auto")) {
      return { ok: true, sent: 0 };
    }
    try {
      const stored = await this.currentState(agentId, entry, true);
      if (!stored) return { ok: false, sent: 0, forgotten: true, error: "Agent is unavailable or archived" };
      if (!entry.watcher) throw new Error("Review Relay watcher is not running");
      const doc = await entry.watcher.fetchComments();
      this.rememberDoc(entry, doc);
      const next = decide(doc, stored);
      const keys = sendAll ? next.waiting.map((thread) => thread.key) : next.fresh.map((thread) => thread.key);
      const shouldSend = keys.length > 0 || next.overallChanged;
      if (!shouldSend) {
        let state = stored;
        // Send now with nothing waiting: a message held after Stop is out of date, so drop it rather
        // than leave it to go out with the user's next prompt. The timers leave it alone.
        if (sendAll && stored.pending && (await this.isHeld(agentId, stored.pending.messageId))) {
          const withdrawn = await this.deps.agents.withdraw(agentId, stored.pending.messageId);
          if (withdrawn.withdrawn) state = withoutPending(stored);
        }
        if (state !== stored || !sameNotified(stored.notified, next.pruned) || stored.overallHash !== next.nextOverallHash) {
          await this.deps.agents.setState(agentId, { ...state, notified: next.pruned, overallHash: next.nextOverallHash });
        }
        agent.dueForRetry = false;
        agent.failing = false;
        agent.lastError = null;
        return { ok: true, sent: 0, nothing: true };
      }
      const delivered = await this.deliver(agentId, keys, next.overallChanged, "notification", doc, next.pruned);
      if (delivered.ok) agent.dueForRetry = false;
      return {
        ok: delivered.ok,
        sent: delivered.ok ? keys.length : 0,
        error: delivered.error,
        forgotten: delivered.forgotten,
        reported: delivered.reported,
      };
    } catch (error) {
      agent.dueForRetry = true;
      agent.lastError = errorText(error);
      this.deps.log(`decision for ${agentId} failed: ${agent.lastError}`);
      return { ok: false, sent: 0, error: agent.lastError };
    }
  }

  private async deliver(
    agentId: string,
    keys: string[],
    overall: boolean,
    kind: "start" | "notification",
    doc: CommentsDoc,
    baseNotified?: Record<string, number>,
  ): Promise<DeliveryResult> {
    const agent = this.agents.get(agentId);
    if (!agent) return { ok: true, reported: false, forgotten: false };
    const entry = this.root(agent.root);
    if (entry.agentId !== agentId) return { ok: true, reported: false, forgotten: false };
    let previous: StoredState;
    try {
      const snapshot = await this.deps.agents.refresh(agentId);
      if (!snapshot || snapshot.archived || !snapshot.state || snapshot.state.root !== entry.root) {
        await this.forgetOnChain(agentId, entry, snapshot?.state ?? null);
        return { ok: false, reported: false, forgotten: true, error: "Agent is unavailable or archived" };
      }
      previous = cloneState(snapshot.state);
      const found = await this.deps.findBinary();
      if (!found.ok) throw new Error(found.error);
      entry.binary = found.binary;
      const queue = await this.deps.agents.queueList(agentId);
      const oldPending = previous.pending;
      const oldItem = oldPending ? queue.find((item) => item.id === oldPending.messageId) : undefined;
      const merge = oldItem ? oldPending : undefined;
      // After a Stop, Paseo holds the queue. The next send releases it and the held message goes
      // first, so it must be withdrawn before the replacement is sent, not after.
      const withdrawFirst = Boolean(merge && oldItem?.held);
      const waiting = waitingThreads(doc);
      const waitingKeys = new Set(waiting.map((thread) => thread.key));
      const carried = merge ? merge.keys.filter((key) => waitingKeys.has(key) && !keys.includes(key)) : [];
      const allKeys = [...keys, ...carried];
      const allOverall = overall || (merge?.overall ?? false);
      const now = this.deps.clock.now();
      const notified = { ...(baseNotified ?? previous.notified) };
      for (const key of keys) notified[key] = now;
      for (const key of carried) {
        if (previous.notified[key] !== undefined) notified[key] = previous.notified[key];
      }
      const messageId = this.deps.newId();
      const next: StoredState = {
        ...previous,
        notified,
        overallHash: overallHashOf(doc.overall),
        pending: {
          messageId,
          keys: allKeys,
          overall: allOverall,
          sentAt: now,
          ...(merge ? { supersedes: merge.messageId } : {}),
        },
      };
      const selected = new Set(allKeys);
      const text = kind === "start"
        ? startMessage({
            binaryPath: found.binary.path,
            root: entry.root,
            waitingCount: waiting.length,
            hasOverall: doc.overall.trim() !== "",
          })
        : notificationMessage({
            binaryPath: found.binary.path,
            root: entry.root,
            threads: waiting.filter((thread) => selected.has(thread.key)),
            overallChanged: allOverall,
          });
      await this.deps.agents.setState(agentId, next);
      // `next` names the held message as superseded: if this stops between the withdrawal and the
      // send, the next restore finds neither queued and sends their threads again.
      if (withdrawFirst) await this.deps.agents.withdraw(agentId, merge!.messageId);
      try {
        try {
          await this.deps.agents.send(agentId, text, messageId);
        } catch {
          await this.deps.agents.send(agentId, text, messageId);
        }
      } catch (error) {
        try {
          await this.deps.agents.setState(agentId, withdrawFirst ? withoutMessage(previous, merge!) : previous);
        } catch (rollbackError) {
          this.deps.log(`send rollback failed for ${agentId}: ${errorText(rollbackError)}`);
        }
        return this.deliveryFailed(agentId, errorText(error));
      }
      agent.dueForRetry = false;
      agent.failing = false;
      agent.lastError = null;
      if (merge) {
        try {
          if (!withdrawFirst) await this.deps.agents.withdraw(agentId, merge.messageId);
          const pending = { ...next.pending! };
          delete pending.supersedes;
          await this.deps.agents.setState(agentId, { ...next, pending });
        } catch (error) {
          this.deps.log(`withdrawing superseded message for ${agentId} failed: ${errorText(error)}`);
        }
      }
      return { ok: true, reported: false, forgotten: false };
    } catch (error) {
      return this.deliveryFailed(agentId, errorText(error));
    }
  }

  private async deliveryFailed(agentId: string, message: string): Promise<DeliveryResult> {
    const agent = this.agents.get(agentId);
    if (!agent) return { ok: false, reported: false, forgotten: false, error: message };
    agent.dueForRetry = true;
    agent.lastError = message;
    this.deps.log(`send to ${agentId} failed: ${message}`);
    // One row per run of failures from the timers; `reported` says whether this call wrote it, so a
    // command can still answer the user during that run.
    if (agent.failing) return { ok: false, reported: false, forgotten: false, error: message };
    agent.failing = true;
    await this.append(agentId, "error", message);
    return { ok: false, reported: true, forgotten: false, error: message };
  }

  private async disconnectOther(agentId: string, root: string): Promise<string> {
    const snapshot = await this.deps.agents.refresh(agentId);
    const title = snapshot?.title ?? agentId;
    this.cancelQuiet(this.root(root));
    if (snapshot && !snapshot.archived) {
      await this.deps.agents.setState(agentId, null);
    }
    await this.withdrawPending(agentId, snapshot?.state ?? null);
    if (snapshot && !snapshot.archived) await this.append(agentId, "info", "Moved to another agent");
    this.agents.delete(agentId);
    this.syncRetryInterval();
    return title;
  }

  private async forgetOnChain(agentId: string, entry: RootConnection, state: StoredState | null): Promise<void> {
    if (entry.agentId === agentId) {
      this.cancelQuiet(entry);
      entry.agentId = undefined;
    }
    this.agents.delete(agentId);
    this.syncRetryInterval();
    await this.withdrawPending(agentId, state);
    await this.stopWatcherIfUnused(entry);
  }

  private async withdrawPending(agentId: string, state: StoredState | null): Promise<void> {
    if (!state?.pending) return;
    const ids = [state.pending.messageId, state.pending.supersedes].filter((id): id is string => Boolean(id));
    for (const id of [...new Set(ids)]) {
      try {
        await this.deps.agents.withdraw(agentId, id);
      } catch (error) {
        this.deps.log(`withdrawal of ${id} from ${agentId} failed: ${errorText(error)}`);
      }
    }
  }

  private async stopWatcherIfUnused(entry: RootConnection): Promise<void> {
    if ([...this.agents.values()].some((agent) => agent.root === entry.root)) return;
    const watcher = entry.watcher;
    if (!watcher) return;
    entry.watcher = undefined;
    for (const unsubscribe of entry.unsubscribers.splice(0)) unsubscribe();
    try {
      await watcher.stop();
    } catch (error) {
      this.deps.log(`stopping watcher for ${entry.root} failed: ${errorText(error)}`);
    }
  }

  private async connectError(agentId: string, message: string): Promise<ConnectResult> {
    await this.append(agentId, "error", message);
    return { ok: false, error: message };
  }

  /** `append` for an agent this class may not know: never writes to an archived one. */
  private async appendIfLive(agentId: string, level: "info" | "error", text: string): Promise<void> {
    let snapshot: AgentSnapshot | null;
    try {
      snapshot = await this.deps.agents.refresh(agentId);
    } catch (error) {
      this.deps.log(`checking ${agentId} before a timeline row failed: ${errorText(error)}`);
      return;
    }
    if (snapshot && !snapshot.archived) await this.append(agentId, level, text);
  }

  private async append(agentId: string, level: "info" | "error", text: string): Promise<void> {
    try {
      await this.deps.agents.appendRow(agentId, level, text);
    } catch (error) {
      this.deps.log(`timeline row for ${agentId} failed: ${errorText(error)}`);
    }
  }
}

class ConnectFailure extends Error {
  readonly reported: boolean;

  constructor(message: string, reported: boolean) {
    super(message);
    this.reported = reported;
  }
}

/** A request to one review: method, path and JSON body; resolves to the response body. */
export type ReviewRequest = <T = unknown>(method: string, path: string, body?: unknown) => Promise<T>;

/** reviewFor's answer when the calling agent is not the one connected to a review's root. */
export class NotConnectedError extends Error {
  constructor(message = "Not connected to Review Relay") {
    super(message);
    this.name = "NotConnectedError";
  }
}
