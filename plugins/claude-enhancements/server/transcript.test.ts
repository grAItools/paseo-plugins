import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseTranscript, readTranscript } from "./transcript.ts";

const T = Date.parse("2026-01-01T10:00:00Z");
const at = (seconds: number) => new Date(T + seconds * 1000).toISOString();
const cache = (...ttls: string[]) => ttls.map((ttl) => ({ path: ["system", 1], value: { type: "ephemeral", ttl } }));
const request = (id: string, s: number, cacheControl: unknown = cache("1h", "1h")) => ({ type: "api-request", id, timestamp: at(s), cacheControl });
const reply = (ref: string, s: number, content: unknown[] = [], model = "claude-opus-5-5") => ({
  type: "assistant", requestRef: ref, timestamp: at(s), message: { model, content },
});
const boundary = (s: number) => ({ type: "system", subtype: "compact_boundary", timestamp: at(s) });
const parse = (entries: unknown[], now = T + 3000_000) => parseTranscript(entries.map((e) => JSON.stringify(e)), now);
const facts = (entries: unknown[], now?: number) => {
  const result = parse(entries, now);
  assert.ok(result.ok, JSON.stringify(result));
  return result.facts;
};

test("uses the start of the request behind the last response", () => {
  const f = facts([request("a", 0), reply("a", 5), request("b", 10), reply("b", 400), request("c", 500)]);
  assert.equal(f.requestStartedAt, T + 10_000);
  assert.equal(f.model, "claude-opus-5-5");
  assert.equal(f.oneHourCache, true);
});

test("needs the 1 h TTL on every breakpoint", () => {
  assert.equal(facts([request("a", 0, cache("1h", "5m")), reply("a", 5)]).oneHourCache, false);
  assert.equal(facts([request("a", 0, []), reply("a", 5)]).oneHourCache, false);
  assert.equal(facts([{ ...request("a", 0), cacheControl: null }, reply("a", 5)]).oneHourCache, false);
});

test("reports unusable transcripts", () => {
  assert.deepEqual(parse([]), { ok: false, reason: "no response in transcript" });
  assert.equal(parse([request("a", 0), reply("other", 5)]).ok, false);
  assert.equal(parse([request("a", 0), reply("a", 5), reply("a", 6, [], "<synthetic>")]).ok, false);
});

test("ignores broken lines and sidechains", () => {
  const lines = ['{"type":"assis', "", JSON.stringify(request("a", 0)), JSON.stringify(reply("a", 5)), JSON.stringify({ ...reply("z", 9), isSidechain: true })];
  assert.equal(parseTranscript(lines, T).ok, true);
});

test("sees a compaction after the last response", () => {
  const before = facts([boundary(0), request("a", 1), reply("a", 5)]);
  assert.equal(before.compactedSinceResponse, false);
  assert.equal(before.lastCompactionAt, T);
  assert.equal(facts([request("a", 1), reply("a", 5), boundary(9)]).compactedSinceResponse, true);
});

test("counts launched and resumed tasks until they report a status", () => {
  const launch = { type: "user", timestamp: at(2), toolUseResult: { status: "async_launched", agentId: "x1" } };
  const command = { type: "user", timestamp: at(2), toolUseResult: { backgroundTaskId: "b1" } };
  const resume = { type: "user", timestamp: at(4), toolUseResult: { resumedAgentId: "x1" } };
  const text = "<task-notification><task-id>x1</task-id>";
  const report = { type: "user", timestamp: at(3), message: { content: `${text}<status>completed</status>` } };
  const count = (...more: unknown[]) => facts([request("a", 0), reply("a", 1), ...more]).unfinishedTasks;
  assert.equal(count(launch, command), 2);
  assert.equal(count(launch, command, report), 1);
  assert.equal(count(launch, report, resume), 1);
  assert.equal(count(launch, report, resume, report), 0);
  assert.equal(count(launch, { ...report, message: { content: text } }), 1);
  assert.equal(count(launch, { ...report, type: "api-request-blob" }), 1);
});

test("sees crons, and wake-ups of the last hour", () => {
  const use = (name: string) => [request("a", 0), reply("a", 5, [{ type: "tool_use", name }])];
  assert.equal(facts(use("CronCreate"), T + 9e7).scheduledWork, true);
  assert.equal(facts(use("ScheduleWakeup"), T + 3_000_000).scheduledWork, true);
  assert.equal(facts(use("ScheduleWakeup"), T + 4_000_000).scheduledWork, false);
  assert.equal(facts(use("Read")).scheduledWork, false);
});

test("reads the end or all of the newest transcript with the session ID", async () => {
  const root = await mkdtemp(join(tmpdir(), "pce-test-"));
  const saved = process.env.CLAUDE_CONFIG_DIR;
  try {
    process.env.CLAUDE_CONFIG_DIR = root;
    const id = "00000000-0000-4000-8000-000000000000";
    assert.deepEqual(await readTranscript("../x", T, false), { ok: false, reason: "unexpected session ID" });
    for (const name of ["old", "new"]) await mkdir(join(root, "projects", name), { recursive: true });
    assert.deepEqual(await readTranscript(id, T, false), { ok: false, reason: "transcript not found" });
    const cron = reply("a", 5, [{ type: "tool_use", name: "CronCreate" }]);
    const filler = { type: "user", text: "x".repeat(2 * 1024 * 1024) };
    const write = async (name: string, entries: unknown[], mtime: number) => {
      const path = join(root, "projects", name, `${id}.jsonl`);
      await writeFile(path, entries.map((e) => JSON.stringify(e)).join("\n"));
      await utimes(path, mtime, mtime);
    };
    await write("old", [request("a", 0), reply("a", 5, [], "claude-old")], 1000);
    await write("new", [request("a", 0), cron, filler, request("b", 9), reply("b", 10)], 2000);
    const read = async (whole: boolean) => {
      const result = await readTranscript(id, T, whole);
      assert.ok(result.ok);
      return result.facts;
    };
    assert.equal((await read(false)).model, "claude-opus-5-5");
    assert.equal((await read(false)).requestStartedAt, T + 9000);
    assert.equal((await read(false)).scheduledWork, false);
    assert.equal((await read(true)).scheduledWork, true);
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    await rm(root, { recursive: true });
  }
});
