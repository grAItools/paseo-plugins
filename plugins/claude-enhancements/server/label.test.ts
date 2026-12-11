import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_RESTART_MESSAGE, settingsDefinition } from "../shared/settings.ts";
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

test("the label and the guard are off by default", () => {
  assert.deepEqual(settingsDefinition.schema.parse({}), {
    labelEnabled: false,
    guardEnabled: false,
    thresholdMode: "adaptive",
    fixedThresholdPct: 90,
    restartEnabled: true,
    restartMessage: DEFAULT_RESTART_MESSAGE,
    weeklyRestartBlockPct: 95,
    compactBeforePause: false,
    steerNewTurns: true,
    stopIdleWithSubagents: true,
  });
});

test("settings saved by 0.1.x and 0.2.0 keep their label choice", () => {
  assert.equal(settingsDefinition.version, 1);
  const old = { compactEnabled: true, dryRun: false, thresholdTokens: 150_000, labelEnabled: true };
  assert.equal(settingsDefinition.schema.parse(old).labelEnabled, true);
  assert.equal(settingsDefinition.schema.parse({ labelEnabled: true }).guardEnabled, false);
});
