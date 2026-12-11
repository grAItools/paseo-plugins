import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const DEFAULT_RESTART_MESSAGE = "The Claude usage limit has reset. Continue where you left off.";

export const settingsDefinition = defineSettings({
  id: "claude-enhancements",
  scope: "host",
  // Still 1: settings saved by 0.1.x have three more keys, which the schema drops, and the keys
  // added since have defaults. Another version needs a migration.
  version: 1,
  schema: z.object({
    labelEnabled: z.boolean().default(false),
    /** Pause running Claude agents before the usage limit. */
    guardEnabled: z.boolean().default(false),
    thresholdMode: z.enum(["adaptive", "fixed"]).default("adaptive"),
    fixedThresholdPct: z.number().int().min(50).max(99).default(90),
    /** Send the restart message to the paused agents once the window has reset. */
    restartEnabled: z.boolean().default(true),
    restartMessage: z.string().trim().min(1).max(2000).default(DEFAULT_RESTART_MESSAGE),
    /** No automatic restart while the weekly window is at least this full. */
    weeklyRestartBlockPct: z.number().int().min(50).max(100).default(95),
    /** Compact a paused agent while its cache is warm, when the reset is more than an hour away. */
    compactBeforePause: z.boolean().default(false),
    /** While paused, also ask a newly started turn to wrap up. */
    steerNewTurns: z.boolean().default(true),
    /** At a pause, also message an idle agent whose background subagents still run, so it stops them. */
    stopIdleWithSubagents: z.boolean().default(true),
  }),
});

export type Settings = z.output<typeof settingsDefinition.schema>;
