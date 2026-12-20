// Per-root chains, restore, connect/disconnect, the send path and notifications.
// dev/docs/review-relay/design.md: "Stored state", "Start-up and restore", "Sending",
// "Connecting and disconnecting", and "Concurrency" under "Watchers".
import type { ReviewStatus, ViewerAgent } from "../shared/contracts.ts";
import { commentsHash, decide, overallHashOf, waitingThreads } from "./decide.ts";
import { notificationMessage, startMessage } from "./messages.ts";
import type {
  AgentSnapshot,
  BinaryInfo,
  CommentsDoc,
  ConnectionsDeps,
  PendingMessage,
  SendMode,
  StoredState,
  WatcherPort,
  WithdrawResult,
} from "./types.ts";

export interface ConnectResult {
  ok: boolean;
  root?: string;
  movedFrom?: string;
  error?: string;
}

interface RootConnection {
  root: string;
  agentId?: string;
  watcher?: WatcherPort;
  unsubscribers: (() => void)[];
  readyTimeouts: Set<unknown>;
  binary?: BinaryInfo;
  commentsHash?: string;
  lastDoc?: CommentsDoc;
  lastDocAt: number;
}

interface AgentConnection {
  root: string;
  workspaceId: string | null;
  /** Set when a later submit or comment event should retry; the pill offers Retry, or Submit review in Review mode. */
  needsResend: boolean;
  /** One error row per run of failures. */
  failing: boolean;
  /** The stored mode, cached so a comment event needs no agent read in Review mode. */
  mode: SendMode;
  lastError: string | null;
}

interface DeliveryResult {
  ok: boolean;
  reported: boolean;
  forgotten: boolean;
  error?: string;
  /** The message sent, on success. */
  messageId?: string;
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
const USAGE = "Use /review-relay to connect, or add off, review, submit, install or view [files].";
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
  // No overall comment hashes to "": a non-blank one counts as changed, so the next message says so.
  if (message.overall) next.overallHash = "";
  return next;
}

