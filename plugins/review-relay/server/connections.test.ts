import assert from "node:assert/strict";
import { test } from "node:test";
import { Connections, NotConnectedError } from "./connections.ts";
import { hashText } from "./decide.ts";
import type {
  AgentSnapshot,
  BinaryLookup,
  Clock,
  CommentsDoc,
  ConnectionsDeps,
  QueueItemInfo,
  ReviewComment,
  StoredState,
  WatcherPort,
  WithdrawResult,
} from "./types.ts";

const ROOT = "/repo";
const START = 1_000_000;

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

interface Timer {
  at: number;
  fn: () => void;
}

class FakeClock implements Clock {
  time = START;
  private sequence = 0;
  private readonly timers = new Map<number, Timer>();

  now(): number {
    return this.time;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.sequence;
    this.timers.set(id, { at: this.time + ms, fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  get timerCount(): number {
    return this.timers.size;
  }

  async advance(ms: number): Promise<void> {
    await flush();
    const target = this.time + ms;
    for (;;) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!due) break;
      const [id, timer] = due;
      this.time = timer.at;
      this.timers.delete(id);
      timer.fn();
      await flush();
    }
    this.time = target;
    await flush();
  }
}

interface AgentRecord {
  snapshot: AgentSnapshot;
  queue: QueueItemInfo[];
  sends: { text: string; messageId: string }[];
  /** Held items a later send released: delivered as they were. */
  released: string[];
  rows: { level: "info" | "error"; text: string }[];
  stateWrites: number;
  archivedWrites: number;
  failSends: number;
  stateAttempts: number;
  failStateAttempts: Set<number>;
  /** Background work items `ref.backgroundWork.list()` answers, as the port sees them. */
  backgroundWork: string[];
  reloads: number;
  reloadFailures: number;
}

class FakeAgents {
  readonly records = new Map<string, AgentRecord>();
  readonly operations: string[] = [];
  listCalls = 0;
  refreshCalls = 0;
  refreshGate: Promise<void> | null = null;
  onRefresh: ((id: string, call: number) => void) | null = null;
  afterRefresh: ((id: string, call: number) => void) | null = null;
  failList = 0;
  queueCalls = 0;
  /** Queue reads that throw, by call number. */
  readonly failQueueCalls = new Set<number>();
  listGate: Promise<void> | null = null;
  readonly withdrawFailures = new Set<string>();
  readonly withdrawAnswers = new Map<string, WithdrawResult>();

  add(id: string, options: { title?: string; cwd?: string; state?: StoredState; archived?: boolean } = {}): AgentRecord {
    const record: AgentRecord = {
      snapshot: {
        id,
        title: options.title ?? id,
        cwd: options.cwd === undefined ? "/work" : options.cwd,
        workspaceId: "workspace-1",
        status: "idle",
        archived: options.archived ?? false,
        state: options.state ?? null,
      },
      queue: [],
      sends: [],
      released: [],
      rows: [],
      stateWrites: 0,
      archivedWrites: 0,
      failSends: 0,
      stateAttempts: 0,
      failStateAttempts: new Set<number>(),
      backgroundWork: [],
      reloads: 0,
      reloadFailures: 0,
    };
    this.records.set(id, record);
    return record;
  }

  port(): ConnectionsDeps["agents"] {
    return {
      refresh: async (id) => {
        const record = this.records.get(id);
        if (!record) return null;
        this.refreshCalls += 1;
        this.onRefresh?.(id, this.refreshCalls);
        if (this.refreshGate) await this.refreshGate;
        const snapshot = cloneSnapshot(record.snapshot);
        this.afterRefresh?.(id, this.refreshCalls);
        return snapshot;
      },
      listAgents: async () => {
        this.listCalls += 1;
        if (this.failList > 0) {
          this.failList -= 1;
          throw new Error("list failed");
        }
        if (this.listGate) await this.listGate;
        return [...this.records.values()].filter((record) => !record.snapshot.archived).map((record) => cloneSnapshot(record.snapshot));
      },
      setState: async (id, state) => {
        const record = this.records.get(id)!;
        record.stateAttempts += 1;
        if (record.failStateAttempts.delete(record.stateAttempts)) throw new Error("state write failed");
        record.stateWrites += 1;
        if (record.snapshot.archived) record.archivedWrites += 1;
        record.snapshot.state = state ? cloneStored(state) : null;
        this.operations.push(`state:${id}:${state ? "set" : "clear"}`);
      },
      send: async (id, text, messageId) => {
        const record = this.records.get(id)!;
        this.operations.push(`send:${id}:${messageId}`);
        if (record.failSends > 0) {
          record.failSends -= 1;
          throw new Error("send failed");
        }
        record.sends.push({ text, messageId });
        // As measured on Paseo 0.21.5: a send releases a held queue, and the held items go first.
        for (const item of record.queue.filter((queued) => queued.held)) record.released.push(item.id);
        record.queue = record.queue.filter((queued) => !queued.held);
        if (!record.queue.some((item) => item.id === messageId)) record.queue.push({ id: messageId, state: "queued" });
      },
      queueList: async (id) => {
        this.queueCalls += 1;
        if (this.failQueueCalls.delete(this.queueCalls)) throw new Error("queue read failed");
        return [...(this.records.get(id)?.queue ?? [])];
      },
      withdraw: async (id, messageId): Promise<WithdrawResult> => {
        this.operations.push(`withdraw:${id}:${messageId}`);
        if (this.withdrawFailures.has(messageId)) {
          this.withdrawFailures.delete(messageId);
          throw new Error("withdraw crashed");
        }
        const answer = this.withdrawAnswers.get(messageId);
        if (answer) return answer;
        const record = this.records.get(id)!;
        const index = record.queue.findIndex((item) => item.id === messageId);
        if (index < 0) return { withdrawn: false, reason: "not_found" };
        record.queue.splice(index, 1);
        return { withdrawn: true };
      },
      appendRow: async (id, level, text) => {
        const record = this.records.get(id)!;
        if (record.snapshot.archived) record.archivedWrites += 1;
        record.rows.push({ level, text });
      },
      reloadIfIdle: async (id) => {
        const record = this.records.get(id);
        if (!record) return false;
        this.operations.push(`reloadIfIdle:${id}`);
        if (record.reloadFailures > 0) {
          record.reloadFailures -= 1;
          throw new Error("reload failed");
        }
        if (record.snapshot.status !== "idle") return false;
        if (record.backgroundWork.length > 0) return false;
        record.reloads += 1;
        this.operations.push(`reload:${id}`);
        return true;
      },
    };
  }

  dispatch(id: string): void {
    const record = this.records.get(id)!;
    record.queue = [];
  }

  /** The user stopped the agent's turn: Paseo holds what is queued. */
  hold(id: string): void {
    for (const item of this.records.get(id)!.queue) item.held = true;
  }
}

class FakeWatcher implements WatcherPort {
  status: WatcherPort["status"] = "online";
  lastError: string | null = null;
  stopped = false;
  failFetches = 0;
  fetchCalls = 0;
  readyFailures = 0;
  hangReady = false;
  fetchGate: Promise<void> | null = null;
  readonly root: string;
  /** Every generic request, in order. */
  readonly requests: { method: string; path: string; body?: unknown }[] = [];
  /** Test seam for answers other than GET /v1/comments. */
  onRequest: ((method: string, path: string, body?: unknown) => unknown) | null = null;
  private readonly docs: Map<string, CommentsDoc>;
  private readonly listeners = new Set<() => void>();

  constructor(root: string, docs: Map<string, CommentsDoc>) {
    this.root = root;
    this.docs = docs;
  }

  async ready(): Promise<void> {
    if (this.readyFailures > 0) {
      this.readyFailures -= 1;
      throw new Error("watcher ready failed");
    }
    if (this.hangReady) await new Promise<void>(() => undefined);
  }

  async request<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    this.requests.push({ method, path, body });
    if (this.onRequest) return this.onRequest(method, path, body) as T;
    if (method === "GET" && path.startsWith("/v1/comments")) return this.docs.get(this.root)! as T;
    throw new Error(`unexpected request ${method} ${path}`);
  }

