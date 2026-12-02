import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentFacts } from "./decide.ts";
import { createWatcher, type WatcherDeps } from "./watcher.ts";

const MIN = 60_000;
const START = Date.parse("2026-01-01T12:00:00Z");
function setup(change: Partial<WatcherDeps> = {}, dryRun = false) {
  const state = { now: START, sent: [] as string[], log: [] as string[], agent: {
    id: "a", provider: "claude", status: "idle", model: "claude-opus-5-5", labels: {}, pendingPermissions: [],
    backgroundWork: { count: 0 }, lastUserMessageAt: new Date(START).toISOString(),
    lastUsage: { contextWindowUsedTokens: 200_000 }, runtimeInfo: { sessionId: "s" },
  } as AgentFacts };
  const watcher = createWatcher({
    readSettings: async () => ({ compactEnabled: true, dryRun, thresholdTokens: 150_000 }),
    listAgents: async () => [state.agent],
    refresh: async () => state.agent,
    send: async (_id, text) => void state.sent.push(text),
    readTranscript: async () => ({ ok: true, facts: {
      requestStartedAt: START, oneHourCache: true, model: "claude-opus-5-5", lastCompactionAt: null,
      compactedSinceResponse: false, unfinishedTasks: 0, scheduledWork: false } }),
    log: (line) => void state.log.push(line),
    now: () => state.now,
    ...change,
  });
  return { state, watcher, run: async (from: number, to: number) => {
    for (let m = from; m <= to; m++) { state.now = START + m * MIN; await watcher.tick(); }
  } };
}

test("compacts once in an idle spell", async () => {
  const { state, run } = setup();
  await run(0, 49);
  assert.deepEqual(state.sent, []);
  await run(50, 120);
  assert.deepEqual(state.sent, ["/compact"]);
});

test("does nothing when a suspend skipped the window", async () => {
  const { state, run } = setup();
  await run(0, 30);
  await run(57, 90);
  assert.deepEqual(state.sent, []);
});

test("dry run logs once and never sends", async () => {
  const { state, run } = setup({}, true);
  await run(0, 90);
  assert.deepEqual(state.sent, []);
  assert.equal(state.log.length, 1);
  assert.match(state.log[0]!, /would compact: 200000 tokens, last request 50 min ago/);
});

test("stops when the agent became busy or got a message before sending", async () => {
  for (const change of [{ status: "running" }, { pendingPermissions: [{}] }, { lastUserMessageAt: new Date(START + 50 * MIN).toISOString() }]) {
    const { state, run } = setup({ refresh: async () => ({ ...state.agent, ...change }) });
    await run(50, 50);
    assert.deepEqual(state.sent, []);
  }
});

test("rechecks the window after the refresh, and copes with a deleted agent", async () => {
  const slow = setup({ refresh: async () => { slow.state.now = START + 57 * MIN; return slow.state.agent; } });
  await slow.run(56, 56);
  const gone = setup({ refresh: async () => null });
  await gone.run(50, 56);
  assert.deepEqual([slow.state.sent, gone.state.sent], [[], []]);
});

test("a dry run refreshes, reports every idle spell, and does not block a real attempt", async () => {
  let dryRun = true, refreshed = 0;
  const { state, run } = setup({
    readSettings: async () => ({ compactEnabled: true, dryRun, thresholdTokens: 150_000 }),
    refresh: async () => { refreshed++; return state.agent; },
  });
  await run(50, 52);
  assert.equal(refreshed, 1);
  dryRun = false;
  await run(53, 56);
  assert.deepEqual(state.sent, ["/compact"]);
});

test("one send per tick, a failing agent does not block others, no overlap, nothing after stop", async () => {
  const sent: string[] = [];
  const two = setup({
    listAgents: async () => [two.state.agent, { ...two.state.agent, id: "b" }],
    refresh: async (id) => ({ ...two.state.agent, id }),
    send: async (id) => { sent.push(id); if (id === "a") throw new Error("no"); },
  });
  two.state.now = START + 50 * MIN;
  await two.watcher.tick();
  assert.deepEqual(sent, ["a", "b"]);

  const ok = setup({ listAgents: async () => [ok.state.agent, { ...ok.state.agent, id: "b" }], refresh: async (id) => ({ ...ok.state.agent, id }) });
  ok.state.now = START + 50 * MIN;
  await Promise.all([ok.watcher.tick(), ok.watcher.tick()]);
  assert.equal(ok.state.sent.length, 1);

  const halted = setup({ refresh: async () => { halted.watcher.stop(); return halted.state.agent; } });
  await halted.run(50, 56);
  assert.deepEqual(halted.state.sent, []);
});

test("compacts a parent whose Paseo child runs, and leaves the child alone", async () => {
  const child = { id: "c", status: "running", labels: { "paseo.parent-agent-id": "a" } };
  for (const status of ["running", "idle"]) {
    const sentTo: string[] = [];
    const t = setup({
      listAgents: async () => [t.state.agent, { ...t.state.agent, ...child, status }],
      refresh: async (id) => ({ ...t.state.agent, id }),
      send: async (id) => void sentTo.push(id),
    });
    await t.run(50, 56);
    assert.deepEqual(sentTo, ["a"]);
  }
});

test("skips by the snapshot without reading a transcript", async () => {
  let reads = 0;
  const { state, run } = setup({ readTranscript: async () => { reads++; return { ok: false, reason: "x" }; } });
  state.agent.status = "running";
  await run(50, 56);
  assert.equal(reads, 0);
});

test("does not retry after a failed send", async () => {
  let calls = 0;
  const { state, run } = setup({ send: async () => { calls++; throw new Error("no"); } });
  await run(50, 56);
  assert.equal(calls, 1);
  assert.deepEqual(state.log.slice(1), ["a failed: Error: no", "a skip: already attempted"]);
});

test("unusable settings or a switched-off compaction do nothing", async () => {
  for (const settings of [null, { compactEnabled: false, dryRun: false, thresholdTokens: 1 }]) {
    const { state, run } = setup({ readSettings: async () => settings });
    await run(50, 56);
    assert.deepEqual([state.sent, state.log], [[], []]);
  }
});

test("a transcript that cannot be read is logged once", async () => {
  const { state, run } = setup({ readTranscript: async () => ({ ok: false, reason: "transcript not found" }) });
  await run(50, 56);
  assert.deepEqual(state.log, ["a skip: transcript not found"]);
});
