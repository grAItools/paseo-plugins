import assert from "node:assert/strict";
import { test } from "node:test";
import { CACHE_TTL_MS, paseoPorts, readSubagentUpdate } from "./paseo-ports.ts";

const NOW = Date.parse("2026-12-11T09:50:00Z");

test("subagent updates: Claude upserts, timeline lines and removals; other providers skipped", () => {
  const upsert = (provider: string, createdAt = "2026-12-11T09:50:11.000Z") => ({
    kind: "upsert",
    subagent: {
      id: "s1",
      parentAgentId: "p",
      provider,
      title: null,
      description: "Adversarial review",
      status: "running",
      createdAt,
      updatedAt: createdAt,
      toolCallId: null,
    },
  });
  assert.deepEqual(readSubagentUpdate(upsert("claude"), NOW), {
    kind: "status",
    id: "s1",
    parentAgentId: "p",
    status: "running",
    startedAt: Date.parse("2026-12-11T09:50:11.000Z"),
  });
  assert.equal((readSubagentUpdate(upsert("claude", "soon"), NOW) as { startedAt: number }).startedAt, NOW);
  assert.equal(readSubagentUpdate(upsert("codex"), NOW), null);
  assert.deepEqual(
    readSubagentUpdate(
      { kind: "timeline", parentAgentId: "p", subagentId: "s1", provider: "claude", item: {}, timestamp: "", seq: 1, epoch: "e" },
      NOW,
    ),
    { kind: "seen", id: "s1", parentAgentId: "p" },
  );
  assert.deepEqual(readSubagentUpdate({ kind: "remove", parentAgentId: "p", subagentId: "s1" }, NOW), { kind: "remove", id: "s1" });
  assert.equal(readSubagentUpdate({ kind: "other" }, NOW), null);
});

test("a polled Claude reading is dated by the oldest fetch, but never older than Paseo's 15-minute cache", async () => {
  const windows = [{ id: "five_hour", usedPct: 40, resetsAt: "2026-12-11T12:00:00Z" }];
  let fetchedAt = "";
  const paseo = {
    providers: {
      listUsage: async () => ({
        fetchedAt,
        providers: [
          { providerId: "claude", displayName: "Claude", status: "available", windows },
          { providerId: "claude", displayName: "Claude (spare)", status: "error", windows: [] },
          { providerId: "codex", displayName: "Codex", status: "available", windows },
        ],
      }),
    },
  } as unknown as Parameters<typeof paseoPorts>[0];
  const ports = paseoPorts(paseo, () => NOW);
  assert.equal(CACHE_TTL_MS, 15 * 60_000);

  fetchedAt = new Date(NOW - 12 * 60_000).toISOString();
  let readings = await ports.readUsage();
  assert.deepEqual([...readings.keys()], ["Claude"]);
  assert.equal(readings.get("Claude")!.at, NOW - 12 * 60_000);

  // Another source fetched long ago makes the list's oldest fetch older than Claude's cache can be.
  fetchedAt = new Date(NOW - 40 * 60_000).toISOString();
  readings = await ports.readUsage();
  assert.equal(readings.get("Claude")!.at, NOW - CACHE_TTL_MS);
});
