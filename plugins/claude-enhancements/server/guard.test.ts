import assert from "node:assert/strict";
import { test } from "node:test";
import { settingsDefinition } from "../shared/settings.ts";
import { Guard, type GuardAgent, type GuardPorts, isLimitFailure, MARKER_KEY, type Marker, readMarker } from "./guard.ts";
import type { Reading } from "./usage.ts";

const MIN = 60_000;
const START = Date.parse("2026-12-09T16:00:00Z");

function setup(overrides: Record<string, unknown> = {}, agents?: GuardAgent[]) {
  const clock = { now: START };
  const world = {
    agents: agents ?? [
      { id: "a", provider: "claude", status: "running", metadata: {} },
      { id: "b", provider: "claude", status: "running", metadata: {} },
      { id: "idle", provider: "claude", status: "idle", metadata: {} },
      { id: "codex", provider: "codex", status: "running", metadata: {} },
    ],
    sent: [] as { agentId: string; text: string; behavior: string }[],
    notes: [] as string[],
    usage: new Map<string, Reading>(),
    slept: 0,
  };
  const ports: GuardPorts = {
    listAgents: async () => world.agents.map((agent) => ({ ...agent })),
    readUsage: async () => world.usage,
    send: async (agentId, text, behavior) => void world.sent.push({ agentId, text, behavior }),
    setMarker: async (agentId, marker) => {
      const agent = world.agents.find((candidate) => candidate.id === agentId)!;
      agent.metadata = { ...agent.metadata, [MARKER_KEY]: marker ? { ...marker } : null };
    },
  };
  const guard = new Guard({
    log: () => {},
    notify: (title) => void world.notes.push(title),
    now: () => clock.now,
    sleep: async (ms) => {
      world.slept += ms;
    },
  });
  const settings = settingsDefinition.schema.parse({ guardEnabled: true, ...overrides });
  const marker = (id: string): Marker | null => readMarker(world.agents.find((agent) => agent.id === id)!.metadata);
  const status = (id: string, value: string) => {
    world.agents.find((agent) => agent.id === id)!.status = value;
  };
  return { guard, ports, world, clock, settings, marker, status };
}

function reading(at: number, fiveHour: number, resetsAt: number, weekly = 10): Reading {
  return {
    at,
    windows: {
      five_hour: { usedPct: fiveHour, resetsAt },
      weekly: { usedPct: weekly, resetsAt: START + 5 * 24 * 60 * MIN },
    },
  };
}

test("only running Claude agents are asked to wrap up, then restarted after the reset", async () => {
  const { guard, ports, world, clock, settings, marker, status } = setup({ thresholdMode: "fixed", fixedThresholdPct: 90 });
  await guard.configure(settings);
  await guard.connect(ports);
  const resetsAt = START + 60 * MIN;

  await guard.onReport("Claude", reading(START, 85, resetsAt));
  assert.equal(world.sent.length, 0);

  await guard.onReport("Claude", reading(START, 91, resetsAt));
  assert.deepEqual(
    world.sent.map(({ agentId, behavior }) => [agentId, behavior]),
    [
      ["a", "steer"],
      ["b", "steer"],
    ],
  );
  assert.equal(marker("a")?.phase, "stopping");
  assert.equal(marker("idle"), null);
  assert.deepEqual(world.notes, ["Claude agents paused"]);

  // Their turns end: paused. An idle agent whose turn starts meanwhile is asked to wrap up too.
  status("a", "idle");
  status("b", "idle");
  await guard.onTurnAfter({ id: "a", provider: "claude" }, null);
  await guard.onTurnAfter({ id: "b", provider: "claude" }, null);
  assert.equal(marker("a")?.phase, "paused");
  await guard.onTurnBefore({ id: "idle", provider: "claude" });
  assert.equal(world.sent.at(-1)?.agentId, "idle");
  assert.equal(marker("idle")?.phase, "stopping");
  status("idle", "idle");
  await guard.onTurnAfter({ id: "idle", provider: "claude" }, null);

  // Before the reset nothing is restarted.
  world.sent = [];
  clock.now = resetsAt - MIN;
  await guard.tick();
  assert.equal(world.sent.length, 0);

  clock.now = resetsAt + MIN;
  await guard.tick();
  assert.deepEqual(
    world.sent.map(({ agentId, behavior }) => [agentId, behavior]),
    [
      ["a", "queue"],
      ["b", "queue"],
      ["idle", "queue"],
    ],
  );
  assert.equal(world.slept, 60_000);
  assert.equal(marker("a"), null);
  assert.deepEqual(guard.status().pause, null);

  // The restart's own turns are not asked to wrap up.
  world.sent = [];
  await guard.onTurnBefore({ id: "a", provider: "claude" });
  assert.equal(world.sent.length, 0);
});

