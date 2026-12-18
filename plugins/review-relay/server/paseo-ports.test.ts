import assert from "node:assert/strict";
import test from "node:test";
import { parseStoredState, type PaseoApi, paseoAgentPort } from "./paseo-ports.ts";
import { METADATA_KEY, type StoredState } from "./types.ts";

import { TIMELINE_KIND, TIMELINE_VERSION } from "../shared/contracts.ts";

test("timeline kind passes the app's renderer-kind check", () => {
  // Paseo 0.21.5 client: addTimelineRenderer rejects kinds outside this pattern, which makes the
  // app refuse the whole client entry (no slash command, pill, or settings screen).
  assert.match(TIMELINE_KIND, /^[a-z][a-z0-9-]*$/);
});

const validState = {
  connected: true,
  root: "/repo",
  workspaceId: "ws-1",
  connectedAt: 1_700_000_000_000,
  notified: { "c1:abc123": 1_700_000_001_000 },
  overallHash: "deadbeefcafe",
  pending: { messageId: "m1", keys: ["c1:abc123"], overall: true, sentAt: 1_700_000_001_000, supersedes: "m0" },
} satisfies StoredState;

// ---------------------------------------------------------------------------------------------
// parseStoredState

test("parseStoredState accepts a full valid state", () => {
  assert.deepEqual(parseStoredState(validState), validState);
});

test("parseStoredState keeps the review mode and reads an unknown mode as Immediate", () => {
  assert.equal(parseStoredState({ ...validState, mode: "review" })?.mode, "review");
  const unknown = parseStoredState({ ...validState, mode: "later" });
  assert.notEqual(unknown, null);
  assert.equal(unknown?.mode, undefined);
});

test("parseStoredState keeps an unconfirmed mark and its mode", () => {
  for (const unconfirmed of [{}, { mode: "review" as const }]) {
    const state = { ...validState, pending: { ...validState.pending, unconfirmed } };
    assert.deepEqual(parseStoredState(state)?.pending?.unconfirmed, unconfirmed);
  }
  const unknown = parseStoredState({ ...validState, pending: { ...validState.pending, unconfirmed: { mode: "later" } } });
  assert.ok(unknown?.pending?.unconfirmed);
  assert.equal(unknown.pending.unconfirmed.mode, undefined);
});

test("parseStoredState accepts a minimal state without pending and with a null workspaceId", () => {
  const minimal = {
    connected: true,
    root: "/repo",
    workspaceId: null,
    connectedAt: 1,
    notified: {},
    overallHash: "",
  };
  assert.deepEqual(parseStoredState(minimal), minimal);
});

test("parseStoredState rejects malformed values", () => {
  assert.equal(parseStoredState(null), null);
  assert.equal(parseStoredState(undefined), null);
  assert.equal(parseStoredState("reviewRelay"), null);
  assert.equal(parseStoredState({ ...validState, connected: false }), null);
  assert.equal(parseStoredState({ ...validState, connected: "true" }), null);
  assert.equal(parseStoredState({ ...validState, root: 42 }), null);
  assert.equal(parseStoredState({ ...validState, workspaceId: undefined }), null);
  assert.equal(parseStoredState({ ...validState, connectedAt: "now" }), null);
  assert.equal(parseStoredState({ ...validState, notified: { key: "soon" } }), null);
  assert.equal(parseStoredState({ ...validState, overallHash: null }), null);
  assert.equal(parseStoredState({ ...validState, pending: { messageId: "m1" } }), null);
  assert.equal(parseStoredState({ ...validState, pending: { ...validState.pending, keys: "c1" } }), null);
});

// ---------------------------------------------------------------------------------------------
// a fake Paseo client with only the methods the port uses

interface FakePage {
  entries: { agent: Record<string, unknown> }[];
  pageInfo: { hasMore: boolean; nextCursor: string | null };
}

interface FakeOptions {
  pages: FakePage[];
  handles?: Record<string, Record<string, unknown>>;
  onList?: (options: unknown) => void;
}

function fakePaseo(options: FakeOptions): PaseoApi {
  let call = 0;
  return {
    agents: {
      list: async (opts: unknown) => {
        options.onList?.(opts);
        return options.pages[Math.min(call++, options.pages.length - 1)];
      },
      ref: (id: string) => {
        const handle = options.handles?.[id];
        if (!handle) throw new Error(`no fake handle for ${id}`);
        return handle;
      },
    },
  } as unknown as PaseoApi;
}

const agentEntry = (overrides: Record<string, unknown> = {}) => ({
  agent: { id: "a1", title: "Agent One", cwd: "/repo", workspaceId: "ws-1", status: "idle", ...overrides },
});

// ---------------------------------------------------------------------------------------------
// listAgents

