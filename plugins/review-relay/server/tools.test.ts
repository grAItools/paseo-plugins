import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import { NotConnectedError, type ReviewRequest } from "./connections.ts";
import { makeTools, NOT_CONNECTED_TEXT, toolsFor, type ReviewFor, type ToolsForRequest } from "./tools.ts";
import { METADATA_KEY, type CommentsDoc, type ReviewComment, type StoredState } from "./types.ts";

const UUID = "11111111-2222-4333-8444-555555555555";
const UUID2 = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

interface Call {
  agentId: string;
  method: string;
  path: string;
  body?: unknown;
}

type Handler = (method: string, path: string, body?: unknown) => unknown;

function harness(handler: Handler) {
  const calls: Call[] = [];
  const reviewFor: ReviewFor = async (agentId) =>
    (async (method: string, path: string, body?: unknown) => {
      calls.push({ agentId, method, path, body });
      return handler(method, path, body);
    }) as ReviewRequest;
  const tools = makeTools(reviewFor);
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return { calls, tools, byName };
}

function context(agentId: string, parentAgentId: string | null = null): AgentToolContext {
  return {
    agent: {
      id: agentId,
      workspaceId: "ws-1",
      parentAgentId,
      provider: "test",
      cwd: "/repo",
      title: null,
      background: false,
      metadata: {},
    },
    paseo: null as never,
    notifications: null as never,
    signal: new AbortController().signal,
  };
}

function comment(id: string, options: Partial<ReviewComment> = {}): ReviewComment {
  return {
    id,
    path: "src/a.ts",
    line: 2,
    endLine: 5,
    body: `body ${id}`,
    author: "reviewer",
    source: "human",
    createdAt: "2026-12-17T00:00:00.000Z",
    ...options,
  };
}

// ---------------------------------------------------------------------------------------------
// names and descriptions

test("makeTools defines the five review_relay_* tools", () => {
  const { tools } = harness(() => {
    throw new Error("no request expected");
  });
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [
      "review_relay_list_comments",
      "review_relay_reply",
      "review_relay_add_comment",
      "review_relay_resolve",
      "review_relay_edit_comment",
    ],
  );
  for (const tool of tools) assert.match(tool.name, /^[a-z][a-z0-9_]*$/);
});

test("the descriptions state zero-based lines, the resolve rule and the moving reply", () => {
  const { byName } = harness(() => {
    throw new Error("no request expected");
  });
  assert.match(byName.get("review_relay_list_comments")!.description, /zero-based/);
  assert.match(byName.get("review_relay_reply")!.description, /zero-based/);
  assert.match(byName.get("review_relay_reply")!.description, /move the whole thread/);
  assert.match(byName.get("review_relay_add_comment")!.description, /zero-based/);
  assert.match(byName.get("review_relay_resolve")!.description, /when the user asks/);
  assert.match(byName.get("review_relay_edit_comment")!.description, /source is "agent"/);
});

// ---------------------------------------------------------------------------------------------
// list_comments

test("list_comments returns readable text and structuredContent", async () => {
  const doc: CommentsDoc = {
    overall: "please look at everything",
    comments: [
      comment(UUID),
      comment("r1", { parentId: UUID, source: "agent", author: "Agent", body: "fixed" }),
      comment(UUID2, { path: "src/b.ts", line: 10, endLine: 10, resolved: true, body: "old question" }),
    ],
  };
  const { byName, calls } = harness((method, path) => {
    assert.equal(method, "GET");
    assert.equal(path, "/v1/comments");
    return doc;
  });
  const result = await byName.get("review_relay_list_comments")!.execute({}, context("a"));
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, doc);
  const text = result.text!;
  assert.ok(text.includes("Overall comment: please look at everything"));
  assert.ok(text.includes(`thread ${UUID} src/a.ts:2-5`));
  assert.ok(text.includes(`${UUID} src/a.ts:2-5 reviewer (human)`));
  assert.ok(text.includes("body " + UUID));
  assert.ok(text.includes("r1 src/a.ts:2-5 Agent (agent): fixed"));
  assert.ok(text.includes(`thread ${UUID2} src/b.ts:10 (resolved)`));
  assert.deepEqual(calls.map((call) => [call.agentId, call.method, call.path]), [["a", "GET", "/v1/comments"]]);
});

