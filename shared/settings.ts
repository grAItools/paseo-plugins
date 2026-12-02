import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const settingsDefinition = defineSettings({
  id: "claude-enhancements",
  scope: "host",
  version: 1,
  schema: z.object({
    compactEnabled: z.boolean().default(true),
    /** Log what would be compacted instead of compacting. */
    dryRun: z.boolean().default(true),
    thresholdTokens: z.number().int().min(50_000).default(150_000),
    labelEnabled: z.boolean().default(false),
  }),
});
