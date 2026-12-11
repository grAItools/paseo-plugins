import assert from "node:assert/strict";
import { test } from "node:test";
import { addSample, burnRate, COMPACTION_AGENT_MINUTES, decide, fullest, readWindows, WINDOW_MS } from "./usage.ts";

const MIN = 60_000;
const NOW = Date.parse("2026-12-09T16:00:00Z");

test("a report gives the two Claude windows and skips the rest", () => {
  const reading = readWindows(
    [
      { id: "five_hour", usedPct: 57, resetsAt: "2026-12-09T17:50:00.000Z" },
      { id: "weekly", usedPct: 10, resetsAt: "2026-12-16T05:00:00.000Z" },
      { id: "weekly_model_fable", usedPct: 14, resetsAt: "2026-12-16T05:00:00Z" },
      { id: "extra_usage_monthly", usedPct: null, resetsAt: null },
    ],
    NOW,
  );
  assert.deepEqual(reading, {
    at: NOW,
    windows: {
      five_hour: { usedPct: 57, resetsAt: Date.parse("2026-12-09T17:50:00Z") },
      weekly: { usedPct: 10, resetsAt: Date.parse("2026-12-16T05:00:00Z") },
    },
  });
  assert.equal(readWindows([{ id: "five_hour", usedPct: null, resetsAt: null }], NOW), null);
});

test("several logins: each window keeps the fullest, the reading its oldest time", () => {
  const a = { at: NOW, windows: { five_hour: { usedPct: 80, resetsAt: 1 }, weekly: { usedPct: 10, resetsAt: 2 } } };
  const b = { at: NOW - MIN, windows: { five_hour: { usedPct: 60, resetsAt: 3 }, weekly: { usedPct: 40, resetsAt: 4 } } };
  assert.deepEqual(fullest([a, b]), {
    at: NOW - MIN,
    windows: { five_hour: { usedPct: 80, resetsAt: 1 }, weekly: { usedPct: 40, resetsAt: 4 } },
  });
});

test("the burn rate is the recent slope or the average since the window began, whichever is larger", () => {
  const window = { usedPct: 70, resetsAt: NOW + 60 * MIN };
  let history = addSample([], window.resetsAt, null, { at: NOW - 10 * MIN, usedPct: 60 });
  history = addSample(history, window.resetsAt, window.resetsAt, { at: NOW, usedPct: 70 });
  assert.equal(burnRate(history, window, WINDOW_MS.five_hour, NOW).toFixed(3), "1.000");
  // No history: 70% over the 4 hours since the window began.
  assert.equal(burnRate([], window, WINDOW_MS.five_hour, NOW).toFixed(3), (70 / 240).toFixed(3));
  // A flat stretch of whole percents does not read as zero.
  const flat = [
    { at: NOW - 6 * MIN, usedPct: 70 },
    { at: NOW, usedPct: 70 },
  ];
  assert.equal(burnRate(flat, window, WINDOW_MS.five_hour, NOW).toFixed(3), (70 / 240).toFixed(3));
});

test("a new reset time starts the history again", () => {
  const history = addSample([{ at: NOW - MIN, usedPct: 99 }], NOW + 5 * 60 * MIN, NOW - 1, { at: NOW, usedPct: 1 });
  assert.deepEqual(history, [{ at: NOW, usedPct: 1 }]);
});

test("adaptive: the threshold leaves what the agents burn while winding down", () => {
  // The reset 35 min after the wind-down: too close for a compaction reserve.
  const window = { usedPct: 80, resetsAt: NOW + 40 * MIN };
  // 1%/min, a fresh reading, 2 agents: 5 min of wind-down + 2% margin = 7% → threshold 93%.
  const calm = decide(window, 1, 0, 2, { mode: "adaptive" }, NOW);
  assert.equal(calm.thresholdPct, 93);
  assert.equal(calm.pause, false);
  const late = decide({ ...window, usedPct: 93 }, 1, 0, 2, { mode: "adaptive" }, NOW);
  assert.equal(late.pause, true);
  // A reading 5 min old adds 5% more: the same usage now pauses at 88%.
  assert.equal(decide(window, 1, 5 * MIN, 2, { mode: "adaptive" }, NOW).thresholdPct, 88);
});

