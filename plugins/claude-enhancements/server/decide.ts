import type { TranscriptFacts } from "./transcript.ts";

const MINUTE = 60_000;
/** The 1 h lifetime counts from the start of the last request. */
export const WINDOW_START = 50 * MINUTE;
/** Leaves time to start the compaction request while the cache is still there. */
export const WINDOW_END = 57 * MINUTE;

/** What the plugin reads of a Paseo agent snapshot. */
export interface AgentFacts {
  id: string;
  provider: string;
  status: string;
  model: string | null;
  labels: Record<string, string>;
  background?: boolean;
  internal?: boolean;
  archivedAt?: string | null;
  activeTurn?: unknown;
  pendingPermissions: readonly unknown[];
  backgroundWork?: { count: number };
  lastError?: string;
  lastUserMessageAt: string | null;
  lastUsage?: { contextWindowUsedTokens?: number };
  runtimeInfo?: { sessionId?: string | null };
}

export const PARENT_LABEL = "paseo.parent-agent-id";

/** Reason to leave the agent alone, or null. Needs only the snapshots. */
export function skipBySnapshot(agent: AgentFacts, all: readonly AgentFacts[], thresholdTokens: number): string | null {
  if (agent.provider !== "claude") return "not Claude Code";
  if (agent.archivedAt) return "archived";
  if (agent.background || agent.internal) return "background agent";
  if (agent.labels[PARENT_LABEL]) return "has a parent agent";
  if (agent.status !== "idle" || agent.activeTurn) return "not idle";
  if (agent.pendingPermissions.length > 0) return "waiting for an answer";
  if (agent.lastError) return "last turn failed";
  if ((agent.lastUsage?.contextWindowUsedTokens ?? 0) < thresholdTokens) return "context below threshold";
  if (agent.backgroundWork === undefined) return "background work unknown";
  if (agent.backgroundWork.count > 0) return "background work";
  if (all.some((a) => a.labels[PARENT_LABEL] === agent.id && (a.status === "running" || a.status === "initializing")))
    return "child agent running";
  return null;
}

/** Reason to leave the agent alone, or null. `attemptedAt` is the last `/compact` sent to it. */
export function skipByTranscript(agent: AgentFacts, facts: TranscriptFacts, attemptedAt: number | undefined, now: number): string | null {
  const age = now - facts.requestStartedAt;
  if (age < WINDOW_START) return "too early";
  if (age >= WINDOW_END) return "too late";
  if (!facts.oneHourCache) return "no 1 h cache";
  if (facts.compactedSinceResponse) return "already compacted";
  if (facts.unfinishedTasks > 0) return "background task running";
  if (facts.scheduledWork) return "wake-up or cron scheduled";
  // A model given by alias cannot be compared; a different full ID means a cold cache.
  const model = agent.model?.replace(/\[.*\]$/, "");
  if (model?.startsWith("claude-") && model !== facts.model) return "model changed";
  if (attemptedAt !== undefined) {
    // `/compact` itself counts as a user message, hence the minute.
    const userReturned = Date.parse(agent.lastUserMessageAt ?? "") > attemptedAt + MINUTE;
    const compacted = facts.lastCompactionAt !== null && facts.lastCompactionAt >= attemptedAt;
    if (!userReturned && !compacted) return "already attempted";
  }
  return null;
}

/** Skip reasons that apply outside the window, where every idle agent would be logged each minute. */
export const isOutsideWindow = (reason: string) => reason === "too early" || reason === "too late";