  async fetchComments(): Promise<CommentsDoc> {
    this.fetchCalls += 1;
    if (this.fetchGate) await this.fetchGate;
    if (this.failFetches > 0) {
      this.failFetches -= 1;
      throw new Error("fetch failed");
    }
    return this.docs.get(this.root)!;
  }

  onState(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onStatus(_listener: (status: WatcherPort["status"]) => void): () => void {
    return () => undefined;
  }

  emit(): void {
    for (const listener of this.listeners) listener();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.status = "offline";
    this.listeners.clear();
  }
}

class Harness {
  readonly agents = new FakeAgents();
  readonly clock = new FakeClock();
  readonly docs = new Map<string, CommentsDoc>([[ROOT, { overall: "", comments: [] }]]);
  readonly watchers: FakeWatcher[] = [];
  readonly logs: string[] = [];
  binary: BinaryLookup = { ok: true, binary: { path: "/bin/review-relay", version: "v0.11.0" } };
  readyFailures = 0;
  fetchFailures = 0;
  hangReady = false;
  private messageSequence = 0;
  connections: Connections | null = null;

  constructor() {
    this.agents.add("a");
  }

  make(): Connections {
    const deps: ConnectionsDeps = {
      agents: this.agents.port(),
      startWatcher: (root) => {
        const watcher = new FakeWatcher(root, this.docs);
        watcher.readyFailures = this.readyFailures;
        watcher.failFetches = this.fetchFailures;
        watcher.hangReady = this.hangReady;
        this.readyFailures = 0;
        this.fetchFailures = 0;
        this.hangReady = false;
        this.watchers.push(watcher);
        return watcher;
      },
      findBinary: async () => this.binary,
      resolveRoot: async (cwd) => (cwd === "/other" ? "/other-repo" : ROOT),
      clock: this.clock,
      newId: () => `m${++this.messageSequence}`,
      log: (line) => this.logs.push(line),
    };
    this.connections = new Connections(deps);
    return this.connections;
  }

  setDoc(overall: string, comments: ReviewComment[]): void {
    this.docs.set(ROOT, { overall, comments });
  }

  emit(): void {
    this.watchers.at(-1)?.emit();
  }

  async settle(): Promise<void> {
    await flush();
  }
}

function cloneStored(state: StoredState): StoredState {
  return {
    ...state,
    notified: { ...state.notified },
    pending: state.pending ? { ...state.pending, keys: [...state.pending.keys] } : undefined,
  };
}

function cloneSnapshot(snapshot: AgentSnapshot): AgentSnapshot {
  return { ...snapshot, state: snapshot.state ? cloneStored(snapshot.state) : null };
}

function comment(id: string, options: Partial<ReviewComment> = {}): ReviewComment {
  return {
    id,
    path: "src/a.ts",
    line: 2,
    endLine: 2,
    body: `body ${id}`,
    author: "reviewer",
    source: "human",
    createdAt: new Date(0).toISOString(),
    ...options,
  };
}

function key(id: string, body = `body ${id}`): string {
  return `${id}:${hashText(body)}`;
}

function storedState(overrides: Partial<StoredState> = {}): StoredState {
  return {
    connected: true,
    root: ROOT,
    workspaceId: "workspace-1",
    connectedAt: START,
    notified: {},
    overallHash: hashText(""),
    ...overrides,
  };
}

async function connectedHarness(doc?: CommentsDoc): Promise<{ h: Harness; c: Connections }> {
  const h = new Harness();
  if (doc) h.docs.set(ROOT, doc);
  const c = h.make();
  assert.equal((await c.connect("a")).ok, true);
  return { h, c };
}

async function cleanup(h: Harness): Promise<void> {
  await h.connections?.stop();
}

test("merge sends first, carries old keys and overall, then withdraws", async (t) => {
  const { h, c } = await connectedHarness({ overall: "old overall", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  await h.clock.advance(1000);
  h.setDoc("old overall", [comment("c1"), comment("c2")]);
  h.emit();
  await h.settle();
  const record = h.agents.records.get("a")!;
  const state = record.snapshot.state!;
  assert.deepEqual(record.queue.map((item) => item.id), ["m2"]);
  assert.deepEqual(state.pending, {
    messageId: "m2",
    keys: [key("c2"), key("c1")],
    overall: true,
    sentAt: START + 1000,
  });
  assert.equal(state.notified[key("c1")], START);
  assert.equal(state.notified[key("c2")], START + 1000);
  assert.ok(h.agents.operations.indexOf("send:a:m2") < h.agents.operations.indexOf("withdraw:a:m1"));
  assert.match(record.sends.at(-1)!.text, /The overall comment changed/);
});

test("a held message is withdrawn before its replacement is sent, so it isn't delivered twice", async (t) => {
  const { h } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.hold("a");
  await h.clock.advance(1000);
  h.setDoc("", [comment("c1"), comment("c2")]);
  h.emit();
  await h.clock.advance(30_000);
  assert.deepEqual(record.released, []);
  assert.ok(h.agents.operations.indexOf("withdraw:a:m1") < h.agents.operations.indexOf("send:a:m2"));
  assert.equal(h.agents.operations.filter((op) => op === "withdraw:a:m1").length, 1);
  assert.deepEqual(record.queue.map((item) => item.id), ["m2"]);
  assert.deepEqual(record.snapshot.state!.pending!.keys, [key("c2"), key("c1")]);
  assert.equal(record.snapshot.state!.pending!.supersedes, undefined);
  assert.match(record.sends.at(-1)!.text, /body c1/);
  assert.match(record.sends.at(-1)!.text, /body c2/);
});

test("Submit delivers a held message once", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.hold("a");
  assert.equal((await c.status("a")).held, true);
  const result = await c.submit("a");
  assert.equal(result.ok, true);
  assert.deepEqual(record.released, []);
  assert.deepEqual(record.queue.map((item) => item.id), ["m2"]);
  assert.match(record.sends.at(-1)!.text, /body c1/);
  assert.equal((await c.status("a")).held, undefined);
});

test("nothing releases a held message on its own", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.hold("a");
  const operations = h.agents.operations.length;
  await h.clock.advance(15 * 60_000);
  assert.deepEqual(h.agents.operations.slice(operations).filter((op) => !op.startsWith("state:")), []);
  assert.deepEqual(record.queue.map((item) => ({ id: item.id, held: item.held })), [{ id: "m1", held: true }]);
  const status = await c.status("a");
  assert.equal(status.held, true);
});

test("a failed send after withdrawing a held message sends its threads again", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.hold("a");
  record.failSends = 2;
  h.setDoc("", [comment("c1"), comment("c2")]);
  assert.equal((await c.submit("a")).ok, false);
  assert.equal(record.queue.length, 0);
  assert.equal(record.snapshot.state!.pending, undefined);
  assert.equal(record.snapshot.state!.notified[key("c1")], undefined);
  assert.equal((await c.status("a")).failed, true);
  assert.equal((await c.submit("a")).ok, true);
  assert.deepEqual(record.queue.map((item) => item.id), ["m3"]);
  assert.match(record.sends.at(-1)!.text, /body c1/);
  assert.match(record.sends.at(-1)!.text, /body c2/);
});

test("a stop between withdrawing a held message and sending sends its threads again on restore", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.hold("a");
  record.failSends = 2;
  record.failStateAttempts.add(record.stateAttempts + 2); // the rollback write fails too
  h.setDoc("", [comment("c1"), comment("c2")]);
  assert.equal((await c.submit("a")).ok, false);
  assert.equal(record.snapshot.state!.pending!.supersedes, "m1");
  await c.stop();
  const restored = h.make();
  await restored.ensureRestored();
  await h.settle();
  await h.clock.advance(60_000);
  assert.match(record.sends.at(-1)!.text, /body c1/);
  assert.match(record.sends.at(-1)!.text, /body c2/);
  assert.deepEqual(record.released, []);
});

