// What the pane's branch view compares (ADR 0028): the target from the viewer's own file list, the
// source from git. Read with each file list, so the line above the diff follows it.
import { execCommand } from "@getpaseo/plugin/server";
import type { ViewerComparison } from "../shared/contracts.ts";

export type Git = (root: string, args: string[]) => Promise<string>;

export interface Target {
  name: string;
  /** The merge base the diff starts at, not the target's own tip. */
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

/** How long a file list waits for git before it goes out without a fresh comparison. */
const WAIT_MS = 300;

/**
 * Reads comparisons for a page that polls. `git status` can take seconds in a large repository, so
 * one read runs per root at a time, and a caller waits for it only briefly.
 */
export class Comparisons {
  private readonly git: Git;
  private readonly waitMs: number;
  /** Root -> the read under way there. */
  private readonly reading = new Map<string, Promise<ViewerComparison | null>>();
  /** Root -> the last comparison read there. */
  private readonly last = new Map<string, ViewerComparison>();

  constructor(git: Git = defaultGit, waitMs = WAIT_MS) {
    this.git = git;
    this.waitMs = waitMs;
  }

  /**
   * What is compared in `root`; null when nothing is checked out to compare. When git is slow, the
   * last answer, or undefined before the first one: a later poll gets it. Rejects when git fails.
   */
  async read(root: string, target: Target): Promise<ViewerComparison | null | undefined> {
    let reading = this.reading.get(root);
    if (!reading) {
      reading = this.compare(root, target).finally(() => this.reading.delete(root));
      reading.catch(() => undefined); // it may fail after its caller stopped waiting
      this.reading.set(root, reading);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<ViewerComparison | undefined>((resolve) => {
      timer = setTimeout(() => resolve(this.last.get(root)), this.waitMs);
    });
    try {
      return await Promise.race([reading, waited]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async compare(root: string, target: Target): Promise<ViewerComparison | null> {
    const last = this.last.get(root);
    try {
      // The page polls: never take the index lock from under the agent's own git commands.
      const source = parseStatus(
        await this.git(root, ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "--untracked-files=normal"]),
      );
      if (!source) {
        this.last.delete(root);
        return null;
      }
      const moved = last?.target.commit !== target.commit || last.source.commit !== source.commit;
      const commits = moved ? await this.count(root, `${target.commit}..${source.commit}`) : last.commits;
      const comparison = { target, source, commits };
      this.last.set(root, comparison);
      return comparison;
    } catch (error) {
      this.last.delete(root);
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