test("an agent resumed by someone else during the pause is not restarted again", async () => {
  const { guard, ports, world, clock, settings, marker, status } = setup({ thresholdMode: "fixed", fixedThresholdPct: 90 });
  await guard.configure(settings);
  await guard.connect(ports);
  const resetsAt = START + 60 * MIN;
  await guard.onReport("Claude", reading(START, 95, resetsAt));
  status("a", "idle");
  status("b", "idle");
  await guard.onTurnAfter({ id: "a", provider: "claude" }, null);
  await guard.onTurnAfter({ id: "b", provider: "claude" }, null);

  clock.now = resetsAt + 30_000;
  // The window has reset, the guard has not yet ticked, and the user prompts "a".
  await guard.onTurnBefore({ id: "a", provider: "claude" });
  assert.equal(marker("a"), null);
  world.sent = [];
  clock.now = resetsAt + 2 * MIN;
  await guard.tick();
  assert.deepEqual(world.sent.map(({ agentId }) => agentId), ["b"]);
});

test("a nearly full weekly window blocks the restart; Resume now overrides it", async () => {
  const { guard, ports, world, clock, settings, status } = setup({ thresholdMode: "fixed", fixedThresholdPct: 90 });
  await guard.configure(settings);
  await guard.connect(ports);
  const resetsAt = START + 60 * MIN;
  await guard.onReport("Claude", reading(START, 95, resetsAt, 96));
  status("a", "idle");
  status("b", "idle");
  world.sent = [];
  clock.now = resetsAt + 2 * MIN;
  await guard.tick();
  assert.equal(world.sent.length, 0);
  assert.ok(world.notes.includes("Claude agents not restarted"));
  assert.equal(guard.status().pausedAgents, 2);

  const resume = guard.resume();
  assert.equal(resume.agents, 2);
  assert.equal(await resume.done, 2);
  assert.deepEqual(world.sent.map(({ agentId }) => agentId), ["a", "b"]);
});

test("no restart when the restart switch is off", async () => {
  const { guard, ports, world, clock, settings, status } = setup({ thresholdMode: "fixed", fixedThresholdPct: 90, restartEnabled: false });
  await guard.configure(settings);
  await guard.connect(ports);
  await guard.onReport("Claude", reading(START, 95, START + 60 * MIN));
  status("a", "idle");
  world.sent = [];
  clock.now = START + 62 * MIN;
  await guard.tick();
  assert.equal(world.sent.length, 0);
});

test("an agent that hits the limit before the guard acts starts the pause", async () => {
  const { guard, ports, world, settings, marker, status } = setup();
  await guard.configure(settings);
  await guard.connect(ports);
  // 92% with a long way to go is below the adaptive threshold, so no pause yet.
  await guard.onReport("Claude", reading(START, 92, START + 200 * MIN));
  status("a", "idle");
  world.agents.find((agent) => agent.id === "b")!.status = "running";
  world.sent = [];
  await guard.onTurnAfter({ id: "a", provider: "claude" }, { message: "Claude AI usage limit reached|1765300000" });
  assert.equal(marker("a")?.phase, "paused");
  assert.deepEqual(world.sent.map(({ agentId }) => agentId), ["b"]);
  assert.equal(guard.status().pause?.windowId, "five_hour");
});

test("a long pause compacts the agent first, and its compaction turn is left alone", async () => {
  const { guard, ports, world, settings, marker, status } = setup({
    thresholdMode: "fixed",
    fixedThresholdPct: 90,
    compactBeforePause: true,
  });
  await guard.configure(settings);
  await guard.connect(ports);
  await guard.onReport("Claude", reading(START, 95, START + 3 * 60 * MIN));
  status("a", "idle");
  world.sent = [];
  await guard.onTurnAfter({ id: "a", provider: "claude" }, null);
  assert.deepEqual(world.sent, [{ agentId: "a", text: "/compact", behavior: "queue" }]);
  assert.equal(marker("a")?.phase, "compacting");
  await guard.onTurnBefore({ id: "a", provider: "claude" });
  assert.equal(world.sent.length, 1);
  await guard.onTurnAfter({ id: "a", provider: "claude" }, null);
  assert.equal(marker("a")?.phase, "paused");
});

test("a plugin restart picks up the pause from the agents' markers", async () => {
  const resetsAt = new Date(START + 30 * MIN).toISOString();
  const { guard, ports, settings } = setup({}, [
    { id: "a", provider: "claude", status: "idle", metadata: { [MARKER_KEY]: { windowId: "five_hour", resetsAt, phase: "paused" } } },
  ]);
  await guard.configure(settings);
  await guard.connect(ports);
  assert.equal(guard.status().pause?.resetsAt, resetsAt);
  assert.equal(guard.status().pausedAgents, 1);
});

test("a stale reading warns instead of pausing", async () => {
  const { guard, ports, world, clock, settings } = setup({ thresholdMode: "fixed", fixedThresholdPct: 90 });
  await guard.configure(settings);
  await guard.connect(ports);
  clock.now = START + 20 * MIN;
  world.usage = new Map([["Claude", reading(START, 99, START + 120 * MIN)]]);
  await guard.tick();
  assert.equal(world.sent.length, 0);
  assert.deepEqual(world.notes, ["Claude usage unknown"]);
});