test("Submit with nothing waiting drops an out-of-date held message", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.hold("a");
  h.setDoc("", [comment("c1"), comment("r1", { parentId: "c1", source: "agent", author: "agent" })]);
  const result = await c.submit("a");
  assert.equal(result.ok, true);
  assert.equal(record.queue.length, 0);
  assert.deepEqual(record.released, []);
  assert.equal(record.snapshot.state!.pending, undefined);
  assert.equal((await c.status("a")).held, undefined);
  assert.equal(record.rows.at(-1)!.text, "Nothing waiting to send");
});

test("a state event with nothing waiting keeps a held message", async (t) => {
  const { h } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.hold("a");
  h.setDoc("", [comment("c1"), comment("r1", { parentId: "c1", source: "agent", author: "agent" })]);
  h.emit();
  await h.clock.advance(15 * 60_000);
  assert.deepEqual(record.queue.map((item) => item.id), ["m1"]);
  assert.equal(record.snapshot.state!.pending!.messageId, "m1");
});

test("a failed withdrawal of a held message is retried, and its threads go once", async (t) => {
  const { h } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.hold("a");
  h.agents.withdrawFailures.add("m1");
  await h.clock.advance(1000);
  h.setDoc("", [comment("c1"), comment("c2")]);
  h.emit();
  await h.settle();
  assert.deepEqual(record.queue.map((item) => item.id), ["m1"]);
  assert.equal(record.sends.length, 1);
  h.emit(); // the next event retries
  await h.settle();
  assert.deepEqual(record.released, []);
  const later = record.sends.slice(1);
  assert.equal(later.length, 1);
  assert.match(later[0]!.text, /body c1/);
  assert.match(later[0]!.text, /body c2/);
  assert.deepEqual(record.queue.map((item) => item.id), [later[0]!.messageId]);
});

test("not_found ends a superseded withdrawal", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  assert.deepEqual(record.queue.map((item) => item.id), ["m1"]);
  h.agents.withdrawAnswers.set("m1", { withdrawn: false, reason: "not_found" });
  h.setDoc("", [comment("c1"), comment("c2")]);
  assert.equal((await c.submit("a")).ok, true);
  assert.equal(record.snapshot.state!.pending!.supersedes, undefined);
  assert.ok(h.agents.operations.includes("withdraw:a:m1"));
  assert.deepEqual(record.queue.map((item) => item.id), ["m1", "m2"]);
});

test("already_dispatching ends a superseded withdrawal", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  h.agents.records.get("a")!.queue[0]!.state = "dispatching";
  h.agents.withdrawAnswers.set("m1", { withdrawn: false, reason: "already_dispatching" });
  h.setDoc("", [comment("c1"), comment("c2")]);
  assert.equal((await c.submit("a")).ok, true);
  assert.equal(h.agents.records.get("a")!.snapshot.state!.pending!.supersedes, undefined);
});

test("two failed sends roll back state and a retry replaces the old message", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  const before = cloneStored(record.snapshot.state!);
  record.failSends = 2;
  h.setDoc("", [comment("c1"), comment("c2")]);
  const failed = await c.submit("a");
  assert.equal(failed.ok, false);
  assert.deepEqual(record.snapshot.state, before);
  assert.deepEqual(record.queue.map((item) => item.id), ["m1"]);
  assert.equal(record.rows.filter((row) => row.level === "error").length, 1);
  await h.clock.advance(60_000);
  assert.equal((await c.submit("a")).ok, true);
  assert.equal(record.snapshot.state!.pending!.messageId, "m3");
  assert.deepEqual(record.queue.map((item) => item.id), ["m3"]);
  assert.equal(record.snapshot.state!.notified[key("c2")], START + 60_000);
  assert.equal(record.rows.filter((row) => row.level === "error").length, 1);
});

test("restore finishes a withdrawal interrupted after send", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  h.agents.withdrawFailures.add("m1");
  h.setDoc("", [comment("c1"), comment("c2")]);
  assert.equal((await c.submit("a")).ok, true);
  assert.equal(h.agents.records.get("a")!.snapshot.state!.pending!.supersedes, "m1");
  await c.stop();
  const restored = h.make();
  await restored.ensureRestored();
  await h.settle();
  assert.deepEqual(h.agents.records.get("a")!.queue.map((item) => item.id), ["m2"]);
  assert.equal(h.agents.records.get("a")!.snapshot.state!.pending!.supersedes, undefined);
});

test("an archived agent is forgotten without sends or archived writes", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  record.snapshot.archived = true;
  record.failSends = 0;
  h.setDoc("", [comment("c1"), comment("c2")]);
  const result = await c.submit("a");
  assert.equal(result.ok, false);
  assert.equal(record.sends.length, 1);
  assert.equal(record.archivedWrites, 0);
  assert.equal(record.queue.length, 0);
  assert.equal((await c.status("a")).connected, false);
});

test("a failed start for a new agent restores absence of state", async (t) => {
  const h = new Harness();
  const c = h.make();
  t.after(() => cleanup(h));
  h.agents.records.get("a")!.failSends = 2;
  h.setDoc("", [comment("c1")]);
  const result = await c.connect("a");
  assert.equal(result.ok, false);
  assert.equal(h.agents.records.get("a")!.snapshot.state, null);
  assert.equal(h.watchers[0].stopped, true);
  assert.equal(h.agents.records.get("a")!.rows.filter((row) => row.level === "error").length, 1);
});

test("a failed start on takeover leaves the root's other agent untouched", async (t) => {
  const h = new Harness();
  h.agents.add("b", { title: "Other" });
  const c = h.make();
  t.after(() => cleanup(h));
  h.setDoc("", [comment("c1")]);
  assert.equal((await c.connect("a")).ok, true);
  const a = h.agents.records.get("a")!;
  const before = cloneStored(a.snapshot.state!);
  const queueBefore = [...a.queue];
  h.agents.records.get("b")!.failSends = 2;
  assert.equal((await c.connect("b")).ok, false);
  assert.deepEqual(a.snapshot.state, before);
  assert.deepEqual(a.queue, queueBefore);
  assert.equal(h.agents.records.get("b")!.snapshot.state, null);
  assert.equal(h.watchers[0].stopped, false);
});

test("connecting the same agent twice replaces its earlier queued start", async (t) => {
  const h = new Harness();
  const c = h.make();
  t.after(() => cleanup(h));
  h.setDoc("", [comment("c1")]);
  assert.equal((await c.connect("a")).ok, true);
  await h.clock.advance(1000);
  assert.equal((await c.connect("a")).ok, true);
  const record = h.agents.records.get("a")!;
  assert.deepEqual(record.queue.map((item) => item.id), ["m2"]);
  assert.equal(record.snapshot.state!.pending!.messageId, "m2");
  assert.equal(record.snapshot.state!.pending!.supersedes, undefined);
});

test("a failed reconnect restores the previous state, then sends the new thread merged with the queued message", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  record.failSends = 2;
  h.setDoc("", [comment("c1"), comment("c2")]);
  assert.equal((await c.connect("a")).ok, false);
  const state = record.snapshot.state!;
  assert.equal(state.connectedAt, START);
  assert.deepEqual(record.queue.map((item) => item.id), ["m3"]);
  assert.deepEqual(state.pending!.keys, [key("c2"), key("c1")]);
});

test("simultaneous reconnects of one agent still leave only its newest message queued", async (t) => {
  const h = new Harness();
  t.after(() => cleanup(h));
  const c = h.make();
  const results = await Promise.all([c.connect("a"), c.connect("a")]);
  assert.deepEqual(results.map((result) => result.ok), [true, true]);
  const record = h.agents.records.get("a")!;
  assert.deepEqual(record.queue.map((item) => item.id), ["m2"]);
  assert.equal(record.snapshot.state!.pending!.messageId, "m2");
});

