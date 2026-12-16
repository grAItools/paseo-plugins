// Pure notification logic (plan: "Terms", "Notifications"). No I/O, no clock.
import type { CommentsDoc, StoredState, WaitingThread } from "./types.ts";

/** Short stable hash (hex sha256, first 16 chars) of a string. */
export function hashText(text: string): string {
  throw new Error("not implemented");
}

/**
 * Threads that are waiting for an answer: grouped by `parentId ?? id`, not resolved (the root
 * carries `resolved`), and whose last comment in list order has `source: "human"`.
 * Ordered by the position of each thread's root comment in the list.
 */
export function waitingThreads(doc: CommentsDoc): WaitingThread[] {
  throw new Error("not implemented");
}

/**
 * Hash over each comment's id, parentId, source, body and resolved, plus the overall comment.
 * Leaves out path, line, endLine, author and createdAt, so thread moves change nothing.
 */
export function commentsHash(doc: CommentsDoc): string {
  throw new Error("not implemented");
}

export function overallHashOf(overall: string): string {
  throw new Error("not implemented");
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
  throw new Error("not implemented");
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
  throw new Error("not implemented");
}
