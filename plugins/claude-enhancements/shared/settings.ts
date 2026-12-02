import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const settingsDefinition = defineSettings({
  id: "claude-enhancements",
  scope: "host",
  // Still 1: settings saved by 0.1.x have three more keys, which the schema drops. Another version needs a migration.
  version: 1,
  schema: z.object({
    labelEnabled: z.boolean().default(false),
  }),
});
