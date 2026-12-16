// Pure notification logic (plan: "Terms", "Notifications"). No I/O, no clock.
import { createHash } from "node:crypto";
import type { CommentsDoc, ReviewComment, StoredState, WaitingThread } from "./types.ts";

/** Short stable hash (hex sha256, first 16 chars) of a string. */
export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/**
 * Threads that are waiting for an answer: grouped by `parentId ?? id`, not resolved (the root
 * carries `resolved`), and whose last comment in list order has `source: "human"`.
 * Ordered by the position of each thread's first comment in the list. When a reply's root is
 * missing from the list (deleted), the reply's `parentId` is the thread id and the group's first
 * comment supplies the location and `resolved` (absent means not resolved).
 */
export function waitingThreads(doc: CommentsDoc): WaitingThread[] {
  const groups = new Map<string, ReviewComment[]>();
  for (const comment of doc.comments) {
    const threadId = comment.parentId ?? comment.id;
    const group = groups.get(threadId);
    if (group) group.push(comment);
    else groups.set(threadId, [comment]);
  }
  // Map iteration order is insertion order, so threads come out ordered by their first comment.
  const waiting: WaitingThread[] = [];
  for (const [threadId, group] of groups) {
    const head = group.find((c) => c.id === threadId && c.parentId === undefined) ?? group[0];
    const last = group[group.length - 1];
    if (head.resolved === true) continue;
    if (last.source !== "human") continue;
    waiting.push({
      key: `${last.id}:${hashText(last.body)}`,
      threadId,
      last,
      path: head.path,
      line: head.line,
      endLine: head.endLine,
    });
  }
  return waiting;
}

/**
 * Hash over each comment's id, parentId, source, body and resolved, plus the overall comment.
 * Leaves out path, line, endLine, author and createdAt, so thread moves change nothing.
 * `resolved` is normalized (`undefined` and `false` hash alike) and the payload is a nested
 * array, so the serialization is unambiguous.
 */
export function commentsHash(doc: CommentsDoc): string {
  const payload = [
    doc.overall,
    doc.comments.map((comment) => [
      comment.id,
      comment.parentId ?? null,
      comment.source,
      comment.body,
      comment.resolved === true,
    ]),
  ];
  return hashText(JSON.stringify(payload));
}

export function overallHashOf(overall: string): string {
  return hashText(overall);
}

export interface Decision {
  /** Every waiting thread now. */
  waiting: WaitingThread[];
  /** Waiting threads whose key is not in `stored.notified`. */
  fresh: WaitingThread[];
  /** The overall comment's hash differs from `stored.overallHash` and the comment is not blank. */
  overallChanged: boolean;
  /** `stored.notified` without keys that are no longer waiting (fresh keys are NOT added here). */
  pruned: Record<string, number>;
  /** Always the hash of the current overall comment (blank included). */
  nextOverallHash: string;
}

export function decide(doc: CommentsDoc, stored: Pick<StoredState, "notified" | "overallHash">): Decision {
  const waiting = waitingThreads(doc);
  const waitingKeys = new Set(waiting.map((thread) => thread.key));
  const fresh = waiting.filter((thread) => !Object.hasOwn(stored.notified, thread.key));
  const pruned: Record<string, number> = {};
  for (const [key, sentAt] of Object.entries(stored.notified)) {
    if (waitingKeys.has(key)) pruned[key] = sentAt;
  }
  const nextOverallHash = overallHashOf(doc.overall);
  const overallChanged = nextOverallHash !== stored.overallHash && doc.overall.trim() !== "";
  return { waiting, fresh, overallChanged, pruned, nextOverallHash };
}

/**
 * Minutes the longest-waiting notified thread has gone unanswered, counted from the later of its
 * last human comment's createdAt and `notified[key]`. Undefined unless that is more than 10.
 */
export function unansweredMinutes(
  waiting: WaitingThread[],
  notified: Record<string, number>,
  now: number,
): number | undefined {
  // Each thread waits from the later of its last human comment and the send that carried it;
  // the pill reports the thread that has waited longest, so take the earliest of those starts.
  let oldest = Number.POSITIVE_INFINITY;
  for (const thread of waiting) {
    const sentAt = notified[thread.key];
    if (sentAt === undefined) continue;
    const createdAt = Date.parse(thread.last.createdAt);
    const since = Number.isNaN(createdAt) ? sentAt : Math.max(createdAt, sentAt);
    oldest = Math.min(oldest, since);
  }
  if (oldest === Number.POSITIVE_INFINITY) return undefined;
  const ms = now - oldest;
  if (ms <= 10 * 60_000) return undefined;
  return Math.floor(ms / 60_000);
}
