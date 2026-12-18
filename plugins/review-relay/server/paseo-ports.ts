// Adapts the Paseo client given to handlers and hooks to the AgentPort of types.ts.
import { randomUUID } from "node:crypto";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { TIMELINE_KIND, TIMELINE_VERSION } from "../shared/contracts.ts";
import {
  type AgentPort,
  type AgentSnapshot,
  METADATA_KEY,
  type QueueItemInfo,
  type StoredState,
  type WithdrawResult,
} from "./types.ts";

export type PaseoApi = PluginHandlerContext["paseo"];


const PendingMessageSchema = z.object({
  messageId: z.string(),
  keys: z.array(z.string()),
  overall: z.boolean(),
  sentAt: z.number(),
  supersedes: z.string().optional(),
  unconfirmed: z.object({ mode: z.enum(["immediate", "review"]).optional().catch(undefined) }).optional(),
});

const StoredStateSchema = z.object({
  connected: z.literal(true),
  root: z.string(),
  workspaceId: z.string().nullable(),
  connectedAt: z.number(),
  notified: z.record(z.string(), z.number()),
  overallHash: z.string(),
  pending: PendingMessageSchema.optional(),
  // An unknown mode must not disconnect the agent: it reads as Immediate.
  mode: z.enum(["immediate", "review"]).optional().catch(undefined),
});

/** Parses `metadata.reviewRelay`; null if missing or malformed. */
export function parseStoredState(value: unknown): StoredState | null {
  const parsed = StoredStateSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** The agent fields this port reads, from `agents.list()` entries or `ref(id).current()`. */
interface AgentLike {
  id: string;
  title?: string | null;
  cwd?: string | null;
  workspaceId?: string | null;
  status?: string | null;
  archivedAt?: string | null;
  metadata?: Record<string, unknown> | null;
}

function snapshotOf(agent: AgentLike): AgentSnapshot {
  return {
    id: agent.id,
    title: agent.title ?? null,
    cwd: agent.cwd ?? null,
    workspaceId: agent.workspaceId ?? null,
    status: agent.status ?? null,
    archived: Boolean(agent.archivedAt),
    state: parseStoredState(agent.metadata?.[METADATA_KEY]),
  };
}

/** A thrown refresh for an agent that no longer exists reads as "not found"; anything else propagates. */
function isNotFoundError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : String(error);
  return /not[ _-]?found/i.test(String(code ?? "")) || /not[ _-]?found/i.test(message);
}

/** `getPaseo` returns the most recent client the plugin was given (see index.server.ts). */
export function paseoAgentPort(getPaseo: () => PaseoApi): AgentPort {
  return {
    async listAgents() {
      const paseo = getPaseo();
      const agents: AgentSnapshot[] = [];
      let cursor: string | undefined;
      do {
        const page = await paseo.agents.list({ filter: { includeArchived: false }, page: { limit: 200, cursor } });
        for (const { agent } of page.entries) {
          if (agent.archivedAt) continue;
          agents.push(snapshotOf(agent));
        }
        cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
      } while (cursor);
      return agents;
    },
    async refresh(agentId) {
      const handle = getPaseo().agents.ref(agentId);
      let refreshed: Awaited<ReturnType<typeof handle.refresh>>;
      try {
        refreshed = await handle.refresh();
      } catch (error) {
        if (isNotFoundError(error)) return null;
        throw error;
      }
      if (!refreshed) return null;
      return snapshotOf(handle.current() ?? refreshed.agent);
    },
    async setState(agentId, state) {
      await getPaseo()
        .agents.ref(agentId)
        .setMetadata({ [METADATA_KEY]: state ? (state as unknown as JsonValue) : null });
    },
    async send(agentId, text, messageId) {
      await getPaseo().agents.ref(agentId).send(text, { activeTurnBehavior: "queue", messageId });
    },
    async queueList(agentId): Promise<QueueItemInfo[]> {
      const result = await getPaseo().agents.ref(agentId).queue.list();
      return result.items.map((item) => ({ id: item.id, state: item.state, ...(item.held ? { held: true } : {}) }));
    },
    async withdraw(agentId, messageId): Promise<WithdrawResult> {
      const result = await getPaseo().agents.ref(agentId).queue.withdraw(messageId);
      return result.withdrawn ? { withdrawn: true } : { withdrawn: false, reason: result.reason };
    },
    async appendRow(agentId, level, text) {
      await getPaseo().agents.ref(agentId).timeline.append({
        type: "plugin",
        id: randomUUID(),
        kind: TIMELINE_KIND,
        version: TIMELINE_VERSION,
        data: { level, text },
      });
    },
    async reloadIfIdle(agentId) {
      const handle = getPaseo().agents.ref(agentId);
      const refreshed = await handle.refresh();
      const agent = handle.current() ?? refreshed?.agent ?? null;
      if (!agent || agent.archivedAt) return false;
      if (agent.status !== "idle") return false;
      if ((await handle.backgroundWork.list()).length > 0) return false;
      await handle.reload();
      return true;
    },
  };
}
