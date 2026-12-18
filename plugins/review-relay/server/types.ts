// Shared server-side types and the ports that keep `connections.ts` testable without Paseo or
// a real Review Relay binary. See dev/docs/plans/review-relay.md (revision 3) for the design.

// ---------------------------------------------------------------------------------------------
// Review Relay data, as `GET /v1/comments` returns it (core internal/review/model.go, F3).

export interface ReviewComment {
  id: string;
  /** Set on replies. Replies are never nested. */
  parentId?: string;
  path: string;
  /** Zero-based, inclusive. */
  line: number;
  endLine: number;
  body: string;
  author: string;
  source: "human" | "agent";
  createdAt: string;
  /** Set on the root comment of a thread only. */
  resolved?: boolean;
}

export interface CommentsDoc {
  overall: string;
  /** One flat list in the order comments were added. A reply goes at the end. */
  comments: ReviewComment[];
}

// ---------------------------------------------------------------------------------------------
// State kept on the agent as `metadata.reviewRelay` (plan: "State kept on the agent").

export interface PendingMessage {
  messageId: string;
  /** The waiting-thread keys this message lists. */
  keys: string[];
  /** Whether this message mentions that the overall comment changed. */
  overall: boolean;
  /** Epoch milliseconds. */
  sentAt: number;
  /** An older message of ours that this one replaces and that still has to be withdrawn. */
  supersedes?: string;
  /**
   * Written with the state, before the send; cleared once the send succeeded. A message still
   * marked and not in the queue may never have gone out: its threads are sent again and `mode`, the
   * mode before it (absent: Immediate), comes back.
   */
  unconfirmed?: { mode?: SendMode };
}

export interface StoredState {
  connected: true;
  root: string;
  workspaceId: string | null;
  /** Epoch milliseconds. The latest connect wins when several agents claim one root. */
  connectedAt: number;
  /** Waiting-thread key -> epoch milliseconds of the send that carried it. */
  notified: Record<string, number>;
  overallHash: string;
  pending?: PendingMessage;
  /** Absent means "immediate". In "review" nothing is sent until the user submits. */
  mode?: SendMode;
}

export type SendMode = "immediate" | "review";

export const METADATA_KEY = "reviewRelay";

// ---------------------------------------------------------------------------------------------
// Waiting threads (plan: "Terms").

export interface WaitingThread {
  /** `<id of the last comment>:<hash of its body>`. */
  key: string;
  /** The thread's root comment id (`parentId ?? id`). */
  threadId: string;
  /** The last comment (by list order), which is from a human. */
  last: ReviewComment;
  /** The thread's current location, from its root comment. */
  path: string;
  line: number;
  endLine: number;
}

// ---------------------------------------------------------------------------------------------
// Ports: what connections.ts needs from the outside world.

/** A snapshot of one agent, from `ref(id).refresh()` or `agents.list()`. */
export interface AgentSnapshot {
  id: string;
  title: string | null;
  cwd: string | null;
  workspaceId: string | null;
  status: string | null;
  archived: boolean;
  /** `metadata.reviewRelay` if it parses as a StoredState, else null. */
  state: StoredState | null;
}

export interface QueueItemInfo {
  id: string;
  /** e.g. "queued" | "dispatching"; whatever the daemon reports. */
  state?: string;
  /**
   * Paseo holds an agent's queue after its turn is stopped, until the next message to it. That
   * message releases the hold, and the held items go first.
   */
  held?: boolean;
}

export type WithdrawResult =
  | { withdrawn: true }
  | { withdrawn: false; reason: "not_found" | "already_dispatching" | string };

export interface AgentPort {
  /** Fresh snapshot (calls `ref(id).refresh()`). Null if the agent no longer exists. */
  refresh(agentId: string): Promise<AgentSnapshot | null>;
  /** Every agent that is not archived, all pages. */
  listAgents(): Promise<AgentSnapshot[]>;
  /** Writes `metadata.reviewRelay`; `null` removes it. */
  setState(agentId: string, state: StoredState | null): Promise<void>;
  /** `send(text, { activeTurnBehavior: "queue", messageId })`. */
  send(agentId: string, text: string, messageId: string): Promise<void>;
  queueList(agentId: string): Promise<QueueItemInfo[]>;
  withdraw(agentId: string, messageId: string): Promise<WithdrawResult>;
  /** Appends a plugin row (kind TIMELINE_KIND) to the agent's chat. */
  appendRow(agentId: string, level: "info" | "error", text: string): Promise<void>;
  /**
   * Reloads the agent's session so `agent.open.before` reruns (attaching the review_relay_* tools),
   * but only when the agent is idle and has no background work: a reload interrupts a running turn
   * and kills background shells. Returns whether it reloaded.
   */
  reloadIfIdle(agentId: string): Promise<boolean>;
}

/** Events and requests of one `review-relay attach` child (see watcher.ts). */
export interface WatcherPort {
  readonly root: string;
  /** "starting" until `attached`; "offline" after a permanent error or 10 failures in a row. */
  readonly status: "starting" | "online" | "offline";
  readonly lastError: string | null;
  /** Resolves on the first `attached`; rejects if the watcher goes offline first. */
  ready(): Promise<void>;
  /**
   * One request over attach: `{method, path, body?}` in, the parsed body out. GETs alone get one
   * retry (watcher.ts).
   */
  request<T = unknown>(method: string, path: string, body?: unknown): Promise<T>;
  /** GET /v1/comments over attach. */
  fetchComments(): Promise<CommentsDoc>;
  /** Called on every `state` event (also after a re-attach). Returns an unsubscribe function. */
  onState(listener: () => void): () => void;
  /** Called whenever `status` changes. */
  onStatus(listener: (status: WatcherPort["status"]) => void): () => void;
  /** Closes stdin, then terminates after 3 s. */
  stop(): Promise<void>;
}

export interface BinaryInfo {
  path: string;
  version: string;
}

export type BinaryLookup = { ok: true; binary: BinaryInfo } | { ok: false; error: string };

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface ConnectionsDeps {
  agents: AgentPort;
  /** Starts (does not reuse) a watcher for `root` with the given binary. */
  startWatcher(root: string, binaryPath: string): WatcherPort;
  findBinary(): Promise<BinaryLookup>;
  /** Root as the core computes it (root.ts). Throws if the folder does not exist. */
  resolveRoot(cwd: string): Promise<string>;
  clock: Clock;
  /** New unique message id. */
  newId(): string;
  log(line: string): void;
}
