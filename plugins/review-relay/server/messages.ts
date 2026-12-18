// The texts sent to agents (dev/docs/review-relay/design.md, "Messages"). Pure functions.
import type { WaitingThread } from "./types.ts";

/** Quotes like Go's %q for the plain paths we expect: double quotes, `\` and `"` escaped. */
export function quote(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** The body on one line, at most 120 characters, with "…" appended when it was cut. */
export function excerpt(body: string): string {
  const flat = body.replace(/\s+/g, " ").trim();
  return flat.length > 120 ? `${flat.slice(0, 119)}…` : flat;
}

export interface StartMessageInput {
  binaryPath: string;
  root: string;
  /** Number of threads waiting right now (may be 0). */
  waitingCount: number;
  /** The overall comment is not blank. */
  hasOverall: boolean;
}

export function startMessage(input: StartMessageInput): string {
  const listCommand = `${quote(input.binaryPath)} --workspace ${quote(input.root)} comments list --unresolved`;
  const replyCommand = `${quote(input.binaryPath)} --workspace ${quote(input.root)} comments reply ID --path P --line N [--end-line M] --body …`;
  const notes: string[] = [];
  if (input.waitingCount > 0) {
    notes.push(
      input.waitingCount === 1 ? "1 thread is waiting now." : `${input.waitingCount} threads are waiting now.`,
    );
  }
  if (input.hasOverall) notes.push("The overall comment is set.");
  return [
    `Review Relay: I'm reviewing this workspace. Run \`${listCommand}\`. Read the overall comment, then answer every ` +
      `thread whose last comment is from a human: check the code, change it if the comment asks for it, then reply ` +
      `with \`${replyCommand}\`. If you have the \`review_relay_*\` tools, use those instead: ` +
      "`review_relay_list_comments` lists the threads and `review_relay_reply` answers one.",
    "`line` is zero-based, as `comments list` shows it. A reply moves the whole thread to the location you give, " +
      "so choose the current one. Don't reply to resolved threads, and don't resolve or delete threads unless I " +
      "ask. You'll be told here when there are new comments.",
    ...(notes.length > 0 ? [notes.join(" ")] : []),
  ].join("\n");
}

export interface NotificationMessageInput {
  binaryPath: string;
  root: string;
  threads: WaitingThread[];
  overallChanged: boolean;
}

export function notificationMessage(input: NotificationMessageInput): string {
  const listCommand = `${quote(input.binaryPath)} --workspace ${quote(input.root)} comments list --unresolved`;
  const replyCommand = `${quote(input.binaryPath)} --workspace ${quote(input.root)} comments reply ID --path P --line N [--end-line M] --body …`;
  const lines = ["Review Relay: new comments"];
  for (const thread of input.threads) {
    const range = thread.endLine > thread.line ? `${thread.line}-${thread.endLine}` : `${thread.line}`;
    lines.push(`- ${thread.threadId} ${thread.path}:${range} (zero-based) "${excerpt(thread.last.body)}"`);
  }
  if (input.overallChanged) lines.push("The overall comment changed.");
  lines.push(
    `Run \`${listCommand}\` to see them. Reply with \`${replyCommand}\`, where ID is the thread id; lines are ` +
      "zero-based; a reply moves the whole thread. If you have the `review_relay_*` tools, use those instead: " +
      "`review_relay_list_comments` lists the threads and `review_relay_reply` answers one.",
  );
  return lines.join("\n");
}