/** `state` with `mode` stored; Immediate is stored as no mode. Undefined `mode` leaves it as it is. */
function withMode(state: StoredState, mode: SendMode | undefined): StoredState {
  if (mode === undefined) return state;
  const next = { ...state };
  if (mode === "review") next.mode = "review";
  else delete next.mode;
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
  private readonly connectionListeners = new Set<(root: string) => void>();
  private restorePromise: Promise<void> | null = null;
  private stopped = false;
  private readonly deps: ConnectionsDeps;

  constructor(deps: ConnectionsDeps) {
    this.deps = deps;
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
      let startMessage: string | undefined;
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
        entry.agentId = agentId;
        this.agents.set(agentId, {
          root,
          workspaceId: snapshot.workspaceId,
          needsResend: previousAgent?.root === root ? previousAgent.needsResend : false,
          mode: "immediate",
          failing: previousAgent?.root === root ? previousAgent.failing : false,
          lastError: null,
        });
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
        startMessage = delivered.messageId;

        let movedFrom: string | undefined;
        if (previousRootAgent && previousRootAgent !== agentId) {
          movedFrom = await this.disconnectOther(previousRootAgent, root);
        }
        await this.append(agentId, "info", `Connected to Review Relay at ${root}`);
        this.connectionChanged(root);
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
          // The start message went out before the takeover failed: the agent is not connected.
          if (startMessage && previousRootAgent !== agentId) {
            await this.withdrawIds(agentId, [startMessage]);
          }
        }
        await this.stopWatcherIfUnused(entry);
        // This connect read the comments, so a change made meanwhile has no state event left to
        // send it: decide now for the agent that keeps the review.
        if (previousRootAgent && this.agents.get(previousRootAgent)?.root === root) {
          await this.runDecision(previousRootAgent, false);
        }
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
      try {
        await this.deps.agents.setState(agentId, null);
      } catch (error) {
        return { ok: false, error: errorText(error) };
      }
      const withdrawn = await this.withdrawPending(agentId, snapshot.state);
      entry.agentId = undefined;
      this.agents.delete(agentId);
      this.connectionChanged(agent.root);
      await this.stopWatcherIfUnused(entry);
      await this.append(agentId, "info", "Disconnected from Review Relay");
      if (!withdrawn) {
        await this.append(agentId, "error", "The plugin's last message could not be taken back from the queue; the agent may still get it.");
      }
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

  /**
   * The pill's Submit, Send and Retry, and `/review-relay submit`: one message with the threads not
   * yet sent, the overall comment if it changed, and a held message's threads; then Immediate mode.
   * A missing or offline watcher is started first. Answers in the chat unless it sends in Immediate mode.
   */
  async submit(agentId: string): Promise<{ ok: boolean; sent: number; error?: string }> {
    await this.ensureRestored();
    const agent = this.agents.get(agentId);
    if (!agent) {
      await this.appendIfLive(agentId, "error", NOT_CONNECTED);
      return { ok: false, sent: 0, error: "Agent is not connected" };
    }
    let wasReview = false;
    const result = await this.chain(agent.root, async (): Promise<DecisionResult> => {
      const entry = this.root(agent.root);
      // A connect queued ahead of this one replaces the agent's entry.
      const current = this.agents.get(agentId);
      if (entry.agentId !== agentId || current?.root !== agent.root) {
        return { ok: false, sent: 0, forgotten: true, error: "Agent is not connected" };
      }
      try {
        if (entry.watcher?.status === "offline") await this.dropWatcher(entry);
        if (!entry.watcher) await this.startRootWatcher(entry);
      } catch (error) {
        current.needsResend = true;
        current.lastError = errorText(error);
        return { ok: false, sent: 0, error: current.lastError };
      }
      wasReview = current.mode === "review";
      return this.runDecision(agentId, true, "immediate");
    });
    if (result.ok && wasReview && !result.forgotten) {
      await this.appendIfLive(
        agentId,
        "info",
        `${result.nothing ? "Nothing waiting to send" : "Review submitted"}. New comments are sent at once again.`,
      );
    } else if (result.nothing) await this.appendIfLive(agentId, "info", "Nothing waiting to send");
    else if (!result.ok && !result.reported && !result.forgotten && result.error) {
      await this.appendIfLive(agentId, "error", `Send failed: ${result.error}`);
    }
    return { ok: result.ok, sent: result.sent, ...(result.error ? { error: result.error } : {}) };
  }

  /** The pill's Review and `/review-relay review`: comments are held until the user submits. */
  async startReview(agentId: string): Promise<{ ok: boolean; error?: string }> {
    await this.ensureRestored();
    const agent = this.agents.get(agentId);
    if (!agent) {
      await this.appendIfLive(agentId, "error", NOT_CONNECTED);
      return { ok: false, error: "Agent is not connected" };
    }
    try {
      const previous = await this.chain(agent.root, () => this.enterReview(agentId, this.root(agent.root)));
      if (previous === null) return { ok: false, error: "Agent is not connected" };
      await this.appendIfLive(
        agentId,
        "info",
        previous === "review"
          ? "Already reviewing. Submit to send the comments."
          : "Review started: comments are held until you submit.",
      );
      return { ok: true };
    } catch (error) {
      await this.appendIfLive(agentId, "error", `Could not start the review: ${errorText(error)}`);
      return { ok: false, error: errorText(error) };
    }
  }

  /**
   * Stores Review mode; returns the mode it replaced, or null when the agent is no longer connected.
   * A message held after Stop is withdrawn and its threads count as unsent, so the user's next prompt
   * can't release it during the review: they go with the submit. Run on the chain.
   */
  private async enterReview(agentId: string, entry: RootConnection): Promise<SendMode | null> {
    const agent = this.agents.get(agentId);
    const current = await this.currentState(agentId, entry, true);
    if (!agent || !current) return null;
    if (current.mode === "review") {
      agent.mode = "review";
      return "review";
    }
    const keep: StoredState = { ...cloneState(current), mode: "review" };
    const pending = current.pending;
    // A queue that can't be read fails the start: a held message could go out during the review.
    const queue = pending ? await this.deps.agents.queueList(agentId) : [];
    if (pending && queue.some((item) => item.id === pending.messageId && item.held === true)) {
      // State first, as in `deliver`: a failure after the write sends the threads twice, never zero times.
      await this.deps.agents.setState(agentId, { ...withoutMessage(current, pending), mode: "review" });
      let withdrawn: WithdrawResult;
      try {
        withdrawn = await this.deps.agents.withdraw(agentId, pending.messageId);
      } catch (error) {
        await this.deps.agents.setState(agentId, current);
        throw new Error(`the held message could not be taken back: ${errorText(error)}`);
      }
      // Not withdrawn: it is already going out, so keep tracking it.
      if (!withdrawn.withdrawn) await this.deps.agents.setState(agentId, keep);
      agent.mode = "review";
      return "immediate";
    }
    await this.deps.agents.setState(agentId, keep);
    agent.mode = "review";
    return "immediate";
  }

  /** The pane's agent chip: the connected agent's id and current title, or null. */
  async connectedAgent(root: string): Promise<ViewerAgent | null> {
    const agentId = this.roots.get(root)?.agentId;
    if (!agentId || this.agents.get(agentId)?.root !== root) return null;
    const snapshot = await this.deps.agents.refresh(agentId);
    if (!snapshot || snapshot.archived || this.roots.get(root)?.agentId !== agentId) return null;
    return { id: snapshot.id, title: snapshot.title ?? snapshot.id };
  }

  /** Notifies panes after a root's connected agent changes, including restore and disconnect. */
  onConnectionChange(listener: (root: string) => void): () => void {
    this.connectionListeners.add(listener);
    return () => this.connectionListeners.delete(listener);
  }

  private connectionChanged(root: string): void {
    for (const listener of this.connectionListeners) {
      try {
        listener(root);
      } catch (error) {
        this.deps.log(`viewer connection listener failed for ${root}: ${errorText(error)}`);
      }
    }
  }

  async status(agentId: string): Promise<Omit<ReviewStatus, "tmpdir">> {
    await this.ensureRestored();
    const none = { connected: false, waiting: 0, unsent: 0, overallUnsent: false, online: false, mode: "immediate" } as const;
    const agent = this.agents.get(agentId);
    if (!agent) return none;
    return this.chain(agent.root, async () => {
      const entry = this.root(agent.root);
      if (entry.agentId !== agentId) return none;
      const current = await this.currentState(agentId, entry, true);
      if (!current) return none;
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
      const decision = doc && online ? decide(doc, current) : null;
      const agentState = this.agents.get(agentId);
      const error = agentState?.lastError ?? watcher?.lastError ?? fetchError ?? undefined;
      const held = current.pending ? await this.isHeld(agentId, current.pending.messageId) : false;
      return {
        connected: true,
        root: agent.root,
        waiting: decision?.waiting.length ?? 0,
        unsent: decision?.fresh.length ?? 0,
        overallUnsent: decision?.overallChanged ?? false,
        online,
        ...(entry.binary ? { binary: entry.binary.path, version: entry.binary.version } : {}),
        mode: current.mode ?? "immediate",
        ...(held ? { held: true } : {}),
        ...(agentState?.needsResend ? { failed: true } : {}),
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

  /** Plugin cleanup: stop every watcher. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const entry of this.roots.values()) {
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
        needsResend: false,
        failing: false,
        mode: state.mode ?? "immediate",
        lastError: null,
      });
    }
    for (const [root] of winners) this.connectionChanged(root);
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
      await this.startRootWatcher(entry);
      const current = await this.currentState(agentId, entry, true);
      if (current) await this.runDecision(agentId, false);
    } catch (error) {
      const agent = this.agents.get(agentId);
      if (agent?.root === root) {
        agent.lastError = errorText(error);
        agent.needsResend = true;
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

  private async startRootWatcher(entry: RootConnection): Promise<WatcherPort> {
    const found = await this.deps.findBinary();
    if (!found.ok) throw new Error(found.error);
    return this.ensureWatcher(entry, found.binary);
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
      let doc: CommentsDoc;
      try {
        doc = await watcher.fetchComments();
      } catch (error) {
        // The change is unread: the pill offers Retry, and the next event decides again.
        const agent = entry.agentId ? this.agents.get(entry.agentId) : undefined;
        if (agent && agent.mode === "immediate") {
          agent.needsResend = true;
          agent.lastError = errorText(error);
        }
        throw error;
      }
      const previousHash = entry.commentsHash;
      this.rememberDoc(entry, doc);
      const agentId = entry.agentId;
      const agent = agentId ? this.agents.get(agentId) : undefined;
      if (!agentId || !agent || agent.mode === "review") return;
      // Also after a failure: a restore that failed before reading the comments left no hash.
      if (previousHash === entry.commentsHash && !agent.needsResend) return;
      await this.runDecision(agentId, false);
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

  private async currentState(agentId: string, entry: RootConnection, clearPending: boolean): Promise<StoredState | null> {
    if (entry.agentId !== agentId) return null;
    const snapshot = await this.deps.agents.refresh(agentId);
    if (!snapshot || snapshot.archived || !snapshot.state || snapshot.state.root !== entry.root) {
      await this.forgetOnChain(agentId, entry, snapshot?.state ?? null);
      return null;
    }
    let state = cloneState(snapshot.state);
    const agent = this.agents.get(agentId);
    if (agent) agent.mode = state.mode ?? "immediate";
    if (clearPending && state.pending) {
      const pending = state.pending;
      const queue = await this.deps.agents.queueList(agentId);
      const replacementQueued = queue.some((item) => item.id === pending.messageId);
      if (pending.supersedes && replacementQueued) {
        try {
          await this.deps.agents.withdraw(agentId, pending.supersedes);
          const settledPending = { ...pending, keys: [...pending.keys] };
          delete settledPending.supersedes;
          delete settledPending.unconfirmed;
          state = { ...state, pending: settledPending };
          await this.deps.agents.setState(agentId, state);
        } catch (error) {
          this.deps.log(`finishing withdrawal for ${agentId} failed: ${errorText(error)}`);
        }
      } else if (replacementQueued && pending.unconfirmed) {
        // It went out, but the write that said so did not happen.
        const confirmed = { ...pending, keys: [...pending.keys] };
        delete confirmed.unconfirmed;
        state = { ...state, pending: confirmed };
        try {
          await this.deps.agents.setState(agentId, state);
        } catch (error) {
          this.deps.log(`confirming the message of ${agentId} failed: ${errorText(error)}`);
        }
      } else if (!replacementQueued) {
        const supersededQueued =
          pending.supersedes !== undefined && queue.some((item) => item.id === pending.supersedes);
        // When M1 is still queued, keep tracking it as `pending`, so the next send merges with and
        // withdraws it, and a disconnect or forget still withdraws it.
        state = supersededQueued
          ? { ...state, pending: { messageId: pending.supersedes!, keys: [...pending.keys], overall: pending.overall, sentAt: pending.sentAt } }
          : withoutPending(state);
        const unconfirmed = pending.unconfirmed;
        if (unconfirmed) {
          // The send may never have happened (a crash, or a failed send whose rollback failed too):
          // undo what the state written before it claimed, the mode included.
          state = withMode(state, unconfirmed.mode ?? "immediate");
          if (agent) agent.mode = unconfirmed.mode ?? "immediate";
        }
        if (pending.supersedes || unconfirmed) {
          // M2 may never have reached the queue. Remove M2's claimed notifications so the next
          // decision sends every one of its keys again; a duplicate is safer than a lost thread.
          for (const key of pending.keys) delete state.notified[key];
          if (pending.overall) state.overallHash = "";
          // A status poll can be the caller: the pill then offers Retry. In Immediate mode the next
          // change sends them too.
          if (agent) agent.needsResend = true;
        }
        await this.deps.agents.setState(agentId, state);
      }
    }
    return state;
  }

  /**
   * `sendAll` is a submit: it also sends an overall-only change and a held message's threads.
   * `mode`, when given, is stored with the outcome; a failed send leaves the old mode.
   */
  private async runDecision(agentId: string, sendAll: boolean, mode?: SendMode): Promise<DecisionResult> {
    const agent = this.agents.get(agentId);
    if (!agent) return { ok: true, sent: 0 };
    const entry = this.root(agent.root);
    if (entry.agentId !== agentId) return { ok: true, sent: 0 };
    try {
      const stored = await this.currentState(agentId, entry, true);
      if (!stored) return { ok: false, sent: 0, forgotten: true, error: "Agent is unavailable or archived" };
      if (!sendAll && (stored.mode ?? "immediate") === "review") return { ok: true, sent: 0 };
      if (!entry.watcher) throw new Error("Review Relay watcher is not running");
      const doc = await entry.watcher.fetchComments();
      this.rememberDoc(entry, doc);
      const next = decide(doc, stored);
      // Threads already in a message are not listed again. A message that is still queued carries its
      // own threads into the replacement (`deliver`), so a held one is resent whole by a submit.
      const keys = next.fresh.map((thread) => thread.key);
      const waitingKeys = new Set(next.waiting.map((thread) => thread.key));
      const heldStillWaiting =
        sendAll &&
        stored.pending !== undefined &&
        stored.pending.keys.some((key) => waitingKeys.has(key)) &&
        (await this.isHeld(agentId, stored.pending.messageId));
      // An overall change alone waits for the next message or a submit.
      const shouldSend = keys.length > 0 || (sendAll && (next.overallChanged || heldStillWaiting));
      if (!shouldSend) {
        let state = stored;
        // Submit with nothing waiting: a message held after Stop is out of date, so drop it rather
        // than leave it to go out with the user's next prompt. A comment change leaves it alone.
        if (sendAll && stored.pending && (await this.isHeld(agentId, stored.pending.messageId))) {
          const withdrawn = await this.deps.agents.withdraw(agentId, stored.pending.messageId);
          if (withdrawn.withdrawn) state = withoutPending(stored);
        }
        // An unsent overall change keeps its old hash, so it still counts as changed next time.
        const overallHash = next.overallChanged ? stored.overallHash : next.nextOverallHash;
        const modeChanges = mode !== undefined && mode !== (stored.mode ?? "immediate");
        if (state !== stored || modeChanges || !sameNotified(stored.notified, next.pruned) || stored.overallHash !== overallHash) {
          await this.deps.agents.setState(agentId, withMode({ ...state, notified: next.pruned, overallHash }, mode));
        }
        if (mode !== undefined) agent.mode = mode;
        agent.needsResend = false;
        agent.failing = false;
        agent.lastError = null;
        return { ok: true, sent: 0, nothing: true };
      }
      const delivered = await this.deliver(agentId, keys, next.overallChanged, "notification", doc, next.pruned, mode);
      return {
        ok: delivered.ok,
        sent: delivered.ok ? keys.length : 0,
        error: delivered.error,
        forgotten: delivered.forgotten,
        reported: delivered.reported,
      };
    } catch (error) {
      agent.needsResend = true;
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
    mode?: SendMode,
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
      const next: StoredState = withMode({
        ...previous,
        notified,
        overallHash: overallHashOf(doc.overall),
        pending: {
          messageId,
          keys: allKeys,
          overall: allOverall,
          sentAt: now,
          ...(merge ? { supersedes: merge.messageId } : {}),
          unconfirmed: previous.mode ? { mode: previous.mode } : {},
        },
      }, mode);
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
          // `next` still marks the message unconfirmed: the next read finds it missing and undoes it.
          this.deps.log(`send rollback failed for ${agentId}: ${errorText(rollbackError)}`);
        }
        return this.deliveryFailed(agentId, errorText(error));
      }
      agent.needsResend = false;
      agent.failing = false;
      agent.lastError = null;
      if (mode !== undefined) agent.mode = mode;
      let superseded = merge && !withdrawFirst;
      if (superseded) {
        try {
          await this.deps.agents.withdraw(agentId, merge!.messageId);
          superseded = false;
        } catch (error) {
          // `supersedes` stays, so the next read finishes the withdrawal.
          this.deps.log(`withdrawing superseded message for ${agentId} failed: ${errorText(error)}`);
        }
      }
      const confirmed = { ...next.pending!, keys: [...next.pending!.keys] };
      delete confirmed.unconfirmed;
      if (!superseded) delete confirmed.supersedes;
      try {
        await this.deps.agents.setState(agentId, { ...next, pending: confirmed });
      } catch (error) {
        // The mark stays: the next read clears it if the message is queued, or sends its threads again.
        this.deps.log(`confirming the message of ${agentId} failed: ${errorText(error)}`);
      }
      return { ok: true, reported: false, forgotten: false, messageId };
    } catch (error) {
      return this.deliveryFailed(agentId, errorText(error));
    }
  }

  private async deliveryFailed(agentId: string, message: string): Promise<DeliveryResult> {
    const agent = this.agents.get(agentId);
    if (!agent) return { ok: false, reported: false, forgotten: false, error: message };
    agent.needsResend = true;
    agent.lastError = message;
    this.deps.log(`send to ${agentId} failed: ${message}`);
    // One row per run of failures; `reported` says whether this call wrote it, so a
    // command can still answer the user during that run.
    if (agent.failing) return { ok: false, reported: false, forgotten: false, error: message };
    agent.failing = true;
    await this.append(agentId, "error", message);
    return { ok: false, reported: true, forgotten: false, error: message };
  }

  private async disconnectOther(agentId: string, root: string): Promise<string> {
    const snapshot = await this.deps.agents.refresh(agentId);
    const title = snapshot?.title ?? agentId;
    if (snapshot && !snapshot.archived) {
      await this.deps.agents.setState(agentId, null);
    }
    await this.withdrawPending(agentId, snapshot?.state ?? null);
    if (snapshot && !snapshot.archived) await this.append(agentId, "info", "Moved to another agent");
    this.agents.delete(agentId);
    return title;
  }

  private async forgetOnChain(agentId: string, entry: RootConnection, state: StoredState | null): Promise<void> {
    const changed = entry.agentId === agentId;
    if (changed) entry.agentId = undefined;
    this.agents.delete(agentId);
    if (changed) this.connectionChanged(entry.root);
    await this.withdrawPending(agentId, state);
    await this.stopWatcherIfUnused(entry);
  }

  /** Returns whether every withdrawal was answered; `not_found` and the like count as answered. */
  private async withdrawPending(agentId: string, state: StoredState | null): Promise<boolean> {
    if (!state?.pending) return true;
    return this.withdrawIds(agentId, [state.pending.messageId, state.pending.supersedes]);
  }

  private async withdrawIds(agentId: string, ids: (string | undefined)[]): Promise<boolean> {
    let answered = true;
    for (const id of new Set(ids.filter((one): one is string => Boolean(one)))) {
      try {
        await this.deps.agents.withdraw(agentId, id);
      } catch (error) {
        answered = false;
        this.deps.log(`withdrawal of ${id} from ${agentId} failed: ${errorText(error)}`);
      }
    }
    return answered;
  }

  private async stopWatcherIfUnused(entry: RootConnection): Promise<void> {
    if ([...this.agents.values()].some((agent) => agent.root === entry.root)) return;
    await this.dropWatcher(entry);
  }

  private async dropWatcher(entry: RootConnection): Promise<void> {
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
