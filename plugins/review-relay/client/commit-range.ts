// Which part of the branch the commit picker has chosen (ADR 0029). Kept apart from
// commit-picker.tsx so a unit test can load it.
import type { BranchCommit, ViewerRange } from "../shared/contracts.ts";

/** Indexes into the branch's commits, which are newest first. `to` null: up to the files on disk. */
export interface Picked {
  from: number;
  to: number | null;
}

/**
 * The first press starts a range that runs up to now. A second press on the same or a newer commit
 * ends it there; on an older one it moves the start back. A press on an ended range starts anew.
 */
export function pick(current: Picked | null, index: number): Picked {
  if (current && current.to === null && index <= current.from) return { from: current.from, to: index };
  return { from: index, to: null };
}

export function isPicked(picked: Picked | null, index: number): boolean {
  return picked !== null && index <= picked.from && index >= (picked.to ?? 0);
}

/** The range to ask the server for: it starts after the parent of the oldest picked commit. */
export function rangeOf(commits: BranchCommit[], picked: Picked): ViewerRange | null {
  const from = commits[picked.from];
  const to = picked.to === null ? null : commits[picked.to];
  if (!from || to === undefined) return null;
  return { base: from.parent, head: to?.commit ?? null };
}

/** The shown range as a pick, to open the picker on it; null when it is not among these commits. */
export function pickedOf(commits: BranchCommit[], range: ViewerRange | null): Picked | null {
  if (!range) return null;
  const from = commits.findIndex((commit) => commit.parent === range.base);
  const to = range.head === null ? null : commits.findIndex((commit) => commit.commit === range.head);
  return from < 0 || (to !== null && to < 0) ? null : { from, to };
}

/** What Show will show, in words. */
export function describePick(commits: BranchCommit[], { from, to }: Picked): string {
  const oldest = commits[from]?.commit.slice(0, 7);
  if (to === null) {
    return `${from === 0 ? "The last commit" : `The last ${from + 1} commits`} and the uncommitted changes`;
  }
  const count = from - to + 1;
  return count === 1
    ? `Only commit ${oldest}, read-only`
    : `${count} commits, ${oldest} to ${commits[to]?.commit.slice(0, 7)}, read-only`;
}