test("adaptive: more agents keep a larger margin", () => {
  const window = { usedPct: 50, resetsAt: NOW + 120 * MIN };
  assert.ok(decide(window, 1, 0, 6, { mode: "adaptive" }, NOW).thresholdPct < decide(window, 1, 0, 1, { mode: "adaptive" }, NOW).thresholdPct);
});

test("adaptive: no pause when the window resets before it would run out", () => {
  // 94% at 0.1%/min runs out in 60 min; the reset is in 30.
  const decision = decide({ usedPct: 94, resetsAt: NOW + 30 * MIN }, 0.1, 0, 1, { mode: "adaptive" }, NOW);
  assert.equal(decision.pause, false);
  assert.equal(decision.runsOutAt, NOW + 60 * MIN);
});

test("no pause without running agents, or when the reset is closer than the wind-down", () => {
  const full = { usedPct: 99, resetsAt: NOW + 60 * MIN };
  assert.equal(decide(full, 1, 0, 0, { mode: "adaptive" }, NOW).pause, false);
  assert.equal(decide({ ...full, resetsAt: NOW + 4 * MIN }, 1, 0, 3, { mode: "fixed", pct: 90 }, NOW).pause, false);
});

test("fixed: pauses at the given percent", () => {
  const window = { usedPct: 85, resetsAt: NOW + 60 * MIN };
  assert.equal(decide(window, 0, 0, 1, { mode: "fixed", pct: 85 }, NOW).pause, true);
  assert.equal(decide(window, 0, 0, 1, { mode: "fixed", pct: 90 }, NOW).pause, false);
});

test("the adaptive threshold stays between 50% and 98%", () => {
  const window = { usedPct: 10, resetsAt: NOW + 200 * MIN };
  assert.equal(decide(window, 20, 0, 1, { mode: "adaptive" }, NOW).thresholdPct, 50);
  assert.equal(decide(window, 0, 0, 0, { mode: "adaptive" }, NOW).thresholdPct, 98);
});

test("adaptive: a reset over 50 min after the stop keeps one compaction per running agent and subagent", () => {
  // 3 agents and subagents burn 1.5%/min together, 0.5%/min each: 3 compactions of 2 min each = 3%.
  const near = { usedPct: 80, resetsAt: NOW + 55 * MIN };
  const far = { usedPct: 80, resetsAt: NOW + 56 * MIN };
  const withoutReserve = decide(near, 1.5, 0, 3, { mode: "adaptive" }, NOW);
  const withReserve = decide(far, 1.5, 0, 3, { mode: "adaptive" }, NOW);
  assert.equal(withoutReserve.compactionPct, 0);
  assert.equal(withReserve.compactionPct, 3 * 0.5 * COMPACTION_AGENT_MINUTES);
  assert.equal(withoutReserve.thresholdPct, 100 - 1.5 * 5 - 2.5);
  assert.equal(withReserve.thresholdPct, withoutReserve.thresholdPct - 3);
  // The same usage pauses only with the reserve.
  const at = withReserve.thresholdPct + 1;
  assert.equal(decide({ ...far, usedPct: at }, 1.5, 0, 3, { mode: "adaptive" }, NOW).pause, true);
  assert.equal(decide({ ...near, usedPct: at }, 1.5, 0, 3, { mode: "adaptive" }, NOW).pause, false);
});

test("the compaction reserve is 2 minutes of the total burn, which grows with the agents; fixed mode has none", () => {
  const window = { usedPct: 50, resetsAt: NOW + 120 * MIN };
  assert.equal(decide(window, 0.4, 0, 1, { mode: "adaptive" }, NOW).compactionPct, 0.8);
  assert.equal(decide(window, 1.6, 0, 4, { mode: "adaptive" }, NOW).compactionPct, 3.2);
  assert.equal(decide(window, 1.6, 0, 4, { mode: "fixed", pct: 90 }, NOW).compactionPct, 0);
  assert.equal(decide(window, 1.6, 0, 4, { mode: "fixed", pct: 90 }, NOW).thresholdPct, 90);
});