test("a decision queued behind a disconnect cannot send", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  let release!: () => void;
  h.agents.refreshGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const disconnecting = c.disconnect("a");
  await h.settle();
  h.setDoc("", [comment("c1")]);
  h.emit(); // Its decision queues behind the blocked disconnect.
  release();
  h.agents.refreshGate = null;
  assert.deepEqual(await disconnecting, { ok: true });
  await h.settle();
  assert.equal(record.sends.length, 1);
  assert.equal(record.snapshot.state, null);
});

test("two concurrent connects on one root leave exactly one connected", async (t) => {
  const h = new Harness();
  h.agents.add("b", { title: "Bee" });
  const c = h.make();
  t.after(() => cleanup(h));
  h.setDoc("", [comment("c1")]);
  const results = await Promise.all([c.connect("a"), c.connect("b")]);
  assert.equal(results.every((result) => result.ok), true);
  const a = h.agents.records.get("a")!;
  const b = h.agents.records.get("b")!;
  assert.equal(Number(Boolean(a.snapshot.state)) + Number(Boolean(b.snapshot.state)), 1);
  assert.equal(b.snapshot.state?.root, ROOT);
  assert.equal(a.snapshot.state, null);
  assert.equal(results[1].movedFrom, "a");
  assert.deepEqual(b.queue.map((item) => item.id), ["m2"]);
  assert.deepEqual(a.queue, []);
});

test("a connect initiated before the scan finishes still serializes after restore", async (t) => {
  const h = new Harness();
  h.agents.records.get("a")!.snapshot.state = storedState({ connectedAt: START + 2 });
  h.agents.add("b", { state: storedState({ connectedAt: START + 1 }) });
  let release!: () => void;
  h.agents.listGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const c = h.make();
  t.after(() => cleanup(h));
  const connecting = c.connect("b");
  let finished = false;
  void connecting.then(() => {
    finished = true;
  });
  await h.settle();
  assert.equal(finished, false);
  release();
  const result = await connecting;
  await h.settle();
  assert.equal(result.ok, true);
  assert.equal(result.movedFrom, "a");
  assert.equal(h.agents.records.get("a")!.snapshot.state, null);
  assert.equal(h.agents.records.get("b")!.snapshot.state!.root, ROOT);
});

test("a failed scan clears its shared promise and succeeds on the next call", async (t) => {
  const h = new Harness();
  h.agents.records.get("a")!.snapshot.state = storedState();
  h.agents.failList = 1;
  const c = h.make();
  t.after(() => cleanup(h));
  await assert.rejects(c.ensureRestored(), /list failed/);
  await c.ensureRestored();
  await h.settle();
  assert.equal(h.watchers.length, 1);
  assert.equal((await c.status("a")).connected, true);
});

test("restore keeps only the latest agent claiming a root", async (t) => {
  const h = new Harness();
  h.agents.records.get("a")!.snapshot.state = storedState({ connectedAt: START + 1 });
  h.agents.add("b", { title: "Newer", state: storedState({ connectedAt: START + 2 }) });
  const c = h.make();
  t.after(() => cleanup(h));
  await c.ensureRestored();
  await h.settle();
  assert.equal(h.agents.records.get("a")!.snapshot.state, null);
  assert.equal(h.agents.records.get("b")!.snapshot.state!.root, ROOT);
  assert.ok(h.agents.records.get("a")!.rows.some((row) => row.text === "Moved to another agent"));
  assert.equal(resultsCountConnected(h), 1);
});

function resultsCountConnected(h: Harness): number {
  return [...h.agents.records.values()].filter((record) => record.snapshot.state?.connected).length;
}

test("Immediate mode sends a new comment at once, with no timer", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.dispatch("a");
  await c.status("a");
  h.setDoc("", [comment("c1")]);
  h.emit();
  await h.settle();
  assert.equal(record.sends.length, 2);
  assert.match(record.sends[1].text, /body c1/);
  assert.equal(h.clock.timerCount, 0);
});

test("an overall change alone sends nothing; the next thread's message mentions it", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.dispatch("a");
  await c.status("a");
  h.setDoc("new overall", [comment("c1")]);
  h.emit();
  await h.settle();
  assert.equal(record.sends.length, 1);
  assert.equal(record.snapshot.state!.overallHash, hashText(""));
  assert.equal((await c.status("a")).overallUnsent, true);
  h.setDoc("new overall", [comment("c1"), comment("c2")]);
  h.emit();
  await h.settle();
  assert.equal(record.sends.length, 2);
  assert.match(record.sends[1].text, /The overall comment changed/);
  assert.doesNotMatch(record.sends[1].text, /body c1/);
  assert.equal((await c.status("a")).overallUnsent, false);
});

test("Review mode holds comments; submit sends the unsent ones and returns to Immediate", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.dispatch("a");
  await c.status("a");
  assert.deepEqual(await c.startReview("a"), { ok: true });
  assert.equal(record.rows.at(-1)!.text, "Review started: comments are held until you submit.");
  assert.equal(record.snapshot.state!.mode, "review");
  const operations = h.agents.operations.length;
  h.setDoc("", [comment("c1"), comment("c2"), comment("c3")]);
  h.emit();
  await h.settle();
  assert.equal(record.sends.length, 1);
  assert.deepEqual(h.agents.operations.slice(operations), []); // no agent read per event
  const status = await c.status("a");
  assert.deepEqual([status.mode, status.waiting, status.unsent], ["review", 3, 2]);
  assert.deepEqual(await c.submit("a"), { ok: true, sent: 2 });
  assert.equal(record.sends.length, 2);
  assert.match(record.sends[1].text, /body c2[\s\S]*body c3/);
  assert.doesNotMatch(record.sends[1].text, /body c1/); // already sent with the start message
  assert.equal(record.snapshot.state!.mode, undefined);
  assert.equal(record.rows.at(-1)!.text, "Review submitted. New comments are sent at once again.");
  assert.equal((await c.status("a")).mode, "immediate");
  h.setDoc("", [comment("c1"), comment("c2"), comment("c3"), comment("c4")]);
  h.emit();
  await h.settle();
  assert.equal(record.sends.length, 3);
});

test("start review twice says so; on an unconnected agent it says not connected", async (t) => {
  const { h, c } = await connectedHarness();
  t.after(() => cleanup(h));
  h.agents.add("b");
  await c.startReview("a");
  assert.deepEqual(await c.startReview("a"), { ok: true });
  assert.equal(h.agents.records.get("a")!.rows.at(-1)!.text, "Already reviewing. Submit to send the comments.");
  assert.equal((await c.startReview("b")).ok, false);
  assert.match(h.agents.records.get("b")!.rows.at(-1)!.text, /Not connected/);
});

test("a failed submit keeps Review mode", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.dispatch("a");
  await c.status("a");
  await c.startReview("a");
  h.setDoc("", [comment("c1")]);
  record.failSends = 2;
  assert.equal((await c.submit("a")).ok, false);
  assert.equal(record.snapshot.state!.mode, "review");
  const status = await c.status("a");
  assert.deepEqual([status.mode, status.failed, status.unsent], ["review", true, 1]);
  assert.equal((await c.submit("a")).ok, true);
  assert.equal(record.snapshot.state!.mode, undefined);
  assert.equal((await c.status("a")).failed, undefined);
});

test("submit with nothing waiting in Review mode returns to Immediate and says so", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  await c.startReview("a");
  assert.deepEqual(await c.submit("a"), { ok: true, sent: 0 });
  assert.equal(record.snapshot.state!.mode, undefined);
  assert.equal(record.rows.at(-1)!.text, "Nothing waiting to send. New comments are sent at once again.");
});

test("starting a review withdraws a held message; its threads go with the submit", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.hold("a");
  await c.startReview("a");
  assert.equal(record.queue.length, 0);
  assert.equal(record.snapshot.state!.pending, undefined);
  assert.equal((await c.status("a")).unsent, 1);
  assert.deepEqual(await c.submit("a"), { ok: true, sent: 1 });
  assert.match(record.sends.at(-1)!.text, /body c1/);
  assert.deepEqual(record.released, []);
});

