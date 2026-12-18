// The pill's label and button text. Kept apart from pill.tsx so a unit test can load it.
import type { ReviewStatus } from "../shared/contracts.ts";

/** The pill cuts its label at about 18 characters (measured in the 0.21.6 web app), so keep them short. */

export function pillLabel(status: ReviewStatus): string {
  if (!status.online) return "Review · offline";
  if (status.held) return "Review · on hold";
  if (status.failed) return "Review · failed";
  if (status.mode === "review") return `Review · ${status.unsent} pending`;
  return `Review · ${status.waiting} waiting`;
}

/** The popover's send button, or null when Immediate mode has nothing to send. */
export function sendLabel(status: ReviewStatus): string | null {
  // In Review mode a retry would submit the review, so the button says so.
  if (status.mode === "review") return `Submit review (${status.unsent})`;
  if (status.failed || !status.online) return "Retry";
  if (status.held || status.unsent > 0 || status.overallUnsent) return "Send";
  return null;
}
