import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const WindowStatus = z.object({
  id: z.enum(["five_hour", "weekly"]),
  usedPct: z.number(),
  resetsAt: z.string(),
  thresholdPct: z.number(),
  /** Part of the adaptive reserve kept for compacting the paused agents. */
  compactionPct: z.number(),
  ratePctPerMin: z.number(),
  runsOutAt: z.string().nullable(),
});

export const GuardStatus = z.object({
  enabled: z.boolean(),
  /** False until a hook or a call from the app has given the plugin its Paseo client. */
  connected: z.boolean(),
  readingAt: z.string().nullable(),
  runningAgents: z.number(),
  /** Claude subagents running in the background, also of idle agents. */
  runningSubagents: z.number(),
  windows: z.array(WindowStatus),
  pause: z.object({ windowId: z.enum(["five_hour", "weekly"]), resetsAt: z.string(), since: z.string() }).nullable(),
  pausedAgents: z.number(),
  note: z.string().nullable(),
});
export type GuardStatus = z.infer<typeof GuardStatus>;

export const guardStatusRpc = defineRpc({
  name: "guard.status",
  input: z.object({}),
  output: GuardStatus,
});

/** Lifts the pause and starts sending the restart message to the paused agents, 30 s apart. */
export const guardResumeRpc = defineRpc({
  name: "guard.resume",
  input: z.object({}),
  output: z.object({ restarting: z.number() }),
});

/**
 * Called by each app as it loads the plugin: hands the guard the plugin's Paseo client, which the
 * server context lacks, so the guard does not wait for the next turn of some agent.
 */
export const guardConnectRpc = defineRpc({
  name: "guard.connect",
  input: z.object({}),
  output: z.object({ connected: z.boolean() }),
});