test("a held message that mentioned the overall comment hands it to the submit", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.dispatch("a");
  await c.status("a");
  h.setDoc("new overall", [comment("c1")]);
  h.emit();
  await h.settle();
  assert.match(record.sends.at(-1)!.text, /The overall comment changed/);
  h.agents.hold("a");
  await c.startReview("a");
  assert.equal(record.queue.length, 0);
  assert.equal((await c.status("a")).overallUnsent, true);
  await c.submit("a");
  assert.match(record.sends.at(-1)!.text, /body c1[\s\S]*The overall comment changed/);
});

test("a failed withdrawal when starting a review keeps the held message tracked", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.hold("a");
  h.agents.withdrawAnswers.set("m1", { withdrawn: false, reason: "already_dispatching" });
  await c.startReview("a");
  const state = record.snapshot.state!;
  assert.equal(state.mode, "review");
  assert.equal(state.pending!.messageId, "m1");
  assert.equal(typeof state.notified[key("c1")], "number");
});

test("a failed state write when starting a review withdraws nothing", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.hold("a");
  record.failStateAttempts.add(record.stateAttempts + 1);
  assert.equal((await c.startReview("a")).ok, false);
  assert.deepEqual(record.queue.map((item) => item.id), ["m1"]);
  assert.equal(record.snapshot.state!.mode, undefined);
  assert.equal((await c.status("a")).mode, "immediate");
});

test("the cached mode follows the stored one", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.dispatch("a");
  await c.startReview("a");
  record.snapshot.state = { ...record.snapshot.state!, mode: undefined };
  await c.status("a");
  h.setDoc("", [comment("c1")]);
  h.emit();
  await h.settle();
  assert.match(record.sends.at(-1)!.text, /body c1/);
});

test("the mode survives a restore and a connect resets it", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.dispatch("a");
  await c.startReview("a");
  await c.stop();
  h.setDoc("", [comment("c1")]);
  const restored = h.make();
  await restored.ensureRestored();
  await h.settle();
  assert.equal((await restored.status("a")).mode, "review");
  h.setDoc("", [comment("c1"), comment("c2")]);
  h.emit();
  await h.settle();
  assert.equal(record.sends.length, 1);
  assert.equal((await restored.connect("a")).ok, true);
  assert.equal(record.snapshot.state!.mode, undefined);
  assert.equal((await restored.status("a")).mode, "immediate");
});

test("a failed restore reports failed; submit starts the watcher and sends", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.dispatch("a");
  await c.stop();
  h.binary = { ok: false, error: "no review-relay binary" };
  const restored = h.make();
  await restored.ensureRestored();
  await h.settle();
  const status = await restored.status("a");
  assert.deepEqual([status.connected, status.online, status.failed, status.error], [true, false, true, "no review-relay binary"]);
  h.binary = { ok: true, binary: { path: "/bin/review-relay", version: "v0.11.0" } };
  h.setDoc("", [comment("c1")]);
  assert.deepEqual(await restored.submit("a"), { ok: true, sent: 1 });
  assert.match(record.sends.at(-1)!.text, /body c1/);
  assert.equal((await restored.status("a")).failed, undefined);
});

test("submit replaces an offline watcher", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [] });
  t.after(() => cleanup(h));
  h.agents.dispatch("a");
  const first = h.watchers.at(-1)!;
  first.status = "offline";
  h.setDoc("", [comment("c1")]);
  assert.deepEqual(await c.submit("a"), { ok: true, sent: 1 });
  assert.equal(h.watchers.length, 2);
  assert.equal(first.stopped, true);
});

test("submit sends an overall-only change even when no thread waits", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.dispatch("a");
  await c.status("a");
  h.setDoc("new overall", [comment("c1"), comment("r1", { parentId: "c1", source: "agent" })]);
  assert.deepEqual(await c.submit("a"), { ok: true, sent: 0 });
  assert.equal(record.sends.length, 2);
  assert.match(record.sends[1].text, /The overall comment changed/);
  assert.deepEqual(record.snapshot.state!.pending!.keys, []);
  assert.equal(record.snapshot.state!.pending!.overall, true);
  assert.deepEqual(record.snapshot.state!.notified, {});
  assert.equal(record.snapshot.state!.overallHash, hashText("new overall"));
});

test("a status poll clears pending after its queued message has dispatched", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  h.agents.dispatch("a");
  const status = await c.status("a");
  assert.equal(status.connected, true);
  assert.equal(status.waiting, 1);
  assert.equal(status.online, true);
  assert.equal(status.binary, "/bin/review-relay");
  assert.equal(h.agents.records.get("a")!.snapshot.state!.pending, undefined);
});

test("forgetWorkspace refreshes in the chain and withdraws without archived writes", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  record.snapshot.archived = true;
  let changed = false;
  h.agents.afterRefresh = () => {
    if (changed) return;
    changed = true;
    record.snapshot.state = {
      ...record.snapshot.state!,
      pending: { messageId: "workspace-late", keys: [key("c1")], overall: false, sentAt: START },
    };
    record.queue.push({ id: "workspace-late", state: "queued" });
  };
  await c.forgetWorkspace("workspace-1");
  assert.equal(record.archivedWrites, 0);
  assert.deepEqual(record.queue.map((item) => item.id), ["m1"]); // workspace-late was withdrawn, not the stale M1.
  assert.equal((await c.status("a")).connected, false);
});

test("restore does not withdraw the old message when its replacement never queued", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.setDoc("", [comment("c1"), comment("c2")]);
  record.failSends = 2;
  record.failStateAttempts.add(record.stateAttempts + 2); // Store M2, then crash on its rollback.
  assert.equal((await c.submit("a")).ok, false);
  assert.equal(record.snapshot.state!.pending!.messageId, "m2");
  assert.equal(record.snapshot.state!.pending!.supersedes, "m1");
  assert.deepEqual(record.queue.map((item) => item.id), ["m1"]);
  await c.stop();
  const restored = h.make();
  await restored.ensureRestored();
  await h.settle();
  assert.equal(record.snapshot.state!.pending!.messageId, "m3");
  assert.deepEqual(record.snapshot.state!.pending!.keys.sort(), [key("c1"), key("c2")].sort());
  // M1 was not withdrawn while M2 was unconfirmed. It stayed tracked as pending, so the re-send
  // merged with it and then withdrew it: one message carries every thread.
  assert.equal(record.snapshot.state!.pending!.supersedes, undefined);
  assert.deepEqual(record.queue.map((item) => item.id), ["m3"]);
});

test("status caching does not consume a comments change before its state event", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.dispatch("a");
  await c.status("a");
  await h.clock.advance(5000);
  h.setDoc("", [comment("c1")]);
  await c.status("a");
  h.emit();
  await h.settle();
  assert.equal(record.sends.length, 2);
});

test("a failed send is retried by the next state event, even one without a change", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.dispatch("a");
  await c.status("a");
  record.failSends = 2;
  h.setDoc("", [comment("c1")]);
  h.emit();
  await h.settle();
  assert.equal((await c.status("a")).failed, true);
  h.emit();
  await h.settle();
  assert.equal(record.queue.at(-1)!.id, record.sends.at(-1)!.messageId);
  assert.match(record.sends.at(-1)!.text, /body c1/);
  assert.equal((await c.status("a")).failed, undefined);
});


test("a rejected ready stops and discards the watcher so connect creates another", async (t) => {
  const h = new Harness();
  h.agents.records.get("a")!.snapshot.state = storedState();
  h.readyFailures = 1;
  const c = h.make();
  t.after(() => cleanup(h));
  await c.ensureRestored();
  await h.settle();
  assert.equal(h.watchers.length, 1);
  assert.equal(h.watchers[0].stopped, true);
  assert.equal((await c.connect("a")).ok, true);
  assert.equal(h.watchers.length, 2);
  assert.equal(h.watchers[1].stopped, false);
});

