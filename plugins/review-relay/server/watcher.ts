// One `review-relay attach` child per root (plan: "Watchers, one per root"; F2).
import type { WatcherPort } from "./types.ts";

export interface WatcherOptions {
  log(line: string): void;
}

/** Starts `<binaryPath> attach --workspace <root>` and returns its port. */
export function startWatcher(root: string, binaryPath: string, options: WatcherOptions): WatcherPort {
  throw new Error("not implemented");
}
