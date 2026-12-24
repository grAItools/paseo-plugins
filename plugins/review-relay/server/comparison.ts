// What the pane's branch view compares (ADR 0028): the target from the viewer's own file list, the
// source from git. Read with each file list, so the line above the diff follows it. Also lists the
// commits a user can pick a part of the branch from (ADR 0029).
import { execCommand } from "@getpaseo/plugin/server";
import type { BranchCommit, ViewerComparison, ViewerRange } from "../shared/contracts.ts";

export type Git = (root: string, args: string[]) => Promise<string>;

export interface Target {
  name: string;
  /** The merge base the whole branch's diff starts at, not the target's own tip. */
  commit: string;
}

export interface Source {
  /** Null on a detached HEAD. */
  branch: string | null;
  commit: string;
  uncommitted: boolean;
}

/**
 * The base in a `GET /v1/files` answer: `{ diff: { base: { name, commit } } }`. Null for the files
 * view, for a diff without one base, and for an answer of another shape.
 */
export function targetOf(filesBody: unknown): Target | null {
  const base = (filesBody as { diff?: { base?: { name?: unknown; commit?: unknown } | null } | null } | null)?.diff?.base;
  if (typeof base?.name !== "string" || base.name === "") return null;
  // It becomes a git argument, so take nothing but an object id.
  if (typeof base.commit !== "string" || !/^[0-9a-f]{40,64}$/.test(base.commit)) return null;
  return { name: base.name, commit: base.commit };
}

/** Parses `git status --porcelain=v2 --branch`: header lines start with `#`, any other is a change. */
export function parseStatus(stdout: string): Source | null {
  const commit = /^# branch\.oid ([0-9a-f]{40,64})$/m.exec(stdout)?.[1];
  const head = /^# branch\.head (.+)$/m.exec(stdout)?.[1];
  if (!commit || !head) return null; // "(initial)": a branch without commits has nothing to compare
  return {
    branch: head === "(detached)" ? null : head,
    commit,
    uncommitted: stdout.split("\n").some((line) => line !== "" && !line.startsWith("#")),
  };
}

/** `git log` output in COMMIT_FORMAT. A commit without a parent cannot start a range, so it is left out. */
export function parseCommits(stdout: string): BranchCommit[] {
  return stdout.split("\n").flatMap((line) => {
    const [commit, parents, date, subject] = line.split("\0");
    const parent = parents?.split(" ", 1)[0];
    return commit && parent && date ? [{ commit, parent, date, subject: subject ?? "" }] : [];
  });
}

const COMMIT_FORMAT = "%H%x00%P%x00%cI%x00%s";
/** The most commits the picker lists. */
export const MAX_COMMITS = 200;

/**
 * The branch's own commits since `base`, newest first. It follows first parents only, so that each
 * commit comes after the next one in the list and any two of them bound a range; a merge is one step.
 */
export async function branchCommits(
  root: string,
  base: string,
  git: Git = defaultGit,
  max = MAX_COMMITS,
): Promise<{ commits: BranchCommit[]; more: boolean }> {
  const stdout = await git(root, [
    "log", "--first-parent", "--no-show-signature", "--no-color", `--max-count=${max + 1}`, `--format=${COMMIT_FORMAT}`, `${base}..HEAD`, "--",
  ]);
  const commits = parseCommits(stdout);
  return { commits: commits.slice(0, max), more: commits.length > max };
}

/** How long a file list waits for git before it goes out without a fresh comparison. */
const WAIT_MS = 300;

/** What a comparison was read for: panes on one root can show different ranges. */
const keyOf = (root: string, range?: ViewerRange) => `${root}\0${range?.base ?? ""}\0${range?.head ?? ""}`;

/**
 * Reads comparisons for a page that polls. `git status` can take seconds in a large repository, so
 * one read runs per root and range at a time, and a caller waits for it only briefly.
 */
export class Comparisons {
  private readonly git: Git;
  private readonly waitMs: number;
  /** Root and range -> the read under way for it. */
  private readonly reading = new Map<string, Promise<ViewerComparison | null>>();
  /** Root and range -> the last comparison read for it, with the commits its count is for. */
  private readonly last = new Map<string, { comparison: ViewerComparison; counted: string }>();

  constructor(git: Git = defaultGit, waitMs = WAIT_MS) {
    this.git = git;
    this.waitMs = waitMs;
  }

  /**
   * What is compared in `root`: all since `target`, or only `range`. Null when nothing is checked
   * out to compare. When git is slow, the last answer, or undefined before the first one: a later
   * poll gets it. Rejects when git fails.
   */
  async read(root: string, target: Target, range?: ViewerRange): Promise<ViewerComparison | null | undefined> {
    const key = keyOf(root, range);
    let reading = this.reading.get(key);
    if (!reading) {
      reading = this.compare(root, target, range).finally(() => this.reading.delete(key));
      reading.catch(() => undefined); // it may fail after its caller stopped waiting
      this.reading.set(key, reading);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<ViewerComparison | undefined>((resolve) => {
      timer = setTimeout(() => resolve(this.last.get(key)?.comparison), this.waitMs);
    });
    try {
      return await Promise.race([reading, waited]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async compare(root: string, target: Target, range?: ViewerRange): Promise<ViewerComparison | null> {
    const key = keyOf(root, range);
    const last = this.last.get(key);
    try {
      // The page polls: never take the index lock from under the agent's own git commands.
      const source = parseStatus(
        await this.git(root, ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "--untracked-files=normal"]),
      );
      if (!source) {
        this.last.delete(key);
        return null;
      }
      const start = !range ? target.commit : range.base === "HEAD" ? source.commit : range.base;
      const end = range?.head ?? source.commit;
      const counted = `${start}..${end} in ${source.commit}`;
      let { commits, gone } = last?.comparison ?? { commits: 0, gone: false };
      if (last?.counted !== counted) {
        commits = await this.count(root, `${start}..${end}`);
        // Commits HEAD does not reach: a rebase dropped the picked ones from the branch.
        gone = range !== undefined && (await this.count(root, `${source.commit}..${range.head ?? start}`)) > 0;
      }
      const comparison = { target: { name: target.name, commit: start }, source, commits, gone };
      this.last.set(key, { comparison, counted });
      return comparison;
    } catch (error) {
      this.last.delete(key);
      throw error;
    }
  }

  private async count(root: string, range: string): Promise<number> {
    const commits = Number.parseInt(await this.git(root, ["rev-list", "--count", range, "--"]), 10);
    if (!Number.isInteger(commits)) throw new Error("git rev-list --count printed no number");
    return commits;
  }
}

const defaultGit: Git = async (root, args) => {
  const result = await execCommand("git", ["-C", root, ...args], { timeout: 10_000 });
  return result.stdout;
};
