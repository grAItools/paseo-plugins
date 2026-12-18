// The review root, computed as the core does (dev/docs/review-relay/design.md, "Watchers" > Root; F1).
import { execCommand } from "@getpaseo/plugin/server";
import { realpath } from "node:fs/promises";

export type Exec = (command: string, args: string[]) => Promise<{ code: number | null; stdout: string }>;

/**
 * `realpath(cwd)`, then `git -C <it> rev-parse --show-toplevel`, then `realpath` of that.
 * A folder that is not in a git repo is its own root. Throws if `cwd` does not exist.
 */
export async function resolveRoot(cwd: string, exec: Exec = defaultExec): Promise<string> {
  let real: string;
  try {
    real = await realpath(cwd);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`review root: cannot resolve ${cwd}: ${message}`, { cause: error });
  }
  let result: { code: number | null; stdout: string };
  try {
    result = await exec("git", ["-C", real, "rev-parse", "--show-toplevel"]);
  } catch {
    return real;
  }
  const top = result.stdout.trim();
  if (result.code !== 0 || top.length === 0) return real;
  return realpath(top);
}

/** execCommand rejects on a non-zero exit; report that as code 1. */
async function defaultExec(command: string, args: string[]) {
  try {
    const result = await execCommand(command, args, { timeout: 10_000 });
    return { code: 0, stdout: result.stdout };
  } catch {
    return { code: 1, stdout: "" };
  }
}
