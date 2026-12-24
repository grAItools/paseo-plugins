// The text of the pane's comparison line. Kept apart from viewer-panel.tsx so a unit test can load it.
import type { ViewerComparison, ViewerRange } from "../shared/contracts.ts";

export interface ComparisonLabel {
  target: string;
  source: string;
  detail: string;
  /** The whole line in words: a screen reader does not read the arrow usefully. */
  spoken: string;
}

const short = (commit: string) => commit.slice(0, 7);

/**
 * Target first and source second, as on a GitHub pull request: `origin/main ← feature`. With `range`,
 * the detail says that this is only a part of the branch.
 */
export function comparisonLabel(
  { target, source, commits, gone }: ViewerComparison,
  range: ViewerRange | null = null,
): ComparisonLabel {
  const from = source.branch ?? `detached HEAD ${short(source.commit)}`;
  const end = range?.head ?? null;
  const parts = [
    ...(commits > 0 ? [`${commits} ${commits === 1 ? "commit" : "commits"}`] : []),
    ...(source.uncommitted && end === null ? ["uncommitted changes"] : []),
  ];
  const what = parts.length > 0 ? `${range ? "only " : ""}${parts.join(" + ")}` : "no changes";
  // The merge base, not the target's tip: commits the target gained since then are not in the diff.
  const detail = [
    `${what} since ${short(target.commit)}${end === null ? "" : ` up to ${short(end)}`}`,
    ...(end === null ? [] : ["read-only, comments hidden"]),
    ...(gone ? ["no longer on this branch"] : []),
  ].join(" · ");
  return { target: target.name, source: from, detail, spoken: `Comparing ${from} with ${target.name}: ${detail}` };
}

/** Whether two answers say the same, so a poll that changes nothing does not render the pane again. */
export function sameComparison(a: ViewerComparison | null, b: ViewerComparison | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
