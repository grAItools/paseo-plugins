import assert from "node:assert/strict";
import { test } from "node:test";
import { settingsDefinition } from "../shared/settings.ts";
import { labelRequest } from "./label.ts";

test("a Claude session gets the label and keeps its other variables and fields", () => {
  const request = { provider: "claude", agentId: "a", env: { CLAUDE_CODE_PLUGIN_DIRS: "/mod", CLAUDE_CODE_ENTRYPOINT: "other" } };
  assert.deepEqual(labelRequest(request), {
    provider: "claude",
    agentId: "a",
    env: { CLAUDE_CODE_PLUGIN_DIRS: "/mod", CLAUDE_CODE_ENTRYPOINT: "Paseo" },
  });
});

test("another provider is left alone", () => {
  assert.equal(labelRequest({ provider: "codex", env: {} }), undefined);
});

test("the label is off by default", () => {
  assert.deepEqual(settingsDefinition.schema.parse({}), { labelEnabled: false });
});

test("settings saved by 0.1.x keep their label choice", () => {
  const saved = { compactEnabled: true, dryRun: false, thresholdTokens: 150_000, labelEnabled: true };
  assert.equal(settingsDefinition.version, 1);
  assert.deepEqual(settingsDefinition.schema.parse(saved), { labelEnabled: true });
});