test("listAgents pages through every page and skips archived entries", async () => {
  const seen: unknown[] = [];
  const paseo = fakePaseo({
    pages: [
      {
        entries: [agentEntry(), agentEntry({ id: "a2", archivedAt: "2026-01-01T00:00:00Z" })],
        pageInfo: { hasMore: true, nextCursor: "cursor-2" },
      },
      {
        entries: [agentEntry({ id: "a3", metadata: { [METADATA_KEY]: validState } })],
        pageInfo: { hasMore: false, nextCursor: null },
      },
    ],
    onList: (options) => seen.push(options),
  });
  const port = paseoAgentPort(() => paseo);
  const agents = await port.listAgents();
  assert.deepEqual(
    seen.map((options) => (options as { filter: unknown; page: unknown }).page),
    [{ limit: 200, cursor: undefined }, { limit: 200, cursor: "cursor-2" }],
  );
  assert.deepEqual(
    seen.map((options) => (options as { filter: unknown }).filter),
    [{ includeArchived: false }, { includeArchived: false }],
  );
  assert.deepEqual(
    agents.map((a) => a.id),
    ["a1", "a3"],
  );
  assert.equal(agents[1].state?.root, "/repo");
  assert.equal(agents[1].state?.pending?.messageId, "m1");
  assert.equal(agents[0].state, null);
  assert.equal(agents[0].title, "Agent One");
  assert.equal(agents[0].archived, false);
});

// ---------------------------------------------------------------------------------------------
// refresh

test("refresh maps the refreshed snapshot and parses its stored state", async () => {
  const paseo = fakePaseo({
    pages: [],
    handles: {
      a1: {
        refresh: async () => ({ agent: { id: "a1" }, project: null }),
        current: () => ({
          id: "a1",
          title: null,
          cwd: "/repo/sub",
          workspaceId: "ws-9",
          status: "running",
          archivedAt: "2026-02-02T00:00:00Z",
          metadata: { [METADATA_KEY]: validState },
        }),
      },
    },
  });
  const port = paseoAgentPort(() => paseo);
  const snapshot = await port.refresh("a1");
  assert.ok(snapshot);
  assert.deepEqual(snapshot, {
    id: "a1",
    title: null,
    cwd: "/repo/sub",
    workspaceId: "ws-9",
    status: "running",
    archived: true,
    state: validState,
  });
});

test("refresh returns null when the agent does not exist", async () => {
  const gone = fakePaseo({ pages: [], handles: { a1: { refresh: async () => null, current: () => null } } });
  assert.equal(await paseoAgentPort(() => gone).refresh("a1"), null);

  const thrown = fakePaseo({
    pages: [],
    handles: {
      a1: {
        refresh: async () => {
          throw new Error("agent not found");
        },
      },
    },
  });
  assert.equal(await paseoAgentPort(() => thrown).refresh("a1"), null);

  const broken = fakePaseo({
    pages: [],
    handles: {
      a1: {
        refresh: async () => {
          throw new Error("daemon busy");
        },
      },
    },
  });
  await assert.rejects(paseoAgentPort(() => broken).refresh("a1"), /daemon busy/);
});

// ---------------------------------------------------------------------------------------------
// setState, send, queueList, withdraw, appendRow

test("setState writes the state under the metadata key, and null removes it", async () => {
  const patches: Record<string, unknown>[] = [];
  const paseo = fakePaseo({
    pages: [],
    handles: { a1: { setMetadata: async (patch: Record<string, unknown>) => void patches.push(patch) } },
  });
  const port = paseoAgentPort(() => paseo);
  await port.setState("a1", validState);
  await port.setState("a1", null);
  assert.deepEqual(patches, [{ [METADATA_KEY]: validState }, { [METADATA_KEY]: null }]);
});

test("send queues with the given message id", async () => {
  const sent: { text: string; options: unknown }[] = [];
  const paseo = fakePaseo({
    pages: [],
    handles: { a1: { send: async (text: string, options: unknown) => void sent.push({ text, options }) } },
  });
  await paseoAgentPort(() => paseo).send("a1", "hello", "m1");
  assert.deepEqual(sent, [{ text: "hello", options: { activeTurnBehavior: "queue", messageId: "m1" } }]);
});

test("queueList maps the daemon's items", async () => {
  const paseo = fakePaseo({
    pages: [],
    handles: {
      a1: {
        queue: {
          list: async () => ({
            held: true,
            items: [
              { id: "m1", state: "queued", text: "one", held: true },
              { id: "m2", state: "dispatching", text: "two", held: false },
            ],
          }),
        },
      },
    },
  });
  assert.deepEqual(await paseoAgentPort(() => paseo).queueList("a1"), [
    { id: "m1", state: "queued", held: true },
    { id: "m2", state: "dispatching" },
  ]);
});

