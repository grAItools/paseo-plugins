import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { type GuardAgent, type GuardPorts, isClaude, MARKER_KEY, type SubagentUpdate } from "./guard.ts";
import { type Reading, readWindows } from "./usage.ts";

type PaseoApi = PluginHandlerContext["paseo"];

/**
 * Paseo caches Claude usage for 15 minutes (0.21.6 and 0.22.1; five in 0.19.3), so a reading it returns
 * is at most that old. The legacy list gives no fetch time per source, only the oldest of all.
 */
export const CACHE_TTL_MS = 15 * 60_000;

/** The key a login's report has in both `listUsage` and the pushed reports: Paseo's display name. */
export function reportKey(sourceLabel: string, accountLabel: string | undefined): string {
  return accountLabel ? `${sourceLabel} (${accountLabel})` : sourceLabel;
}

export function paseoPorts(paseo: PaseoApi, now: () => number = Date.now): GuardPorts {
  return {
    async listAgents() {
      const agents: GuardAgent[] = [];
      let cursor: string | undefined;
      do {
        const page = await paseo.agents.list({ filter: { includeArchived: false }, page: { limit: 200, cursor } });
        for (const { agent } of page.entries) {
          if (agent.archivedAt) continue;
          agents.push({
            id: agent.id,
            provider: agent.provider,
            status: agent.status,
            metadata: agent.metadata ?? {},
            awaitingPermission: (agent.pendingPermissions?.length ?? 0) > 0,
          });
        }
        cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
      } while (cursor);
      return agents;
    },
    async readUsage() {
      const usage = await paseo.providers.listUsage();
      const readings = new Map<string, Reading>();
      for (const provider of usage.providers) {
        if (provider.providerId !== "claude" || provider.status !== "available") continue;
        // The legacy list gives the oldest fetch of all sources; Claude's is no older, and within the TTL.
        const fetchedAt = Date.parse(provider.fetchedAt ?? usage.fetchedAt);
        const at = Math.max(Number.isFinite(fetchedAt) ? fetchedAt : 0, now() - CACHE_TTL_MS);
        const reading = readWindows(provider.windows, at);
        if (reading) readings.set(provider.displayName, reading);
      }
      return readings;
    },
    async send(agentId, text, behavior) {
      await paseo.agents.ref(agentId).send(text, { activeTurnBehavior: behavior });
    },
    async setMarker(agentId, marker) {
      await paseo.agents.ref(agentId).setMetadata({ [MARKER_KEY]: marker ? { ...marker } : null });
    },
  };
}

/** The fields the guard reads from a `usage_report_changed` status. */
const UsageReportChanged = z.object({
  status: z.literal("usage_report_changed"),
  report: z.object({
    fetchedAt: z.string(),
    sourceId: z.string(),
    sourceLabel: z.string(),
    account: z.object({ label: z.string().optional() }),
    report: z.object({
      status: z.string(),
      windows: z
        .array(z.object({ id: z.string(), usedPct: z.number().nullish(), resetsAt: z.string().nullish() }))
        .default([]),
    }),
  }),
});

/**
 * Claude usage reports as Paseo pushes them: from the rate-limit event that Claude Code sends once
 * per query of each running Claude agent. Paseo's own fetches are not pushed. Returns the release.
 */
export function observeClaudeUsage(
  paseo: PaseoApi,
  onReport: (key: string, reading: Reading | null) => void,
  onError: (error: unknown) => void,
): () => void {
  const observation = paseo.observeEvents(["status.usage_report_changed"]);
  const unsubscribe = observation.subscribe({
    snapshot() {},
    update(message) {
      if (message.type !== "status") return;
      const parsed = UsageReportChanged.safeParse(message.payload);
      if (!parsed.success) return;
      const { report } = parsed.data;
      if (report.sourceId !== "claude" || report.report.status !== "available") return;
      onReport(reportKey(report.sourceLabel, report.account.label), readWindows(report.report.windows, Date.parse(report.fetchedAt)));
    },
    error: onError,
  });
  return () => {
    unsubscribe();
    void observation.release().catch(() => undefined);
  };
}

/** The fields the guard reads from an `agent.provider_subagents.update` message. */
const SubagentMessage = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("upsert"),
    subagent: z.object({
      id: z.string(),
      parentAgentId: z.string(),
      provider: z.string(),
      status: z.string(),
      createdAt: z.string(),
    }),
  }),
  z.object({ kind: z.literal("timeline"), parentAgentId: z.string(), subagentId: z.string(), provider: z.string() }),
  z.object({ kind: z.literal("remove"), subagentId: z.string() }),
]);

/** Reads one `agent.provider_subagents.update` payload; null for another provider or shape. */
export function readSubagentUpdate(payload: unknown, now: number): SubagentUpdate | null {
  const parsed = SubagentMessage.safeParse(payload);
  if (!parsed.success) return null;
  const message = parsed.data;
  if (message.kind === "remove") return { kind: "remove", id: message.subagentId };
  if (message.kind === "timeline") {
    return isClaude(message.provider) ? { kind: "seen", id: message.subagentId, parentAgentId: message.parentAgentId } : null;
  }
  const { subagent } = message;
  if (!isClaude(subagent.provider)) return null;
  const createdAt = Date.parse(subagent.createdAt);
  return {
    kind: "status",
    id: subagent.id,
    parentAgentId: subagent.parentAgentId,
    status: subagent.status,
    startedAt: Number.isFinite(createdAt) ? createdAt : now,
  };
}

/**
 * Claude subagents as Paseo reports them, for every agent: their start, end and, when Paseo sends
 * them to this client, their timeline lines. Updates only, no list: subagents already running when
 * this starts are known from their next update. Returns the release.
 */
export function observeSubagents(
  paseo: PaseoApi,
  onUpdate: (update: SubagentUpdate) => void,
  onError: (error: unknown) => void,
): () => void {
  const observation = paseo.observeEvents(["agent.provider_subagents.update"]);
  const unsubscribe = observation.subscribe({
    snapshot() {},
    update(message) {
      if (message.type !== "agent.provider_subagents.update") return;
      const update = readSubagentUpdate(message.payload, Date.now());
      if (update) onUpdate(update);
    },
    error: onError,
  });
  return () => {
    unsubscribe();
    void observation.release().catch(() => undefined);
  };
}
