// The text of the pane's comparison line. Kept apart from viewer-panel.tsx so a unit test can load it.
import type { ViewerComparison } from "../shared/contracts.ts";

export interface ComparisonLabel {
  target: string;
  source: string;
  detail: string;
  /** The whole line in words: a screen reader does not read the arrow usefully. */
  spoken: string;
}

const short = (commit: string) => commit.slice(0, 7);

/** Target first and source second, as on a GitHub pull request: `origin/main ← feature`. */
export function comparisonLabel({ target, source, commits }: ViewerComparison): ComparisonLabel {
  const from = source.branch ?? `detached HEAD ${short(source.commit)}`;
  const parts = [
    ...(commits > 0 ? [`${commits} ${commits === 1 ? "commit" : "commits"}`] : []),
    ...(source.uncommitted ? ["uncommitted changes"] : []),
  ];
  // The merge base, not the target's tip: commits the target gained since then are not in the diff.
  const detail = `${parts.length > 0 ? parts.join(" + ") : "no changes"} since ${short(target.commit)}`;
  return { target: target.name, source: from, detail, spoken: `Comparing ${from} with ${target.name}: ${detail}` };
}

/** Whether two answers say the same, so a poll that changes nothing does not render the pane again. */
export function sameComparison(a: ViewerComparison | null, b: ViewerComparison | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
