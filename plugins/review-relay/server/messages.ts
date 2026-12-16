// The texts sent to agents (plan: "Messages"). Pure functions.
import type { WaitingThread } from "./types.ts";

/** Quotes like Go's %q for the plain paths we expect: double quotes, `\` and `"` escaped. */
export function quote(text: string): string {
  throw new Error("not implemented");
}

/** First 120 characters of a body on one line, with "…" when cut. */
export function excerpt(body: string): string {
  throw new Error("not implemented");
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
  throw new Error("not implemented");
}

export interface NotificationMessageInput {
  binaryPath: string;
  root: string;
  threads: WaitingThread[];
  overallChanged: boolean;
}

export function notificationMessage(input: NotificationMessageInput): string {
  throw new Error("not implemented");
}
