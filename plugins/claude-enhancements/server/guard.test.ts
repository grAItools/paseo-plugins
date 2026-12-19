import assert from "node:assert/strict";
import { test } from "node:test";
import { settingsDefinition } from "../shared/settings.ts";
import { Guard, type GuardAgent, type GuardPorts, limitKind, MARKER_KEY, type Marker, readMarker, stopMessage } from "./guard.ts";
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
    polls: 0,
    slept: 0,
  };
  const ports: GuardPorts = {
    listAgents: async () => world.agents.map((agent) => ({ ...agent })),
    readUsage: async () => {
      world.polls++;
      return world.usage;
    },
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
  /** What Paseo's cache returns after the reset: a new 5-hour window, and the weekly one. */
  const afterReset = (weekly = 10) => {
    world.usage = new Map([["Claude", reading(clock.now, 1, clock.now + 5 * 60 * MIN, weekly)]]);
  };
  return { guard, ports, world, clock, settings, marker, status, afterReset };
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
  const { guard, ports, world, clock, settings, marker, status, afterReset } = setup({ thresholdMode: "fixed", fixedThresholdPct: 90 });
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
  afterReset();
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
  const { guard, ports, world, clock, settings, marker, status, afterReset } = setup({ thresholdMode: "fixed", fixedThresholdPct: 90 });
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
  afterReset();
  await guard.tick();
  assert.deepEqual(world.sent.map(({ agentId }) => agentId), ["b"]);
});

test("a nearly full weekly window blocks the restart; Resume now overrides it", async () => {
  const { guard, ports, world, clock, settings, status, marker, afterReset } = setup({ thresholdMode: "fixed", fixedThresholdPct: 90 });
  await guard.configure(settings);
  await guard.connect(ports);
  const resetsAt = START + 60 * MIN;
  await guard.onReport("Claude", reading(START, 95, resetsAt, 96));
  status("a", "idle");
  status("b", "idle");
  world.sent = [];
  clock.now = resetsAt + 2 * MIN;
  afterReset(96);
  await guard.tick();
  assert.equal(world.sent.length, 0);
  assert.ok(world.notes.includes("Claude agents not restarted"));
  assert.equal(guard.status().pausedAgents, 2);
  assert.equal(marker("a")?.phase, "held");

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
  // 90% with a long way to go is below the adaptive threshold (91.6% with the compaction reserve), so no pause yet.
  await guard.onReport("Claude", reading(START, 90, START + 200 * MIN));
  assert.equal(guard.status().pause, null);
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
  clock.now = START + 26 * MIN;
  world.usage = new Map([["Claude", reading(START, 99, START + 120 * MIN)]]);
  await guard.tick();
  assert.equal(world.sent.length, 0);
  assert.deepEqual(world.notes, ["Claude usage unknown"]);
});

test("a polled reading as old as Paseo's 15-minute cache, aged by the next poll, still pauses", async () => {
  const { guard, ports, world, clock, settings } = setup({ thresholdMode: "fixed", fixedThresholdPct: 90 });
  await guard.configure(settings);
  await guard.connect(ports);
  clock.now = START + 20 * MIN;
  world.usage = new Map([["Claude", reading(START, 95, START + 120 * MIN)]]);
  await guard.tick();
  assert.deepEqual(world.sent.map(({ agentId }) => agentId), ["a", "b"]);
  assert.deepEqual(world.notes, ["Claude agents paused"]);
});

