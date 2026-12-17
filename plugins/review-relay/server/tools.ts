// The review_relay_* agent tools (docs/plans/review-relay-0.2.md, "2. Agent tools"). Every call
// goes through the injected requestFor (Connections.requestFor), so the logic is testable without
// Paseo or a review server.
import { defineAgentTool } from "@getpaseo/plugin/server";
import type { AgentToolContext, AgentToolDefinition, AgentToolResult } from "@getpaseo/plugin/server";
import { z } from "zod";
import { NotConnectedError } from "./connections.ts";
import { parseStoredState } from "./paseo-ports.ts";
import { METADATA_KEY, type CommentsDoc, type ReviewComment } from "./types.ts";

/** What a tool call uses to reach the review the agent is connected to: Connections.requestFor. */
export type RequestFor = (agentId: string, method: string, path: string, body?: unknown) => Promise<unknown>;

export const NOT_CONNECTED_TEXT = "Not connected to Review Relay; the user connects with /review-relay";

/** Comment ids are UUIDs; an id that doesn't match never enters a path. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The body of a comment write. The review server rejects unknown JSON fields, so only the fields
 * its CommentInput takes are sent; the agent's identity is forced, never an input.
 */
interface CommentWrite {
  path: string;
  line: number;
  endLine?: number;
  body: string;
  author: "Agent";
  source: "agent";
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function refuse(): AgentToolResult {
  return { isError: true, text: NOT_CONNECTED_TEXT };
}

/** Runs one tool, refusing subagents and callers that are not connected to a review. */
async function run(ctx: AgentToolContext, work: (agentId: string) => Promise<AgentToolResult>): Promise<AgentToolResult> {
  if (ctx.agent.parentAgentId) return refuse();
  try {
    return await work(ctx.agent.id);
  } catch (error) {
    if (error instanceof NotConnectedError) return refuse();
    return { isError: true, text: errorText(error) };
  }
}

/** The refusal for a commentId that is not a UUID, or null when it is one. */
function badCommentId(commentId: string): AgentToolResult | null {
  return UUID_PATTERN.test(commentId)
    ? null
    : { isError: true, text: `commentId must be a UUID, got ${JSON.stringify(commentId)}` };
}

async function getComments(agentId: string, requestFor: RequestFor, path = "/v1/comments"): Promise<CommentsDoc> {
  const value = await requestFor(agentId, "GET", path);
  if (typeof value !== "object" || value === null) {
    throw new Error("GET /v1/comments returned a non-object body");
  }
  const doc = value as { overall?: unknown; comments?: unknown };
  if (typeof doc.overall !== "string" || !Array.isArray(doc.comments)) {
    throw new Error("GET /v1/comments returned an invalid body: expected overall and comments");
  }
  return value as CommentsDoc;
}

function findComment(doc: CommentsDoc, commentId: string): ReviewComment | undefined {
  return doc.comments.find((comment) => comment.id === commentId);
}

function lineRange(comment: Pick<ReviewComment, "line" | "endLine">): string {
  return comment.endLine > comment.line ? `${comment.line}-${comment.endLine}` : `${comment.line}`;
}

function summarize(comment: ReviewComment): string {
  return `${comment.id} ${comment.path}:${lineRange(comment)} ${comment.author} (${comment.source})${comment.resolved ? " resolved" : ""}: ${comment.body}`;
}

/** The { comment } a write endpoint answers with. */
function writtenComment(result: unknown, what: string): ReviewComment {
  const comment = (result as { comment?: unknown } | null)?.comment;
  if (typeof comment !== "object" || comment === null) {
    throw new Error(`${what} returned an invalid body: expected { comment }`);
  }
  return comment as ReviewComment;
}

function commentWriteBody(input: { path: string; line: number; endLine?: number; body: string }): CommentWrite {
  const body: CommentWrite = {
    path: input.path,
    line: input.line,
    body: input.body,
    author: "Agent",
    source: "agent",
  };
  if (input.endLine !== undefined) body.endLine = input.endLine;
  return body;
}

function formatComments(doc: CommentsDoc): string {
  const lines: string[] = [];
  if (doc.overall.trim() !== "") lines.push(`Overall comment: ${doc.overall}`);
  const threads = new Map<string, ReviewComment[]>();
  for (const comment of doc.comments) {
    const threadId = comment.parentId ?? comment.id;
    const group = threads.get(threadId);
    if (group) group.push(comment);
    else threads.set(threadId, [comment]);
  }
  for (const [threadId, group] of threads) {
    const head = group.find((comment) => comment.id === threadId && comment.parentId === undefined) ?? group[0]!;
    lines.push(`thread ${threadId} ${head.path}:${lineRange(head)}${head.resolved ? " (resolved)" : ""}`);
    for (const comment of group) lines.push(`  ${summarize(comment)}`);
  }
  if (lines.length === 0) return "No comments yet.";
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------
// The five tools

const ListCommentsInput = z.object({
  path: z.string().optional(),
  unresolved: z.boolean().default(true),
});

async function listComments(
  input: z.output<typeof ListCommentsInput>,
  agentId: string,
  requestFor: RequestFor,
): Promise<AgentToolResult> {
  const params = new URLSearchParams();
  if (input.path !== undefined) params.set("path", input.path);
  if (input.unresolved) params.set("resolved", "false");
  const query = params.toString();
  const doc = await getComments(agentId, requestFor, query === "" ? "/v1/comments" : `/v1/comments?${query}`);
  return { text: formatComments(doc), structuredContent: doc };
}

const ReplyInput = z.object({
  commentId: z.string(),
  body: z.string(),
  path: z.string().optional(),
  line: z.number().int().min(0).optional(),
  endLine: z.number().int().min(0).optional(),
});

async function reply(
  input: z.output<typeof ReplyInput>,
  agentId: string,
  requestFor: RequestFor,
): Promise<AgentToolResult> {
  const bad = badCommentId(input.commentId);
  if (bad) return bad;
  let location: { path: string; line: number; endLine?: number };
  if (input.path === undefined && input.line === undefined && input.endLine === undefined) {
    // Without a location the reply keeps the thread's own, so read the thread.
    const doc = await getComments(agentId, requestFor);
    const thread = findComment(doc, input.commentId);
    if (!thread) return { isError: true, text: `No comment with id ${input.commentId} in this review` };
    location = { path: thread.path, line: thread.line, endLine: thread.endLine };
  } else {
    if (input.path === undefined || input.line === undefined) {
      return { isError: true, text: "Give path and line together, or neither, to keep the thread's location" };
    }
    location = { path: input.path, line: input.line };
    if (input.endLine !== undefined) location.endLine = input.endLine;
  }
  const result = await requestFor(
    agentId,
    "POST",
    `/v1/comments/${input.commentId}/replies`,
    commentWriteBody({ ...location, body: input.body }),
  );
  const comment = writtenComment(result, "POST replies");
  return { text: `Replied to ${input.commentId}: ${summarize(comment)}`, structuredContent: { comment } };
}

const AddCommentInput = z.object({
  path: z.string(),
  line: z.number().int().min(0),
  endLine: z.number().int().min(0).optional(),
  body: z.string(),
});

async function addComment(
  input: z.output<typeof AddCommentInput>,
  agentId: string,
  requestFor: RequestFor,
): Promise<AgentToolResult> {
  const result = await requestFor(agentId, "POST", "/v1/comments", commentWriteBody(input));
  const comment = writtenComment(result, "POST /v1/comments");
  return { text: `Added comment: ${summarize(comment)}`, structuredContent: { comment } };
}

const ResolveInput = z.object({
  commentId: z.string(),
  resolved: z.boolean().default(true),
});

async function resolve(
  input: z.output<typeof ResolveInput>,
  agentId: string,
  requestFor: RequestFor,
): Promise<AgentToolResult> {
  const bad = badCommentId(input.commentId);
  if (bad) return bad;
  const result = await requestFor(agentId, "PUT", `/v1/comments/${input.commentId}/resolved`, { resolved: input.resolved });
  const comment = writtenComment(result, "PUT resolved");
  return {
    text: `${input.resolved ? "Resolved" : "Reopened"} thread ${comment.id}: ${summarize(comment)}`,
    structuredContent: { comment },
  };
}

const EditCommentInput = z.object({
  commentId: z.string(),
  body: z.string(),
});

async function editComment(
  input: z.output<typeof EditCommentInput>,
  agentId: string,
  requestFor: RequestFor,
): Promise<AgentToolResult> {
  const bad = badCommentId(input.commentId);
  if (bad) return bad;
  // Only the agent's own comments can be edited; there is no CLI command for this.
  const doc = await getComments(agentId, requestFor);
  const target = findComment(doc, input.commentId);
  if (!target) return { isError: true, text: `No comment with id ${input.commentId} in this review` };
  if (target.source !== "agent") {
    return {
      isError: true,
      text: `Comment ${input.commentId} has source "${target.source}" (author ${target.author}); only the agent's own comments (source "agent") can be edited`,
    };
  }
  const result = await requestFor(agentId, "PATCH", `/v1/comments/${input.commentId}`, { body: input.body });
  const comment = writtenComment(result, "PATCH /v1/comments/{id}");
  return { text: `Edited ${input.commentId}: ${summarize(comment)}`, structuredContent: { comment } };
}

/** The five tools, all going through `requestFor`. */
export function makeTools(requestFor: RequestFor): AgentToolDefinition[] {
  return [
    defineAgentTool({
      name: "review_relay_list_comments",
      description:
        "List the comment threads of the review this agent is connected to: each thread's id, file path and zero-based line range, and every comment with its id, author, source, body and resolved state. `path` narrows the list to one file; `unresolved` (default true) leaves out resolved threads.",
      input: ListCommentsInput,
      execute: (input, ctx) => run(ctx, (agentId) => listComments(input, agentId, requestFor)),
    }),
    defineAgentTool({
      name: "review_relay_reply",
      description:
        'Reply to a comment thread. `line` and `endLine` are zero-based. Given `path` and `line`, the reply moves the whole thread to that location; without them the thread keeps its own location. The reply is written as the agent (author "Agent", source "agent").',
      input: ReplyInput,
      execute: (input, ctx) => run(ctx, (agentId) => reply(input, agentId, requestFor)),
    }),
    defineAgentTool({
      name: "review_relay_add_comment",
      description:
        'Add a new comment thread at `path` and zero-based `line` (`endLine` optional) with `body`. Written as the agent (author "Agent", source "agent").',
      input: AddCommentInput,
      execute: (input, ctx) => run(ctx, (agentId) => addComment(input, agentId, requestFor)),
    }),
    defineAgentTool({
      name: "review_relay_resolve",
      description:
        "Mark a comment thread resolved (`resolved: false` reopens it). Only resolve a thread when the user asks.",
      input: ResolveInput,
      execute: (input, ctx) => run(ctx, (agentId) => resolve(input, agentId, requestFor)),
    }),
    defineAgentTool({
      name: "review_relay_edit_comment",
      description:
        'Edit the body of a comment the agent wrote through these tools (its source is "agent"). Comments from humans cannot be edited.',
      input: EditCommentInput,
      execute: (input, ctx) => run(ctx, (agentId) => editComment(input, agentId, requestFor)),
    }),
  ];
}

// ---------------------------------------------------------------------------------------------
// Which sessions get the tools

/** The part of the `agent.open.before` request that decides whether the tools attach. */
export interface ToolsForRequest {
  purpose: string;
  capabilities: { tools: boolean };
  metadata: Record<string, unknown>;
}

/**
 * The tools to attach to a session being opened, or none: only an interactive session that can
 * carry plugin tools, and only an agent whose stored state parses as connected. Pure; the hook in
 * index.server.ts spreads the result into `request.tools`.
 */
export function toolsFor(request: ToolsForRequest, tools: AgentToolDefinition[]): AgentToolDefinition[] {
  if (request.purpose !== "interactive") return [];
  if (!request.capabilities.tools) return [];
  // parseStoredState accepts only connected: true, so a successful parse means connected.
  if (!parseStoredState(request.metadata[METADATA_KEY])) return [];
  return tools;
}
