import assert from "node:assert/strict";
import { test } from "node:test";
import { type AgentFacts, PARENT_LABEL, skipBySnapshot, skipByTranscript } from "./decide.ts";
import type { TranscriptFacts } from "./transcript.ts";

const MIN = 60_000;
const NOW = Date.parse("2026-01-01T12:00:00Z");
const agent = (change: Partial<AgentFacts> = {}): AgentFacts => ({
  id: "a", provider: "claude", status: "idle", model: "claude-opus-5-5", labels: {}, pendingPermissions: [],
  backgroundWork: { count: 0 }, lastUserMessageAt: new Date(NOW - 60 * MIN).toISOString(),
  lastUsage: { contextWindowUsedTokens: 150_000 }, runtimeInfo: { sessionId: "s" }, ...change,
});
const facts = (change: Partial<TranscriptFacts> = {}): TranscriptFacts => ({
  requestStartedAt: NOW - 52 * MIN, oneHourCache: true, model: "claude-opus-5-5", lastCompactionAt: null,
  compactedSinceResponse: false, unfinishedTasks: 0, scheduledWork: false, ...change,
});
const snapshot = (change: Partial<AgentFacts>, others: AgentFacts[] = []) => skipBySnapshot(agent(change), [agent(change), ...others], 150_000);

test("accepts an idle agent at the threshold", () => assert.equal(snapshot({}), null));

for (const [name, change] of Object.entries<Partial<AgentFacts>>({
  "other provider": { provider: "codex" },
  archived: { archivedAt: "2026-01-01T00:00:00Z" },
  background: { background: true },
  internal: { internal: true },
  "child agent": { labels: { [PARENT_LABEL]: "p" } },
  running: { status: "running" },
  closed: { status: "closed" },
  "active turn": { activeTurn: { turnId: "t" } },
  "pending question": { pendingPermissions: [{}] },
  "failed turn": { lastError: "limit" },
  "small context": { lastUsage: { contextWindowUsedTokens: 149_999 } },
  "unknown context": { lastUsage: undefined },
  "background work": { backgroundWork: { count: 1 } },
  "unknown background work": { backgroundWork: undefined },
}))
  test(`skips: ${name}`, () => assert.notEqual(snapshot(change), null));

test("skips a parent only while a child runs", () => {
  const child = (status: string) => agent({ id: "c", status, labels: { [PARENT_LABEL]: "a" } });
  assert.equal(snapshot({}, [child("running")]), "child agent running");
  assert.equal(snapshot({}, [child("initializing")]), "child agent running");
  assert.equal(snapshot({}, [child("idle"), child("closed")]), null);
});

test("window is 50 minutes up to, not including, 57", () => {
  const age = (minutes: number) => skipByTranscript(agent(), facts({ requestStartedAt: NOW - minutes * MIN }), undefined, NOW);
  assert.equal(age(49.99), "too early");
  assert.equal(age(50), null);
  assert.equal(age(56.99), null);
  assert.equal(age(57), "too late");
  assert.equal(age(600), "too late");
});

for (const [name, change] of Object.entries<Partial<TranscriptFacts>>({
  "5 min cache": { oneHourCache: false },
  "compacted already": { compactedSinceResponse: true },
  "unfinished task": { unfinishedTasks: 1 },
  "scheduled work": { scheduledWork: true },
  "model changed": { model: "claude-sonnet-5-5" },
}))
  test(`skips: ${name}`, () => assert.notEqual(skipByTranscript(agent(), facts(change), undefined, NOW), null));

test("compares full model IDs only", () => {
  assert.equal(skipByTranscript(agent({ model: "claude-opus-5-5[1m]" }), facts(), undefined, NOW), null);
  assert.equal(skipByTranscript(agent({ model: "opus" }), facts(), undefined, NOW), null);
  assert.equal(skipByTranscript(agent({ model: null }), facts(), undefined, NOW), null);
});

test("one attempt until the user returns or a compaction happened", () => {
  const tried = NOW - 55 * MIN;
  const last = (ms: number) => agent({ lastUserMessageAt: new Date(ms).toISOString() });
  assert.equal(skipByTranscript(last(tried + 5), facts(), tried, NOW), "already attempted");
  assert.equal(skipByTranscript(last(tried + 2 * MIN), facts(), tried, NOW), null);
  assert.equal(skipByTranscript(last(tried + 5), facts({ lastCompactionAt: tried + MIN }), tried, NOW), null);
  assert.equal(skipByTranscript(last(tried + 5), facts({ lastCompactionAt: tried - MIN }), tried, NOW), "already attempted");
});