test("adaptive: a polled reading dated 15 minutes back reserves for its age and pauses where a fresh one does not", async () => {
  // 90% of a 5-hour window that began 195 minutes ago burns about 0.46 %/min. Fresh, the threshold is
  // about 94.8%; dated 15 minutes back it is about 87.9%.
  const fresh = setup();
  await fresh.guard.configure(fresh.settings);
  await fresh.guard.connect(fresh.ports);
  fresh.clock.now = START + 15 * MIN;
  await fresh.guard.onReport("Claude", reading(fresh.clock.now, 90, START + 120 * MIN));
  await fresh.guard.tick();
  assert.equal(fresh.world.sent.length, 0);

  const polled = setup();
  await polled.guard.configure(polled.settings);
  await polled.guard.connect(polled.ports);
  polled.clock.now = START + 15 * MIN;
  polled.world.usage = new Map([["Claude", reading(START, 90, START + 120 * MIN)]]);
  await polled.guard.tick();
  assert.deepEqual(polled.world.sent.map(({ agentId }) => agentId), ["a", "b"]);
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
  const { guard, ports, world, clock, settings, marker, status, afterReset } = setup({ thresholdMode: "fixed", fixedThresholdPct: 90 });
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
  afterReset();
  await guard.tick();
  assert.deepEqual(world.sent.map(({ agentId }) => agentId), ["b"]);
  // Its restart failed: kept for "Resume now".
  assert.equal(marker("a")?.phase, "held");
  assert.equal(marker("b"), null);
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

test("limit failures are told apart from rate limits, billing and context errors", () => {
  assert.equal(limitKind({ message: "You've hit your limit · resets 5pm (Europe/Madrid)" }), "plan");
  assert.equal(limitKind({ message: "Claude AI usage limit reached|1765300000" }), "plan");
  assert.equal(limitKind({ message: "boom", code: "rate_limit_error" }), "rate");
  assert.equal(limitKind({ message: 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}' }), "rate");
  assert.equal(limitKind({ message: "Prompt is too long", code: "context_length_exceeded" }), null);
  assert.equal(limitKind({ message: "Your credit balance is too low", code: "rate_limit_error" }), null);
  assert.equal(limitKind({ message: "Connection reset" }), null);
  assert.equal(limitKind(null), null);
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

test("Resume now during a pause is not undone by the next reading; a used-up window still pauses", async () => {
  const { guard, ports, world, clock, settings, status } = setup({ thresholdMode: "fixed", fixedThresholdPct: 90 });
  await guard.configure(settings);
  await guard.connect(ports);
  const resetsAt = START + 120 * MIN;
  await guard.onReport("Claude", reading(START, 91, resetsAt));
  status("a", "idle");
  status("b", "idle");
  await guard.onTurnAfter({ id: "a", provider: "claude" }, null);
  await guard.onTurnAfter({ id: "b", provider: "claude" }, null);
  world.sent = [];
  assert.equal(await guard.resume().done, 2);
  assert.equal(guard.status().pause, null);
  status("a", "running");
  status("b", "running");
  world.sent = [];
  clock.now = START + 2 * MIN;
  await guard.onReport("Claude", reading(clock.now, 93, resetsAt));
  await guard.tick();
  assert.equal(world.sent.length, 0);
  assert.equal(guard.status().pause, null);

  // The window runs out anyway: the agent that hit it is paused, the other asked to wrap up.
  await guard.onReport("Claude", reading(clock.now, 99.7, resetsAt));
  status("a", "idle");
  await guard.onTurnAfter({ id: "a", provider: "claude" }, null);
  assert.equal(guard.status().pause?.windowId, "five_hour");
  assert.deepEqual(world.sent.map(({ agentId }) => agentId), ["b"]);
});

test("agents held after a pause without restart are not restarted at a later reset", async () => {
  const { guard, ports, world, clock, settings, status, marker, afterReset } = setup({
    thresholdMode: "fixed",
    fixedThresholdPct: 90,
    restartEnabled: false,
  });
  await guard.configure(settings);
  await guard.connect(ports);
  await guard.onReport("Claude", reading(START, 95, START + 60 * MIN));
  status("a", "idle");
  status("b", "idle");
  await guard.onTurnAfter({ id: "b", provider: "claude" }, null);
  clock.now = START + 62 * MIN;
  await guard.tick();
  assert.equal(marker("b")?.phase, "held");

  // Days later, restart is on, and another pause catches only "a".
  await guard.configure({ ...settings, restartEnabled: true });
  clock.now = START + 3 * 24 * 60 * MIN;
  const resetsAt = clock.now + 60 * MIN;
  status("a", "running");
  await guard.onReport("Claude", reading(clock.now, 95, resetsAt));
  status("a", "idle");
  await guard.onTurnAfter({ id: "a", provider: "claude" }, null);
  world.sent = [];
  clock.now = resetsAt + MIN;
  afterReset();
  await guard.tick();
  assert.deepEqual(world.sent.map(({ agentId }) => agentId), ["a"]);
  assert.equal(marker("b")?.phase, "held");
});

test("a pause whose reset passed while the plugin was down restarts its agents at the next tick", async () => {
  const resetsAt = new Date(START - 30 * MIN).toISOString();
  const { guard, ports, world, settings, marker, afterReset } = setup({}, [
    { id: "a", provider: "claude", status: "idle", metadata: { [MARKER_KEY]: { windowId: "five_hour", resetsAt, phase: "paused" } } },
    { id: "h", provider: "claude", status: "idle", metadata: { [MARKER_KEY]: { windowId: "five_hour", resetsAt, phase: "held" } } },
  ]);
  await guard.configure(settings);
  await guard.connect(ports);
  afterReset();
  await guard.tick();
  assert.deepEqual(world.sent.map(({ agentId }) => agentId), ["a"]);
  assert.equal(marker("a"), null);
  assert.equal(marker("h")?.phase, "held");
});

test("after a plugin restart the weekly window is read before the restart, and unknown usage waits", async () => {
  const resetsAt = new Date(START - 5 * MIN).toISOString();
  const { guard, ports, world, clock, settings, afterReset } = setup({}, [
    { id: "a", provider: "claude", status: "idle", metadata: { [MARKER_KEY]: { windowId: "five_hour", resetsAt, phase: "paused" } } },
  ]);
  await guard.configure(settings);
  await guard.connect(ports);
  // Paseo's cache has nothing yet: the restart waits and says so.
  await guard.tick();
  assert.equal(world.sent.length, 0);
  assert.deepEqual(world.notes, ["Claude agents not restarted yet"]);
  assert.ok(guard.status().pause);
  // The next poll says the weekly window is 97% full: blocked.
  clock.now = START + 5 * MIN;
  afterReset(97);
  await guard.tick();
  assert.equal(world.sent.length, 0);
  assert.ok(world.notes.includes("Claude agents not restarted"));
  assert.equal(world.polls, 2);
});

test("an agent waiting for a permission is steered only once the permission is answered", async () => {
  const { guard, ports, world, clock, settings, marker } = setup({ thresholdMode: "fixed", fixedThresholdPct: 90 });
  world.agents.find((agent) => agent.id === "b")!.awaitingPermission = true;
  await guard.configure(settings);
  await guard.connect(ports);
  await guard.onReport("Claude", reading(START, 95, START + 60 * MIN));
  assert.deepEqual(world.sent.map(({ agentId }) => agentId), ["a"]);
  assert.equal(marker("b")?.phase, "stopping");
  clock.now = START + MIN;
  await guard.tick();
  assert.deepEqual(world.sent.map(({ agentId }) => agentId), ["a"]);
  world.agents.find((agent) => agent.id === "b")!.awaitingPermission = false;
  clock.now = START + 2 * MIN;
  await guard.tick();
  assert.deepEqual(world.sent.map(({ agentId }) => agentId), ["a", "b"]);
});

test("a bare rate limit pauses only when a window is used up", async () => {
  const { guard, ports, world, settings, status } = setup();
  await guard.configure(settings);
  await guard.connect(ports);
  await guard.onReport("Claude", reading(START, 40, START + 200 * MIN, 91));
  status("a", "idle");
  await guard.onTurnAfter({ id: "a", provider: "claude" }, { message: "API Error: 429 rate_limit_error" });
  assert.equal(guard.status().pause, null);
  assert.equal(world.sent.length, 0);
  // The plan's own message, with the weekly window at 91%, does.
  await guard.onTurnAfter({ id: "a", provider: "claude" }, { message: "You've hit your limit · resets Monday" });
  assert.equal(guard.status().pause?.windowId, "weekly");
});

test("the agent whose turn just ended is not asked to wrap up, even if still listed as running", async () => {
  const { guard, ports, world, clock, settings, marker, status } = setup();
  await guard.configure(settings);
  await guard.connect(ports);
  // Read while nothing runs, so the reading alone pauses no one.
  status("a", "idle");
  status("b", "idle");
  await guard.onReport("Claude", reading(START, 99.7, START + 30 * MIN));
  assert.equal(guard.status().pause, null);
  status("a", "running");
  status("b", "running");
  clock.now = START + MIN;
  await guard.onTurnAfter({ id: "a", provider: "claude" }, null);
  assert.deepEqual(world.sent.map(({ agentId }) => agentId), ["b"]);
  assert.equal(marker("a")?.phase, "paused");
});

test("an agent resumed in the last minutes before the reset is not prompted again", async () => {
  const { guard, ports, world, clock, settings, marker, status, afterReset } = setup({ thresholdMode: "fixed", fixedThresholdPct: 90 });
  await guard.configure(settings);
  await guard.connect(ports);
  const resetsAt = START + 60 * MIN;
  await guard.onReport("Claude", reading(START, 95, resetsAt));
  status("a", "idle");
  status("b", "idle");
  await guard.onTurnAfter({ id: "a", provider: "claude" }, null);
  await guard.onTurnAfter({ id: "b", provider: "claude" }, null);
  clock.now = resetsAt - MIN;
  await guard.onTurnBefore({ id: "a", provider: "claude" });
  assert.equal(marker("a"), null);
  world.sent = [];
  clock.now = resetsAt + MIN;
  afterReset();
  await guard.tick();
  assert.deepEqual(world.sent.map(({ agentId }) => agentId), ["b"]);
});

test("with two logins, a login whose pushes stopped is refreshed by a poll before it goes stale", async () => {
  const { guard, ports, world, clock, settings } = setup({ thresholdMode: "fixed", fixedThresholdPct: 90 });
  await guard.configure(settings);
  await guard.connect(ports);
  await guard.onReport("Claude (one)", reading(START, 40, START + 200 * MIN));
  await guard.onReport("Claude (two)", reading(START, 30, START + 200 * MIN));
  world.usage = new Map([
    ["Claude (one)", reading(START + 6 * MIN, 41, START + 200 * MIN)],
    ["Claude (two)", reading(START + 6 * MIN, 31, START + 200 * MIN)],
  ]);
  clock.now = START + 6 * MIN;
  await guard.onReport("Claude (one)", reading(clock.now, 41, START + 200 * MIN));
  await guard.tick();
  assert.equal(world.polls, 1);
  clock.now = START + 16 * MIN;
  await guard.onReport("Claude (one)", reading(clock.now, 42, START + 200 * MIN));
  await guard.tick();
  assert.equal(guard.status().note, null);
});

test("Resume now with no pause active is not undone by the next tick", async () => {
  const resetsAt = new Date(START - 60 * MIN).toISOString();
  const { guard, ports, world, clock, settings, status } = setup({ thresholdMode: "fixed", fixedThresholdPct: 90 }, [
    { id: "a", provider: "claude", status: "idle", metadata: { [MARKER_KEY]: { windowId: "five_hour", resetsAt, phase: "held" } } },
  ]);
  await guard.configure(settings);
  await guard.connect(ports);
  await guard.onReport("Claude", reading(START, 20, START + 200 * MIN, 97.5));
  assert.equal(await guard.resume().done, 1);
  status("a", "running");
  world.sent = [];
  clock.now = START + MIN;
  await guard.onReport("Claude", reading(clock.now, 21, START + 200 * MIN, 97.6));
  await guard.tick();
  assert.equal(world.sent.length, 0);
  assert.equal(guard.status().pause, null);
});

/** Two idle Claude agents; "p" has background subagents (the 2026-12-11 overrun). */
function idleParents() {
  return [
    { id: "p", provider: "claude", status: "idle", metadata: {} },
    { id: "other", provider: "claude", status: "idle", metadata: {} },
  ];
}

const subagent = (id: string, parentAgentId: string, status: string, startedAt: number) =>
  ({ kind: "status", id, parentAgentId, status, startedAt }) as const;

test("the wrap-up message asks to stop background agents and workflows", () => {
  const text = stopMessage("five_hour", START, true);
  assert.match(text, /background agents, workflows and monitors/);
  assert.match(text, /TaskStop/);
});

test("an idle agent whose background subagents run counts as active: the pause comes, and it is asked to stop them", async () => {
  const { guard, ports, world, clock, settings, marker, status } = setup({ thresholdMode: "fixed", fixedThresholdPct: 90 }, idleParents());
  await guard.configure(settings);
  await guard.connect(ports);
  const resetsAt = START + 120 * MIN;
  guard.onSubagent(subagent("s1", "p", "running", START));
  await guard.tick();
  assert.equal(guard.status().runningSubagents, 1);
  assert.equal(guard.status().runningAgents, 0);

  // A reading pushed while only the subagent works: before, no running agent meant no pause.
  clock.now = START + MIN;
  await guard.onReport("Claude", reading(clock.now, 91, resetsAt));
  assert.deepEqual(
    world.sent.map(({ agentId, behavior }) => [agentId, behavior]),
    [["p", "queue"]],
  );
  assert.match(world.sent[0]!.text, /TaskStop/);
  assert.equal(marker("p")?.phase, "stopping");
  assert.equal(marker("other"), null);

  // The turn that message starts is not asked again, and ends paused.
  status("p", "running");
  await guard.onTurnBefore({ id: "p", provider: "claude" });
  assert.equal(world.sent.length, 1);
  status("p", "idle");
  await guard.onTurnAfter({ id: "p", provider: "claude" }, null);
  assert.equal(marker("p")?.phase, "paused");

  // Its subagent ends: no longer counted, and no second message.
  guard.onSubagent(subagent("s1", "p", "canceled", START));
  clock.now = START + 3 * MIN;
  await guard.tick();
  assert.equal(guard.status().runningSubagents, 0);
  assert.equal(world.sent.length, 1);
});

test("with the switch off, an idle agent with subagents is not messaged, but its subagents still count", async () => {
  const { guard, ports, world, clock, settings } = setup(
    { thresholdMode: "fixed", fixedThresholdPct: 90, stopIdleWithSubagents: false },
    idleParents(),
  );
  await guard.configure(settings);
  await guard.connect(ports);
  guard.onSubagent(subagent("s1", "p", "running", START));
  await guard.tick();
  clock.now = START + MIN;
  await guard.onReport("Claude", reading(clock.now, 91, START + 120 * MIN));
  assert.notEqual(guard.status().pause, null);
  assert.equal(world.sent.length, 0);
});

test("a subagent started while wrapping up gets its idle parent one more message, not one per tick", async () => {
  const { guard, ports, world, clock, settings, status } = setup({ thresholdMode: "fixed", fixedThresholdPct: 90 }, [
    { id: "p", provider: "claude", status: "running", metadata: {} },
  ]);
  await guard.configure(settings);
  await guard.connect(ports);
  const resetsAt = START + 120 * MIN;
  await guard.onReport("Claude", reading(START, 95, resetsAt));
  assert.deepEqual(world.sent.map(({ behavior }) => behavior), ["steer"]);

  // 24 s later the agent launches a background subagent anyway, then ends its turn.
  clock.now = START + 24_000;
  guard.onSubagent(subagent("late", "p", "running", clock.now));
  status("p", "idle");
  await guard.onTurnAfter({ id: "p", provider: "claude" }, null);

  clock.now = START + MIN;
  await guard.tick();
  assert.deepEqual(world.sent.map(({ behavior }) => behavior), ["steer", "queue"]);
  clock.now = START + 2 * MIN;
  await guard.tick();
  assert.equal(world.sent.length, 2);
  // Still running later: that was its follow-up, so no third message.
  for (let minute = 3; minute <= 15; minute++) {
    clock.now = START + minute * MIN;
    await guard.tick();
  }
  assert.equal(world.sent.length, 2);
});

test("subagents of a closed or missing parent, and silent ones, are dropped", async () => {
  const { guard, ports, clock, settings, status } = setup({}, idleParents());
  await guard.configure(settings);
  await guard.connect(ports);
  guard.onSubagent(subagent("s1", "p", "running", START));
  guard.onSubagent(subagent("s2", "gone", "running", START));
  guard.onSubagent(subagent("s3", "other", "running", START));
  await guard.tick();
  assert.equal(guard.status().runningSubagents, 2);
  status("p", "closed");
  await guard.tick();
  assert.equal(guard.status().runningSubagents, 1);
  // Timeline lines keep it alive past six hours of no status change.
  clock.now = START + 5 * 60 * MIN;
  guard.onSubagent({ kind: "seen", id: "s3", parentAgentId: "other" });
  clock.now = START + 7 * 60 * MIN;
  await guard.tick();
  assert.equal(guard.status().runningSubagents, 1);
  clock.now = START + 12 * 60 * MIN;
  await guard.tick();
  assert.equal(guard.status().runningSubagents, 0);
});

test("a timeline line after a subagent ended, or of one never announced, does not count it as running", async () => {
  const { guard, ports, settings } = setup({}, idleParents());
  await guard.configure(settings);
  await guard.connect(ports);
  guard.onSubagent(subagent("s1", "p", "running", START));
  guard.onSubagent(subagent("s1", "p", "completed", START));
  await guard.tick();
  guard.onSubagent({ kind: "seen", id: "s1", parentAgentId: "p" });
  guard.onSubagent({ kind: "seen", id: "unknown", parentAgentId: "p" });
  await guard.tick();
  assert.equal(guard.status().runningSubagents, 0);
});

test("usage that grows with nothing visible running pauses; with nothing to message, later turns are wrapped up", async () => {
  const { guard, ports, world, clock, settings } = setup({ thresholdMode: "fixed", fixedThresholdPct: 90 }, idleParents());
  await guard.configure(settings);
  await guard.connect(ports);
  const resetsAt = START + 120 * MIN;
  // The last turn ended at START; Paseo's cache, read after it, still grows.
  await guard.onTurnAfter({ id: "p", provider: "claude" }, null);
  clock.now = START + 5 * MIN;
  world.usage = new Map([["Claude", reading(clock.now, 90.5, resetsAt)]]);
  await guard.tick();
  assert.equal(guard.status().pause, null);
  clock.now = START + 10 * MIN;
  world.usage = new Map([["Claude", reading(clock.now, 92, resetsAt)]]);
  await guard.tick();
  assert.equal(world.polls, 2);
  assert.notEqual(guard.status().pause, null);
  assert.equal(world.sent.length, 0);

  await guard.onTurnBefore({ id: "other", provider: "claude" });
  assert.deepEqual(world.sent.map(({ agentId, behavior }) => [agentId, behavior]), [["other", "steer"]]);
});

test("with nothing running, usage is read for an hour after the last work, then no more", async () => {
  const { guard, ports, world, clock, settings } = setup({}, idleParents());
  await guard.configure(settings);
  await guard.connect(ports);
  await guard.onTurnAfter({ id: "p", provider: "claude" }, null);
  world.usage = new Map([["Claude", reading(START, 20, START + 200 * MIN)]]);
  for (let minute = 1; minute <= 90; minute++) {
    clock.now = START + minute * MIN;
    world.usage = new Map([["Claude", reading(clock.now, 20, START + 200 * MIN)]]);
    await guard.tick();
  }
  assert.equal(world.polls, 12);
});

test("an agent that ignores the request keeps its older subagents: one follow-up after 3 minutes, then no more", async () => {
  const { guard, ports, world, clock, settings, status, marker, afterReset } = setup(
    { thresholdMode: "fixed", fixedThresholdPct: 90 },
    [{ id: "p", provider: "claude", status: "running", metadata: {} }],
  );
  await guard.configure(settings);
  await guard.connect(ports);
  const resetsAt = START + 120 * MIN;
  guard.onSubagent(subagent("old", "p", "running", START - 10 * MIN));
  await guard.onReport("Claude", reading(START, 95, resetsAt));
  assert.deepEqual(world.sent.map(({ behavior }) => behavior), ["steer"]);
  status("p", "idle");
  await guard.onTurnAfter({ id: "p", provider: "claude" }, null);

  clock.now = START + 2 * MIN;
  await guard.tick();
  assert.equal(world.sent.length, 1);
  clock.now = START + 3 * MIN;
  await guard.tick();
  assert.deepEqual(world.sent.map(({ behavior }) => behavior), ["steer", "queue"]);
  for (let minute = 4; minute <= 20; minute++) {
    clock.now = START + minute * MIN;
    await guard.tick();
  }
  assert.equal(world.sent.length, 2);

  // After the reset the messaged agent is restarted like the others.
  guard.onSubagent(subagent("old", "p", "canceled", START));
  clock.now = resetsAt + MIN;
  afterReset();
  await guard.tick();
  assert.equal(world.sent.at(-1)?.behavior, "queue");
  assert.equal(world.sent.at(-1)?.text, settings.restartMessage);
  assert.equal(marker("p"), null);
});

test("the agent whose turn met the limit is not messaged for its subagents", async () => {
  const { guard, ports, world, clock, settings, status } = setup({}, [
    { id: "p", provider: "claude", status: "running", metadata: {} },
  ]);
  await guard.configure(settings);
  await guard.connect(ports);
  guard.onSubagent(subagent("s1", "p", "running", START));
  await guard.onReport("Claude", reading(START, 90, START + 200 * MIN));
  status("p", "idle");
  world.sent = [];
  await guard.onTurnAfter({ id: "p", provider: "claude" }, { message: "Claude AI usage limit reached|1765300000" });
  assert.notEqual(guard.status().pause, null);
  for (let minute = 1; minute <= 10; minute++) {
    clock.now = START + minute * MIN;
    await guard.tick();
  }
  assert.equal(world.sent.length, 0);
});

test("switched on late, the guard reads usage for an hour, so hidden work is still noticed", async () => {
  const { guard, ports, world, clock, settings } = setup({ thresholdMode: "fixed", fixedThresholdPct: 90 }, idleParents());
  await guard.connect(ports);
  clock.now = START + 3 * 60 * MIN;
  await guard.configure(settings);
  const resetsAt = clock.now + 120 * MIN;
  for (const [minute, pct] of [
    [5, 90.5],
    [10, 92],
  ] as const) {
    clock.now = START + 3 * 60 * MIN + minute * MIN;
    world.usage = new Map([["Claude", reading(clock.now, pct, resetsAt)]]);
    await guard.tick();
  }
  assert.equal(world.polls, 2);
  assert.notEqual(guard.status().pause, null);
});

test("after a pause ends, usage is read again for an hour", async () => {
  const { guard, ports, world, clock, settings, afterReset } = setup({ thresholdMode: "fixed", fixedThresholdPct: 90 }, idleParents());
  await guard.configure(settings);
  await guard.connect(ports);
  const resetsAt = START + 90 * MIN;
  // Hidden growth starts a pause with nobody to message.
  await guard.onTurnAfter({ id: "p", provider: "claude" }, null);
  for (const [minute, pct] of [
    [5, 90.5],
    [10, 92],
  ] as const) {
    clock.now = START + minute * MIN;
    world.usage = new Map([["Claude", reading(clock.now, pct, resetsAt)]]);
    await guard.tick();
  }
  assert.notEqual(guard.status().pause, null);
  clock.now = resetsAt + MIN;
  afterReset();
  await guard.tick();
  assert.equal(guard.status().pause, null);
  const polls = world.polls;
  clock.now = resetsAt + 10 * MIN;
  world.usage = new Map([["Claude", reading(clock.now, 3, resetsAt + 300 * MIN)]]);
  await guard.tick();
  assert.equal(world.polls, polls + 1);
});
