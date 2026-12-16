// The review root, computed as the core does (plan: "Watchers, one per root" > Root; F1).
import { execCommand } from "@getpaseo/plugin/server";

export type Exec = (command: string, args: string[]) => Promise<{ code: number | null; stdout: string }>;

/**
 * `realpath(cwd)`, then `git -C <it> rev-parse --show-toplevel`, then `realpath` of that.
 * A folder that is not in a git repo is its own root. Throws if `cwd` does not exist.
 */
export async function resolveRoot(cwd: string, exec: Exec = defaultExec): Promise<string> {
  throw new Error("not implemented");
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