test("a watcher whose ready hangs is stopped after thirty seconds", async (t) => {
  const h = new Harness();
  h.agents.records.get("a")!.snapshot.state = storedState();
  h.hangReady = true;
  const c = h.make();
  t.after(() => cleanup(h));
  await c.ensureRestored();
  await h.settle();
  assert.equal(h.watchers.length, 1);
  await h.clock.advance(30_000);
  assert.equal(h.watchers[0].stopped, true);
});

test("a failed takeover decides for the incumbent at once", async (t) => {
  const h = new Harness();
  h.agents.add("b");
  const c = h.make();
  t.after(() => cleanup(h));
  assert.equal((await c.connect("a")).ok, true);
  const incumbent = h.agents.records.get("a")!;
  h.agents.dispatch("a");
  await c.status("a");
  // The takeover reads this comment before its state event, which then finds no change.
  h.setDoc("", [comment("c1")]);
  h.agents.records.get("b")!.failSends = 2;
  assert.equal((await c.connect("b")).ok, false);
  assert.equal(incumbent.sends.length, 2);
  h.emit();
  await h.settle();
  assert.equal(incumbent.sends.length, 2);
});

test("a failed reconnect decides for the same agent at once", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.dispatch("a");
  await c.status("a");
  h.setDoc("", [comment("c1")]);
  record.failSends = 2;
  assert.equal((await c.connect("a")).ok, false);
  assert.match(record.sends.at(-1)!.text, /Review Relay: new comments[\s\S]*body c1/);
});

test("one loser's failed state write does not abort winner restoration", async (t) => {
  const h = new Harness();
  const loser = h.agents.records.get("a")!;
  loser.snapshot.state = storedState({ connectedAt: START + 1 });
  loser.failStateAttempts.add(1);
  h.agents.add("b", { state: storedState({ connectedAt: START + 2 }) });
  h.setDoc("", [comment("c1")]);
  const c = h.make();
  t.after(() => cleanup(h));
  await c.ensureRestored();
  await h.settle();
  assert.equal(h.watchers.length, 1);
  assert.equal(h.agents.records.get("b")!.sends.length, 1);
  assert.equal(h.agents.records.get("b")!.snapshot.state!.root, ROOT);
});

test("disconnect clears state before withdrawing so a failed write loses no message", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  record.failStateAttempts.add(record.stateAttempts + 1);
  assert.equal((await c.disconnect("a")).ok, false);
  assert.equal(record.snapshot.state!.root, ROOT);
  assert.deepEqual(record.queue.map((item) => item.id), ["m1"]);
  assert.equal(h.agents.operations.includes("withdraw:a:m1"), false);
});

test("takeover also clears the old state before withdrawing its message", async (t) => {
  const h = new Harness();
  h.agents.add("b");
  const c = h.make();
  t.after(() => cleanup(h));
  assert.equal((await c.connect("a")).ok, true);
  const incumbent = h.agents.records.get("a")!;
  incumbent.failStateAttempts.add(incumbent.stateAttempts + 1);
  assert.equal((await c.connect("b")).ok, false);
  assert.deepEqual(incumbent.queue.map((item) => item.id), ["m1"]);
});

test("a successful no-op decision clears the agent's previous error", async (t) => {
  const h = new Harness();
  h.agents.records.get("a")!.snapshot.state = storedState({ notified: { [key("c1")]: START } });
  h.setDoc("", [comment("c1")]);
  h.fetchFailures = 1;
  const c = h.make();
  t.after(() => cleanup(h));
  await c.ensureRestored();
  await h.settle();
  assert.equal((await c.status("a")).error, "fetch failed");
  h.emit();
  await h.settle();
  assert.equal((await c.status("a")).error, undefined);
});


test("stop during a watcher event fetch leaves no timers behind", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [] });
  t.after(() => cleanup(h));
  let release!: () => void;
  h.watchers[0].fetchGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  h.setDoc("", [comment("c1")]);
  h.emit();
  await h.settle();
  await c.stop();
  release();
  await h.settle();
  assert.equal(h.clock.timerCount, 0);
});

test("forgetAgent refreshes inside the chain and withdraws the latest pending state", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  record.snapshot.archived = true;
  let changed = false;
  h.agents.afterRefresh = () => {
    if (changed) return;
    changed = true;
    record.snapshot.state = {
      ...record.snapshot.state!,
      pending: { messageId: "late", keys: [key("c1")], overall: false, sentAt: START },
    };
    record.queue.push({ id: "late", state: "queued" });
  };
  await c.forgetAgent("a");
  assert.equal(changed, true);
  assert.deepEqual(record.queue.map((item) => item.id), ["m1"]); // The fresh "late" message is gone.
  assert.equal(record.archivedWrites, 0);
});

test("reconnecting to a different root fully disconnects the old root", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.docs.set("/other-repo", { overall: "", comments: [comment("other", { path: "src/b.ts" })] });
  record.snapshot.cwd = "/other";
  assert.equal((await c.connect("a")).ok, true);
  assert.equal(h.watchers[0].stopped, true);
  assert.equal(record.snapshot.state!.root, "/other-repo");
  assert.equal(h.watchers.length, 2);
});

test("deliver's own archivedAt check sends nothing and never writes the archived agent", async (t) => {
  const h = new Harness();
  const c = h.make();
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.onRefresh = (_id, call) => {
    if (call === 3) record.snapshot.archived = true;
  };
  h.setDoc("", [comment("c1")]);
  assert.equal((await c.connect("a")).ok, false);
  assert.equal(record.sends.length, 0);
  assert.equal(record.archivedWrites, 0);
});

test("status of an unconnected agent performs no further agent or watcher I/O", async (t) => {
  const h = new Harness();
  const c = h.make();
  t.after(() => cleanup(h));
  await c.ensureRestored();
  h.agents.listCalls = 0;
  h.agents.refreshCalls = 0;
  const status = await c.status("unknown");
  assert.equal(status.connected, false);
  assert.equal(h.agents.listCalls, 0);
  assert.equal(h.agents.refreshCalls, 0);
  assert.equal(h.watchers.reduce((count, watcher) => count + watcher.fetchCalls, 0), 0);
});

test("send and off on an agent that isn't connected say so in the chat", async (t) => {
  const h = new Harness();
  const c = h.make();
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  assert.equal((await c.submit("a")).ok, false);
  assert.equal((await c.disconnectCommand("a")).ok, true);
  assert.deepEqual(record.rows.map((row) => row.level), ["error", "info"]);
  assert.match(record.rows[0].text, /Run \/review-relay/);
  assert.equal(record.stateWrites, 0);
});

test("the chat feedback never writes to an archived agent", async (t) => {
  const h = new Harness();
  h.agents.add("z", { archived: true });
  const c = h.make();
  t.after(() => cleanup(h));
  await c.submit("z");
  await c.disconnectCommand("z");
  await c.usage("z", "bogus");
  assert.equal(h.agents.records.get("z")!.archivedWrites, 0);
});

test("send with nothing waiting says so; a failed decision says why", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.setDoc("", [comment("c1"), comment("r1", { parentId: "c1", source: "agent" })]);
  const before = record.rows.length;
  assert.deepEqual(await c.submit("a"), { ok: true, sent: 0 });
  assert.deepEqual(record.rows.slice(before), [{ level: "info", text: "Nothing waiting to send" }]);
  h.watchers[0].failFetches = 10;
  h.setDoc("", [comment("c1"), comment("r1", { parentId: "c1", source: "agent" }), comment("c2")]);
  assert.equal((await c.submit("a")).ok, false);
  const last = record.rows.at(-1)!;
  assert.equal(last.level, "error");
  assert.match(last.text, /^Send failed: /);
});

test("off on a connected agent disconnects it as before", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [] });
  t.after(() => cleanup(h));
  assert.deepEqual(await c.disconnectCommand("a"), { ok: true });
  assert.equal(h.agents.records.get("a")!.snapshot.state, null);
  assert.equal(h.agents.records.get("a")!.rows.at(-1)!.text, "Disconnected from Review Relay");
});