test("list_comments passes path and the unresolved filter as query parameters", async () => {
  const { byName, calls } = harness(() => ({ overall: "", comments: [] }));
  const listTool = byName.get("review_relay_list_comments")!;
  // Paseo parses the input with the tool's schema before execute, so the default applies here too.
  await listTool.execute(listTool.input.parse({ path: "src/a.ts" }), context("a"));
  assert.equal(calls[0]!.path, "/v1/comments?path=src%2Fa.ts&resolved=false");
  await listTool.execute(listTool.input.parse({ unresolved: false }), context("a"));
  assert.equal(calls[1]!.path, "/v1/comments");
  await listTool.execute(listTool.input.parse({ path: "src/a.ts", unresolved: false }), context("a"));
  assert.equal(calls[2]!.path, "/v1/comments?path=src%2Fa.ts");
});

test("list_comments says when there are no comments", async () => {
  const { byName } = harness(() => ({ overall: "", comments: [] }));
  const result = await byName.get("review_relay_list_comments")!.execute({}, context("a"));
  assert.equal(result.text, "No comments yet.");
});

// ---------------------------------------------------------------------------------------------
// reply

test("reply posts to the thread with the agent identity forced and only the API's fields", async () => {
  const { byName, calls } = harness((method, path, body) => {
    assert.equal(method, "POST");
    assert.equal(path, `/v1/comments/${UUID}/replies`);
    const write = body as { path: string; line: number; endLine: number; body: string };
    return { comment: comment("r9", { parentId: UUID, source: "agent", author: "Agent", body: write.body, path: write.path, line: write.line, endLine: write.endLine }) };
  });
  const result = await byName.get("review_relay_reply")!.execute(
    { commentId: UUID, body: "done here", path: "src/new.ts", line: 7, endLine: 9 },
    context("a"),
  );
  assert.deepEqual(calls[0]!.body, {
    path: "src/new.ts",
    line: 7,
    endLine: 9,
    body: "done here",
    author: "Agent",
    source: "agent",
  });
  assert.deepEqual(Object.keys(calls[0]!.body!).sort(), ["author", "body", "endLine", "line", "path", "source"]);
  assert.equal(result.isError, undefined);
  assert.ok(result.text!.includes(`Replied to ${UUID}`));
  assert.ok(result.text!.includes("r9 src/new.ts:7-9 Agent (agent): done here"));
  assert.equal((result.structuredContent as { comment: ReviewComment }).comment.id, "r9");
});

test("reply without a location copies path, line and endLine from the thread", async () => {
  const doc: CommentsDoc = { overall: "", comments: [comment(UUID, { path: "src/old.ts", line: 3, endLine: 8 })] };
  const { byName, calls } = harness((method) => {
    if (method === "GET") return doc;
    return { comment: comment("r1", { parentId: UUID, source: "agent", author: "Agent" }) };
  });
  const result = await byName.get("review_relay_reply")!.execute({ commentId: UUID, body: "answer" }, context("a"));
  assert.equal(calls[0]!.path, "/v1/comments");
  assert.deepEqual(calls[1], {
    agentId: "a",
    method: "POST",
    path: `/v1/comments/${UUID}/replies`,
    body: { path: "src/old.ts", line: 3, endLine: 8, body: "answer", author: "Agent", source: "agent" },
  });
  assert.equal(result.isError, undefined);
});