test("the guard polls Paseo's cache while agents run and no reading came for 5 minutes", async () => {
  const { guard, ports, world, settings } = setup({ thresholdMode: "fixed", fixedThresholdPct: 90 });
  await guard.configure(settings);
  await guard.connect(ports);
  world.usage = new Map([["Claude", reading(START, 95, START + 60 * MIN)]]);
  await guard.tick();
  assert.deepEqual(world.sent.map(({ agentId }) => agentId), ["a", "b"]);
});

test("switched off, the guard does nothing and clears its markers", async () => {
  const { guard, ports, world, settings, marker } = setup({ thresholdMode: "fixed", fixedThresholdPct: 90 });
  await guard.configure(settings);
  await guard.connect(ports);
  await guard.onReport("Claude", reading(START, 95, START + 60 * MIN));
  assert.equal(marker("a")?.phase, "stopping");
  await guard.configure({ ...settings, guardEnabled: false });
  assert.equal(marker("a"), null);
  world.sent = [];
  await guard.onTurnBefore({ id: "a", provider: "claude" });
  await guard.tick();
  assert.equal(world.sent.length, 0);
});

test("one agent that cannot be reached does not stop the pause or the restart of the others", async () => {
  const { guard, ports, world, clock, settings, marker, status } = setup({ thresholdMode: "fixed", fixedThresholdPct: 90 });
  const send = ports.send;
  ports.send = async (agentId, text, behavior) => {
    if (agentId === "a") throw new Error("agent gone");
    return send(agentId, text, behavior);
  };
  await guard.configure(settings);
  await guard.connect(ports);
  await guard.onReport("Claude", reading(START, 95, START + 60 * MIN));
  assert.deepEqual(world.sent.map(({ agentId }) => agentId), ["b"]);
  assert.equal(marker("b")?.phase, "stopping");
  status("a", "idle");
  status("b", "idle");
  world.sent = [];
  clock.now = START + 62 * MIN;
  await guard.tick();
  assert.deepEqual(world.sent.map(({ agentId }) => agentId), ["b"]);
  assert.equal(marker("a"), null);
});

test("a turn that ends with the window used up starts the pause, whatever it reported", async () => {
  const { guard, ports, world, settings, marker, status } = setup();
  await guard.configure(settings);
  await guard.connect(ports);
  // Adaptive, 99.6% with the run-out just after the reset: the reading alone would not pause.
  await guard.onReport("Claude", reading(START, 99.6, START + 30 * MIN));
  status("a", "idle");
  world.sent = [];
  await guard.onTurnAfter({ id: "a", provider: "claude" }, null);
  assert.equal(marker("a")?.phase, "paused");
  assert.equal(guard.status().pause?.windowId, "five_hour");
});

test("limit failures are told apart from billing and context errors", () => {
  assert.equal(isLimitFailure({ message: "You've hit your limit · resets 5pm (Europe/Madrid)" }), true);
  assert.equal(isLimitFailure({ message: "boom", code: "rate_limit_error" }), true);
  assert.equal(isLimitFailure({ message: "Prompt is too long", code: "context_length_exceeded" }), false);
  assert.equal(isLimitFailure({ message: "Your credit balance is too low", code: "rate_limit_error" }), false);
  assert.equal(isLimitFailure({ message: "Connection reset" }), false);
  assert.equal(isLimitFailure(null), false);
});

test("a turn started by the wrap-up message itself is not asked again", async () => {
  const { guard, ports, world, clock, settings } = setup({ thresholdMode: "fixed", fixedThresholdPct: 90 });
  await guard.configure(settings);
  await guard.connect(ports);
  await guard.onReport("Claude", reading(START, 95, START + 60 * MIN));
  world.sent = [];
  clock.now = START + MIN;
  await guard.onTurnBefore({ id: "a", provider: "claude" });
  assert.equal(world.sent.length, 0);
  clock.now = START + 5 * MIN;
  await guard.onTurnBefore({ id: "a", provider: "claude" });
  assert.deepEqual(world.sent.map(({ agentId }) => agentId), ["a"]);
});

test("a failed or empty poll keeps the last reading, and no reading at all warns", async () => {
  const { guard, ports, world, clock, settings } = setup({ thresholdMode: "fixed", fixedThresholdPct: 90 });
  await guard.configure(settings);
  await guard.connect(ports);
  await guard.tick();
  assert.deepEqual(world.notes, ["Claude usage unknown"]);
  await guard.onReport("Claude", reading(START, 50, START + 120 * MIN));
  clock.now = START + 6 * MIN;
  ports.readUsage = async () => {
    throw new Error("429");
  };
  await guard.tick();
  assert.equal(guard.status().windows[0]?.usedPct, 50);
  assert.equal(guard.status().note, null);
});