test("an unknown argument gets the usage line", async (t) => {
  const h = new Harness();
  const c = h.make();
  t.after(() => cleanup(h));
  await c.usage("a", "sned");
  const rows = h.agents.records.get("a")!.rows;
  assert.equal(rows.length, 1);
  assert.match(rows[0].text, /^Unknown argument "sned"\. Use \/review-relay/);
});

test("a second send during a run of failures still answers", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  record.failSends = 4;
  h.setDoc("", [comment("c1"), comment("c2")]);
  assert.equal((await c.submit("a")).ok, false);
  assert.equal((await c.submit("a")).ok, false);
  const errors = record.rows.filter((row) => row.level === "error");
  assert.equal(errors.length, 2);
  assert.match(errors[1].text, /^Send failed: /);
});

test("a failed disconnect says so", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  record.failStateAttempts.add(record.stateAttempts + 1);
  assert.equal((await c.disconnectCommand("a")).ok, false);
  assert.match(record.rows.at(-1)!.text, /^Disconnect failed: /);
});

// ---------------------------------------------------------------------------------------------
// reviewFor (the agent tools' way to the review)

async function requestFor<T = unknown>(c: Connections, agentId: string, method: string, path: string, body?: unknown): Promise<T> {
  return (await c.reviewFor(agentId))<T>(method, path, body);
}

test("reviewFor sends the request over the watcher of the agent's root and returns its body", async (t) => {
  const { h, c } = await connectedHarness({ overall: "overall", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const doc = await requestFor<CommentsDoc>(c, "a", "GET", "/v1/comments");
  assert.deepEqual(doc, { overall: "overall", comments: [comment("c1")] });
  h.watchers[0]!.onRequest = () => ({ comment: comment("r1", { parentId: "c1", source: "agent" }) });
  const written = await requestFor(c, "a", "POST", "/v1/comments/c1/replies", { body: "done" });
  assert.deepEqual(written, { comment: comment("r1", { parentId: "c1", source: "agent" }) });
  assert.deepEqual(h.watchers[0]!.requests, [
    { method: "GET", path: "/v1/comments", body: undefined },
    { method: "POST", path: "/v1/comments/c1/replies", body: { body: "done" } },
  ]);
});

test("reviewFor refuses an agent that is not connected", async (t) => {
  const h = new Harness();
  const c = h.make();
  t.after(() => cleanup(h));
  await assert.rejects(requestFor(c, "a", "GET", "/v1/comments"), NotConnectedError);
  await assert.rejects(requestFor(c, "unknown", "GET", "/v1/comments"), NotConnectedError);
  assert.equal(h.watchers.length, 0);
});

test("reviewFor refuses after a disconnect and when the root's watcher is gone", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [] });
  assert.equal((await c.disconnect("a")).ok, true);
  await assert.rejects(requestFor(c, "a", "GET", "/v1/comments"), NotConnectedError);
  // A stopped plugin has no watcher, but the in-memory maps still name the agent.
  await c.stop();
  await assert.rejects(requestFor(c, "a", "GET", "/v1/comments"), NotConnectedError);
  t.after(() => cleanup(h));
});

test("a review opened before a reconnect to another root refuses its later requests", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const request = await c.reviewFor("a");
  await request("GET", "/v1/comments");
  h.docs.set("/other-repo", { overall: "", comments: [] });
  h.agents.records.get("a")!.snapshot.cwd = "/other";
  assert.equal((await c.connect("a")).ok, true);
  await assert.rejects(request("PATCH", "/v1/comments/c1", { body: "x" }), NotConnectedError);
  assert.equal(h.watchers.some((w) => w.requests.some((r) => r.method === "PATCH")), false);
});

test("reviewFor waits for a restore that is still running", async (t) => {
  const h = new Harness();
  h.agents.records.get("a")!.snapshot.state = storedState();
  let release!: () => void;
  h.agents.listGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const c = h.make();
  t.after(() => cleanup(h));
  let settled = false;
  const pending = requestFor<CommentsDoc>(c, "a", "GET", "/v1/comments").then((value) => {
    settled = true;
    return value;
  });
  await h.settle();
  assert.equal(settled, false, "the request ran before the scan finished");
  release();
  const doc = await pending;
  await h.settle();
  assert.deepEqual(doc, h.docs.get(ROOT));
  assert.deepEqual(h.watchers[0]!.requests.map((request) => [request.method, request.path]), [["GET", "/v1/comments"]]);
});

// ---------------------------------------------------------------------------------------------
// viewer connection events

test("the viewer agent lookup and changes follow connect and disconnect", async (t) => {
  const h = new Harness();
  const c = h.make();
  t.after(() => cleanup(h));
  const changed: string[] = [];
  const unsubscribe = c.onConnectionChange((root) => changed.push(root));
  t.after(unsubscribe);
  assert.equal(await c.connectedAgent(ROOT), null);

  assert.equal((await c.connect("a")).ok, true);
  assert.deepEqual(await c.connectedAgent(ROOT), { id: "a", title: "a" });
  assert.deepEqual(changed, [ROOT]);
  assert.equal((await c.disconnect("a")).ok, true);
  assert.equal(await c.connectedAgent(ROOT), null);
  assert.deepEqual(changed, [ROOT, ROOT]);
});

test("archiving the connected agent clears the viewer chip and emits its change", async (t) => {
  const h = new Harness();
  const c = h.make();
  t.after(() => cleanup(h));
  assert.equal((await c.connect("a")).ok, true);
  const changed: string[] = [];
  const unsubscribe = c.onConnectionChange((root) => changed.push(root));
  t.after(unsubscribe);
  h.agents.records.get("a")!.snapshot.archived = true;

  await c.forgetAgent("a");
  assert.deepEqual(changed, [ROOT]);
  assert.equal(await c.connectedAgent(ROOT), null);
});

test("a takeover updates the viewer chip and emits its change", async (t) => {
  const h = new Harness();
  const c = h.make();
  h.agents.add("b", { title: "Second reviewer" });
  t.after(() => cleanup(h));
  assert.equal((await c.connect("a")).ok, true);
  const changed: string[] = [];
  const unsubscribe = c.onConnectionChange((root) => changed.push(root));
  t.after(unsubscribe);

  assert.equal((await c.connect("b")).ok, true);
  assert.deepEqual(changed, [ROOT]);
  assert.deepEqual(await c.connectedAgent(ROOT), { id: "b", title: "Second reviewer" });
});

// ---------------------------------------------------------------------------------------------
// reload on connect

test("connect reloads an idle agent after storing the state and before the start message", async (t) => {
  const h = new Harness();
  const c = h.make();
  t.after(() => cleanup(h));
  assert.equal((await c.connect("a")).ok, true);
  const record = h.agents.records.get("a")!;
  assert.equal(record.reloads, 1);
  const operations = h.agents.operations;
  const stored = operations.indexOf("state:a:set");
  const reloaded = operations.indexOf("reload:a");
  const sent = operations.indexOf("send:a:m1");
  assert.ok(stored !== -1 && reloaded > stored && sent !== -1 && reloaded < sent, operations.join(","));
  assert.ok(h.logs.some((line) => line.includes("reloaded a so the review_relay_* tools attach")));
});

test("connect does not reload a busy agent", async (t) => {
  const h = new Harness();
  h.agents.records.get("a")!.snapshot.status = "running";
  const c = h.make();
  t.after(() => cleanup(h));
  assert.equal((await c.connect("a")).ok, true);
  const record = h.agents.records.get("a")!;
  assert.equal(record.reloads, 0);
  assert.ok(h.agents.operations.includes("reloadIfIdle:a"));
  assert.equal(h.agents.operations.includes("reload:a"), false);
});

test("connect does not reload an agent with background work", async (t) => {
  const h = new Harness();
  h.agents.records.get("a")!.backgroundWork = ["shell: sleep 600"];
  const c = h.make();
  t.after(() => cleanup(h));
  assert.equal((await c.connect("a")).ok, true);
  assert.equal(h.agents.records.get("a")!.reloads, 0);
});

