// Adapts the Paseo client given to handlers and hooks to the AgentPort of types.ts.
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { AgentPort, StoredState } from "./types.ts";

export type PaseoApi = PluginHandlerContext["paseo"];

/** Parses `metadata.reviewRelay`; null if missing or malformed. */
export function parseStoredState(value: unknown): StoredState | null {
  throw new Error("not implemented");
}

/** `getPaseo` returns the most recent client the plugin was given (see index.server.ts). */
export function paseoAgentPort(getPaseo: () => PaseoApi): AgentPort {
  throw new Error("not implemented");
}