test("reply refuses a location with only path or only line, and an unknown comment id", async () => {
  const { byName, calls } = harness(() => ({ overall: "", comments: [comment(UUID)] }));
  const onlyPath = await byName.get("review_relay_reply")!.execute({ commentId: UUID, body: "x", path: "src/a.ts" }, context("a"));
  assert.equal(onlyPath.isError, true);
  assert.match(onlyPath.text!, /path and line together/);
  assert.equal(calls.length, 0, "refused before any request");
  const onlyLine = await byName.get("review_relay_reply")!.execute({ commentId: UUID, body: "x", line: 4 }, context("a"));
  assert.equal(onlyLine.isError, true);
  assert.equal(calls.length, 0);
  const unknown = await byName.get("review_relay_reply")!.execute({ commentId: UUID2, body: "x" }, context("a"));
  assert.equal(unknown.isError, true);
  assert.match(unknown.text!, /No comment with id/);
  assert.equal(calls.length, 1, "only the thread read ran");
});

// ---------------------------------------------------------------------------------------------
// add_comment

test("add_comment posts a new thread with the agent identity and no extra fields", async () => {
  const { byName, calls } = harness(() => ({
    comment: comment("n1", { source: "agent", author: "Agent", path: "src/a.ts", line: 4, endLine: 6, body: "new thread" }),
  }));
  const result = await byName.get("review_relay_add_comment")!.execute(
    { path: "src/a.ts", line: 4, endLine: 6, body: "new thread" },
    context("a"),
  );
  assert.deepEqual(calls[0], {
    agentId: "a",
    method: "POST",
    path: "/v1/comments",
    body: { path: "src/a.ts", line: 4, endLine: 6, body: "new thread", author: "Agent", source: "agent" },
  });
  assert.deepEqual(Object.keys(calls[0]!.body!).sort(), ["author", "body", "endLine", "line", "path", "source"]);
  assert.ok(result.text!.includes("Added comment: n1 src/a.ts:4-6 Agent (agent): new thread"));
  // Without endLine the field is left out entirely.
  await byName.get("review_relay_add_comment")!.execute({ path: "src/a.ts", line: 4, body: "new thread" }, context("a"));
  assert.deepEqual(calls[1]!.body, { path: "src/a.ts", line: 4, body: "new thread", author: "Agent", source: "agent" });
});

// ---------------------------------------------------------------------------------------------
// resolve

test("resolve puts resolved on the thread, defaulting to true", async () => {
  const { byName, calls } = harness(() => ({ comment: comment(UUID, { resolved: true }) }));
  const resolveTool = byName.get("review_relay_resolve")!;
  // Paseo parses the input with the tool's schema before execute, so the default applies here too.
  const resolved = await resolveTool.execute(resolveTool.input.parse({ commentId: UUID }), context("a"));
  assert.deepEqual(calls[0], {
    agentId: "a",
    method: "PUT",
    path: `/v1/comments/${UUID}/resolved`,
    body: { resolved: true },
  });
  assert.ok(resolved.text!.includes("Resolved"));
  const reopened = await resolveTool.execute(resolveTool.input.parse({ commentId: UUID, resolved: false }), context("a"));
  assert.deepEqual(calls[1]!.body, { resolved: false });
  assert.ok(reopened.text!.includes("Reopened"));
});

// ---------------------------------------------------------------------------------------------
// edit_comment

test("edit_comment patches only the agent's own comments, sending only the body", async () => {
  const human = comment(UUID, { source: "human", author: "reviewer" });
  const own = comment(UUID2, { source: "agent", author: "Agent", body: "old body" });
  const doc: CommentsDoc = { overall: "", comments: [human, own] };
  const { byName, calls } = harness((method, _path, body) => {
    if (method === "GET") return doc;
    return { comment: { ...own, body: (body as { body: string }).body } };
  });
  const refused = await byName.get("review_relay_edit_comment")!.execute({ commentId: UUID, body: "new" }, context("a"));
  assert.equal(refused.isError, true);
  assert.match(refused.text!, /source "human"/);
  assert.equal(calls.filter((call) => call.method === "PATCH").length, 0);
  const edited = await byName.get("review_relay_edit_comment")!.execute({ commentId: UUID2, body: "new body" }, context("a"));
  assert.deepEqual(calls.at(-1), {
    agentId: "a",
    method: "PATCH",
    path: `/v1/comments/${UUID2}`,
    body: { body: "new body" },
  });
  assert.deepEqual(Object.keys(calls.at(-1)!.body!), ["body"]);
  assert.equal(edited.isError, undefined);
  assert.ok(edited.text!.includes(`Edited ${UUID2}`));
  assert.ok(edited.text!.includes("new body"));
});