test("withdraw maps both daemon answers", async () => {
  const answers: unknown[] = [
    { withdrawn: true, item: { id: "m1" } },
    { withdrawn: false, reason: "not_found" },
    { withdrawn: false, reason: "already_dispatching" },
  ];
  let call = 0;
  const paseo = fakePaseo({
    pages: [],
    handles: { a1: { queue: { withdraw: async () => answers[call++] } } },
  });
  const port = paseoAgentPort(() => paseo);
  assert.deepEqual(await port.withdraw("a1", "m1"), { withdrawn: true });
  assert.deepEqual(await port.withdraw("a1", "m1"), { withdrawn: false, reason: "not_found" });
  assert.deepEqual(await port.withdraw("a1", "m1"), { withdrawn: false, reason: "already_dispatching" });
});

test("appendRow appends a plugin row of the plugin's kind", async () => {
  const appended: Record<string, unknown>[] = [];
  const paseo = fakePaseo({
    pages: [],
    handles: { a1: { timeline: { append: async (item: Record<string, unknown>) => void appended.push(item) } } },
  });
  await paseoAgentPort(() => paseo).appendRow("a1", "error", "watcher offline");
  assert.equal(appended.length, 1);
  const item = appended[0];
  assert.equal(item.type, "plugin");
  assert.equal(item.kind, TIMELINE_KIND);
  assert.equal(item.version, TIMELINE_VERSION);
  assert.deepEqual(item.data, { level: "error", text: "watcher offline" });
  assert.match(String(item.id), /^[0-9a-f-]{36}$/);
});

// ---------------------------------------------------------------------------------------------
// reloadIfIdle

interface FakeHandleOptions {
  current?: Record<string, unknown> | null;
  refreshResult?: unknown;
  work?: unknown[];
  reloadError?: Error;
}

function fakeHandle(options: FakeHandleOptions, counters: { reloads: number }) {
  return {
    refresh: async () => options.refreshResult ?? { agent: { id: "a1" } },
    current: () => options.current ?? null,
    backgroundWork: { list: async () => options.work ?? [] },
    reload: async () => {
      counters.reloads += 1;
      if (options.reloadError) throw options.reloadError;
      return { agent: { id: "a1" } };
    },
  };
}

function paseoWithHandle(handle: Record<string, unknown>): PaseoApi {
  return fakePaseo({ pages: [], handles: { a1: handle } });
}

test("reloadIfIdle reloads an idle agent with no background work", async () => {
  const counters = { reloads: 0 };
  const paseo = paseoWithHandle(fakeHandle({ current: { id: "a1", status: "idle", archivedAt: null } }, counters));
  assert.equal(await paseoAgentPort(() => paseo).reloadIfIdle("a1"), true);
  assert.equal(counters.reloads, 1);
});

test("reloadIfIdle reads the snapshot from refresh when current is empty", async () => {
  const counters = { reloads: 0 };
  const paseo = paseoWithHandle(
    fakeHandle({ current: null, refreshResult: { agent: { id: "a1", status: "idle", archivedAt: null } } }, counters),
  );
  assert.equal(await paseoAgentPort(() => paseo).reloadIfIdle("a1"), true);
  assert.equal(counters.reloads, 1);
});

test("reloadIfIdle skips a running agent", async () => {
  const counters = { reloads: 0 };
  const paseo = paseoWithHandle(fakeHandle({ current: { id: "a1", status: "running", archivedAt: null } }, counters));
  assert.equal(await paseoAgentPort(() => paseo).reloadIfIdle("a1"), false);
  assert.equal(counters.reloads, 0);
});

test("reloadIfIdle skips an agent with background work", async () => {
  const counters = { reloads: 0 };
  const work = [{ id: "w1", kind: "shell", description: null, command: "sleep 600", startedAt: "now", canStop: true }];
  const paseo = paseoWithHandle(fakeHandle({ current: { id: "a1", status: "idle", archivedAt: null }, work }, counters));
  assert.equal(await paseoAgentPort(() => paseo).reloadIfIdle("a1"), false);
  assert.equal(counters.reloads, 0);
});

test("reloadIfIdle skips a gone or archived agent", async () => {
  const counters = { reloads: 0 };
  assert.equal(
    await paseoAgentPort(() => paseoWithHandle(fakeHandle({ refreshResult: null, current: null }, counters))).reloadIfIdle("a1"),
    false,
  );
  assert.equal(
    await paseoAgentPort(
      () => paseoWithHandle(fakeHandle({ current: { id: "a1", status: "idle", archivedAt: "2026-01-01T00:00:00Z" } }, counters)),
    ).reloadIfIdle("a1"),
    false,
  );
  assert.equal(counters.reloads, 0);
});

test("a failed reload propagates so the caller can log it", async () => {
  const counters = { reloads: 0 };
  const paseo = paseoWithHandle(
    fakeHandle({ current: { id: "a1", status: "idle", archivedAt: null }, reloadError: new Error("reload refused") }, counters),
  );
  await assert.rejects(paseoAgentPort(() => paseo).reloadIfIdle("a1"), /reload refused/);
});