test("a failed reload is logged and connect continues", async (t) => {
  const h = new Harness();
  h.agents.records.get("a")!.reloadFailures = 1;
  const c = h.make();
  t.after(() => cleanup(h));
  assert.equal((await c.connect("a")).ok, true);
  assert.equal(h.agents.records.get("a")!.sends.length, 1);
  assert.ok(h.logs.some((line) => line.includes("reloading a after connect failed: reload failed")));
});

test("restore and notifications never reload the agent", async (t) => {
  const h = new Harness();
  h.agents.records.get("a")!.snapshot.state = storedState();
  const c = h.make();
  t.after(() => cleanup(h));
  await c.ensureRestored();
  await h.settle();
  h.setDoc("", [comment("c1")]);
  h.emit();
  await h.clock.advance(30_000);
  assert.equal(h.agents.records.get("a")!.reloads, 0);
  assert.equal(h.agents.operations.some((operation) => operation.startsWith("reload")), false);
});

test("a submit whose sends and rollback all fail returns to Review on the next read", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.dispatch("a");
  await c.startReview("a");
  h.setDoc("", [comment("c1")]);
  record.failSends = 2;
  record.failStateAttempts.add(record.stateAttempts + 2); // the rollback write fails too
  assert.equal((await c.submit("a")).ok, false);
  assert.equal(record.snapshot.state!.mode, undefined); // the write the rollback could not undo
  const status = await c.status("a");
  assert.deepEqual([status.mode, status.unsent], ["review", 1]);
  assert.equal(record.snapshot.state!.mode, "review");
  assert.equal(record.snapshot.state!.pending, undefined);
  assert.deepEqual(await c.submit("a"), { ok: true, sent: 1 });
  assert.match(record.sends.at(-1)!.text, /body c1/);
});

test("a takeover that fails withdraws the new agent's start message", async (t) => {
  const h = new Harness();
  h.agents.add("b");
  const c = h.make();
  t.after(() => cleanup(h));
  assert.equal((await c.connect("a")).ok, true);
  const incumbent = h.agents.records.get("a")!;
  incumbent.failStateAttempts.add(incumbent.stateAttempts + 1);
  assert.equal((await c.connect("b")).ok, false);
  const newcomer = h.agents.records.get("b")!;
  assert.equal(newcomer.sends.length, 1);
  assert.deepEqual(newcomer.queue, []);
  assert.equal(newcomer.snapshot.state, null);
});

test("disconnect says so when the plugin's message could not be withdrawn", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.withdrawFailures.add("m1");
  assert.deepEqual(await c.disconnect("a"), { ok: true });
  assert.equal(record.snapshot.state, null);
  assert.equal(record.rows.at(-1)!.level, "error");
  assert.match(record.rows.at(-1)!.text, /could not be taken back/);
});

test("a withdrawal that throws when starting a review stays in Immediate mode", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.hold("a");
  h.agents.withdrawFailures.add("m1");
  assert.equal((await c.startReview("a")).ok, false);
  assert.match(record.rows.at(-1)!.text, /^Could not start the review: /);
  assert.equal(record.snapshot.state!.mode, undefined);
  assert.equal(record.snapshot.state!.pending!.messageId, "m1");
  assert.equal((await c.status("a")).mode, "immediate");
});

test("a queue that can't be read fails the start of a review", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.hold("a");
  const before = cloneStored(record.snapshot.state!);
  h.agents.failQueueCalls.add(h.agents.queueCalls + 2); // the first read is the state check's
  assert.equal((await c.startReview("a")).ok, false);
  assert.deepEqual(record.snapshot.state, before);
  assert.equal((await c.status("a")).mode, "immediate");
});

test("a comment change that can't be read offers Retry in Immediate mode", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.dispatch("a");
  await c.status("a");
  h.watchers[0].failFetches = 1;
  h.setDoc("", [comment("c1"), comment("c2")]);
  h.emit();
  await h.settle();
  const status = await c.status("a");
  assert.equal(status.failed, true);
  assert.equal(status.error, "fetch failed");
  assert.equal(record.sends.length, 1);
  assert.deepEqual(await c.submit("a"), { ok: true, sent: 1 });
  assert.match(record.sends.at(-1)!.text, /body c2/);
});

test("a message stored but never sent is undone by a restore, the mode included", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.dispatch("a");
  await c.startReview("a");
  h.setDoc("", [comment("c1")]);
  record.failSends = 2;
  record.failStateAttempts.add(record.stateAttempts + 2); // the rollback write fails too
  assert.equal((await c.submit("a")).ok, false);
  await c.stop(); // before any read could undo it
  const restored = h.make();
  await restored.ensureRestored();
  await h.settle();
  const status = await restored.status("a");
  assert.deepEqual([status.mode, status.unsent], ["review", 1]);
  assert.equal(record.snapshot.state!.pending, undefined);
  assert.deepEqual(await restored.submit("a"), { ok: true, sent: 1 });
  assert.match(record.sends.at(-1)!.text, /body c1/);
});

test("a crash between the state write and the send sends the threads on restore", async (t) => {
  const h = new Harness();
  const record = h.agents.records.get("a")!;
  record.snapshot.state = storedState({
    notified: { [key("c1")]: START },
    pending: { messageId: "m9", keys: [key("c1")], overall: false, sentAt: START, unconfirmed: {} },
  });
  h.setDoc("", [comment("c1")]);
  const c = h.make();
  t.after(() => cleanup(h));
  await c.ensureRestored();
  await h.settle();
  assert.equal(record.sends.length, 1);
  assert.match(record.sends[0]!.text, /body c1/);
  assert.equal(record.snapshot.state!.pending!.unconfirmed, undefined);
});

test("a failed repair write keeps the mark, and the next read repairs", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.dispatch("a");
  await c.startReview("a");
  h.setDoc("", [comment("c1")]);
  record.failSends = 2;
  record.failStateAttempts.add(record.stateAttempts + 2);
  assert.equal((await c.submit("a")).ok, false);
  record.failStateAttempts.add(record.stateAttempts + 1); // the repair write
  await assert.rejects(c.status("a"));
  assert.ok(record.snapshot.state!.pending!.unconfirmed);
  const status = await c.status("a");
  assert.deepEqual([status.mode, status.unsent], ["review", 1]);
});

test("a queued message whose confirming write failed is confirmed by the next read", async (t) => {
  const { h, c } = await connectedHarness({ overall: "", comments: [comment("c1")] });
  t.after(() => cleanup(h));
  const record = h.agents.records.get("a")!;
  h.agents.dispatch("a");
  await c.status("a"); // settles the delivered start message
  h.setDoc("", [comment("c1"), comment("c2")]);
  record.failStateAttempts.add(record.stateAttempts + 2); // the write after the send
  assert.deepEqual(await c.submit("a"), { ok: true, sent: 1 });
  assert.ok(record.snapshot.state!.pending!.unconfirmed);
  await c.status("a");
  assert.equal(record.snapshot.state!.pending!.unconfirmed, undefined);
  assert.equal(record.sends.length, 2);
});

test("a lost replacement that mentioned the overall comment leaves it unsent", async (t) => {
  // M1 carries c1 and is queued; M2 replaced it with an overall change, but was never sent. Meanwhile
  // the agent answered c1. The overall change must not be counted as sent.
  const h = new Harness();
  const record = h.agents.records.get("a")!;
  record.queue.push({ id: "m1", state: "queued" });
  record.snapshot.state = storedState({
    notified: { [key("c1")]: START },
    overallHash: hashText("new overall"),
    pending: { messageId: "m2", keys: [key("c1")], overall: true, sentAt: START, supersedes: "m1" },
  });
  h.setDoc("new overall", [comment("c1"), comment("r1", { parentId: "c1", source: "agent", author: "agent" })]);
  const c = h.make();
  t.after(() => cleanup(h));
  await c.ensureRestored();
  await h.settle();
  // An overall-only change waits for a submit in Immediate mode.
  assert.equal((await c.status("a")).overallUnsent, true);
  await c.submit("a");
  assert.match(record.sends.at(-1)!.text, /The overall comment changed/);
});