// ---------------------------------------------------------------------------------------------
// the UUID check and the refusals

test("a commentId that is not a UUID is refused before any request", async () => {
  const { byName, calls } = harness(() => {
    throw new Error("no request expected");
  });
  for (const name of ["review_relay_reply", "review_relay_resolve", "review_relay_edit_comment"]) {
    const result = await byName.get(name)!.execute({ commentId: "../escape", body: "x" }, context("a"));
    assert.equal(result.isError, true, name);
    assert.match(result.text!, /must be a UUID/);
  }
  assert.equal(calls.length, 0);
});

test("a subagent is refused without any request", async () => {
  const { byName, calls } = harness(() => {
    throw new Error("no request expected");
  });
  const result = await byName.get("review_relay_list_comments")!.execute({}, context("a", "parent-1"));
  assert.deepEqual(result, { isError: true, text: NOT_CONNECTED_TEXT });
  assert.equal(calls.length, 0);
});

test("an unconnected agent is refused with the connect hint, on reads and writes", async () => {
  const reviewFor: ReviewFor = async () => {
    throw new NotConnectedError();
  };
  const tools = makeTools(reviewFor);
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const read = await byName.get("review_relay_list_comments")!.execute({}, context("a"));
  assert.deepEqual(read, { isError: true, text: NOT_CONNECTED_TEXT });
  const write = await byName.get("review_relay_resolve")!.execute({ commentId: UUID, resolved: true }, context("a"));
  assert.deepEqual(write, { isError: true, text: NOT_CONNECTED_TEXT });
});

test("a failed request is reported as an error with its message", async () => {
  const reviewFor: ReviewFor = async () =>
    (async () => {
      throw new Error('POST /v1/comments failed with HTTP 400: invalid JSON: unknown field "source"');
    }) as ReviewRequest;
  const byName = new Map(makeTools(reviewFor).map((tool) => [tool.name, tool]));
  const result = await byName.get("review_relay_add_comment")!.execute({ path: "src/a.ts", line: 1, body: "x" }, context("a"));
  assert.equal(result.isError, true);
  assert.match(result.text!, /HTTP 400: invalid JSON/);
});

// ---------------------------------------------------------------------------------------------
// toolsFor

const connectedState: StoredState = {
  connected: true,
  root: "/repo",
  workspaceId: "ws-1",
  connectedAt: 1,
  notified: {},
  overallHash: "hash",
};

function openRequest(overrides: Partial<ToolsForRequest> = {}): ToolsForRequest {
  return {
    purpose: "interactive",
    capabilities: { tools: true },
    metadata: { [METADATA_KEY]: connectedState },
    ...overrides,
  };
}

test("toolsFor returns the tools only for an interactive, tool-capable, connected agent", () => {
  const tools = makeTools(async () => {
    throw new NotConnectedError();
  });
  assert.equal(toolsFor(openRequest(), tools), tools);
  assert.deepEqual(toolsFor(openRequest({ purpose: "history" }), tools), []);
  assert.deepEqual(toolsFor(openRequest({ capabilities: { tools: false } }), tools), []);
  assert.deepEqual(toolsFor(openRequest({ metadata: {} }), tools), []);
  assert.deepEqual(toolsFor(openRequest({ metadata: { [METADATA_KEY]: { connected: false } } }), tools), []);
  assert.deepEqual(toolsFor(openRequest({ metadata: { [METADATA_KEY]: "junk" } }), tools), []);
  assert.deepEqual(
    toolsFor(openRequest({ metadata: { [METADATA_KEY]: { ...connectedState, root: 42 } } }), tools),
    [],
  );
});
