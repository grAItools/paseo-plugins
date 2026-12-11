import assert from "node:assert/strict";
import { test } from "node:test";
import { readSubagentUpdate } from "./paseo-ports.ts";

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
