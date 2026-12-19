import type { GuardStatus } from "../shared/guard.ts";
import type { Settings } from "../shared/settings.ts";
import {
  addSample,
  burnRate,
  decide,
  fullest,
  type Reading,
  type Sample,
  STALE_MS,
  WINDOW_IDS,
  WINDOW_MS,
  type WindowId,
} from "./usage.ts";

/** Saved on each agent the guard paused, so a plugin restart still knows whom to resume. */
export const MARKER_KEY = "claudeEnhancements.pause";

export interface Marker {
  windowId: WindowId;
  /** ISO time of the reset the agent waits for. */
  resetsAt: string;
  /**
   * stopping: asked to wrap up; compacting: /compact sent; paused: its turn has ended; held: the
   * pause ended without a restart, so only "Resume now" or the agent's own next turn clears it.
   */
  phase: "stopping" | "compacting" | "paused" | "held";
}

export interface GuardAgent {
  id: string;
  provider: string;
  status: string;
  metadata: Record<string, unknown>;
  /** A permission request waits for the user; a steer now would deny it. */
  awaitingPermission?: boolean;
}

/** A Claude subagent as Paseo reports it: `status` from an upsert, or `seen` from a line of its timeline. */
export type SubagentUpdate =
  | { kind: "status"; id: string; parentAgentId: string; status: string; startedAt: number }
  | { kind: "seen"; id: string; parentAgentId: string }
  | { kind: "remove"; id: string };

/** What the guard needs from Paseo; index.server.ts adapts the SDK to it. */
export interface GuardPorts {
  /** Agents that are not archived. */
  listAgents(): Promise<GuardAgent[]>;
  /** Paseo's cached Claude usage, one reading per login. */
  readUsage(): Promise<Map<string, Reading>>;
  send(agentId: string, text: string, behavior: "steer" | "queue"): Promise<void>;
  setMarker(agentId: string, marker: Marker | null): Promise<void>;
}

export interface GuardOptions {
  log: (line: string) => void;
  notify: (title: string, body: string, key: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const MINUTE = 60_000;
/** A reading this old, while agents run or a restart is due, makes the guard ask Paseo's cache. */
const POLL_AFTER_MS = 5 * MINUTE;
/** The longest prompt cache Claude Code uses; a longer pause makes compaction worth it. */
const CACHE_TTL_MS = 60 * MINUTE;
const RESTART_SPACING_MS = 30_000;
/** How a failed Claude turn names the plan's usage limit. */
const PLAN_LIMIT_TEXT = /you(?:'|’)?ve (?:hit|reached) your .{0,20}limit|usage limit (?:has been )?(?:reached|exceeded)|usage_limit_(?:exceeded|reached)/i;
const PLAN_LIMIT_CODES = new Set(["usage_limit_reached", "usage_limit_exceeded"]);
/** An API rate limit (a 429 after Claude Code's retries): it may be the plan's limit, or a passing one. */
const RATE_LIMIT_TEXT = /rate_limit_(?:error|exceeded)/i;
const RATE_LIMIT_CODES = new Set(["rate_limit", "rate_limit_error", "rate_limit_exceeded"]);
/** Billing and context errors are no renewable limit, whatever code they come with. */
const NOT_A_LIMIT = /insufficient[_ ]quota|credit[_ ]balance|billing|context[_ ]length|prompt is too long/i;
/** A window this full when a turn ends means the limit ended it, whatever the turn reported. */
const EXHAUSTED_PCT = 99.5;
/** A turn that starts this soon after a wrap-up message was most likely started by that message. */
const RESTEER_AFTER_MS = 3 * MINUTE;
/** How long after the last visible Claude work the guard keeps reading usage with nothing running. */
const QUIET_POLL_MS = 60 * MINUTE;
/** Readings this long after the last visible work that still grow show work the guard cannot see. */
const HIDDEN_AFTER_MS = 2 * MINUTE;
/** A subagent that said nothing for this long is taken as gone: its end was missed. */
const SUBAGENT_STALE_MS = 6 * 60 * MINUTE;

interface Subagent {
  parentAgentId: string;
  running: boolean;
  startedAt: number;
  seenAt: number;
}

export interface TurnFailure {
  message: string;
  code?: string;
}

export function limitKind(failure: TurnFailure | null): "plan" | "rate" | null {
  if (!failure) return null;
  if (NOT_A_LIMIT.test(`${failure.code ?? ""} ${failure.message}`)) return null;
  const code = failure.code?.toLowerCase() ?? "";
  if (PLAN_LIMIT_CODES.has(code) || PLAN_LIMIT_TEXT.test(failure.message)) return "plan";
  if (RATE_LIMIT_CODES.has(code) || RATE_LIMIT_TEXT.test(failure.message)) return "rate";
  return null;
}

/** Paseo's Claude provider, bare or with its model ("claude/claude-opus-5-5"). */
export function isClaude(provider: string): boolean {
  return provider === "claude" || provider.startsWith("claude/");
}

export function readMarker(metadata: Record<string, unknown> | null | undefined): Marker | null {
  const value = metadata?.[MARKER_KEY];
  if (!value || typeof value !== "object") return null;
  const { windowId, resetsAt, phase } = value as Record<string, unknown>;
  if ((windowId !== "five_hour" && windowId !== "weekly") || typeof resetsAt !== "string") return null;
  if (phase !== "stopping" && phase !== "compacting" && phase !== "paused" && phase !== "held") return null;
  return { windowId, resetsAt, phase };
}

export function stopMessage(windowId: WindowId, resetsAt: number, restart: boolean): string {
  const window = windowId === "five_hour" ? "5-hour" : "weekly";
  return (
    `The Claude ${window} usage limit is close; it resets at ${new Date(resetsAt).toISOString()}. ` +
    "Stop the background agents, workflows and monitors you started (TaskStop), and start no new ones: " +
    "they keep using the limit after your turn ends. Note what you stopped, so it can be started again later. " +
    "Finish the step you are on, leave the work in a state you can resume from, and end your turn. " +
    "Do not start new work." +
    (restart ? " You will be resumed after the reset." : "")
  );
}

export class Guard {
  private ports: GuardPorts | null = null;
  private settings: Settings | null = null;
  private readings = new Map<string, Reading>();
  private lastPollAt = 0;
  private history: Record<WindowId, Sample[]> = { five_hour: [], weekly: [] };
  private historyResetsAt: Record<WindowId, number | null> = { five_hour: null, weekly: null };
  private pause: { windowId: WindowId; resetsAt: number; since: number } | null = null;
  /** The agents the guard paused, mirrored in their metadata. */
  private marked = new Map<string, Marker>();
  /** Turns the guard started itself (restart, /compact), which it must not ask to wrap up. */
  private ownTurns = new Set<string>();
  /** When each agent last got the wrap-up message. */
  private steeredAt = new Map<string, number>();
  /** Idle agents sent the one follow-up wrap-up message of this pause for subagents still running. */
  private followedUp = new Set<string>();
  /** The agent whose turn met the limit and started this pause: messages would only meet it again. */
  private limited: string | null = null;
  /** Running agents marked for the pause but not yet steered, because a permission request waits. */
  private deferred = new Set<string>();
  /** Windows the user resumed by hand: no new pause for them until that reset (in memory only). */
  private resumed = new Map<WindowId, number>();
  /** Claude subagents by id, from Paseo's subagent updates. */
  private subagents = new Map<string, Subagent>();
  /** When a Claude turn or subagent was last seen working. */
  private lastActiveAt: number;
  /** When usage last grew with nothing visible running. */
  private hiddenAt = 0;
  private stopped = false;
  private runningAgents = 0;
  private runningSubagents = 0;
  /** Running agents plus running subagents, as decide() counts them. */
  private activeCount = 0;
  private countedAt = 0;
  private note: string | null = null;
  private lastWarnAt = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  private readonly options: GuardOptions;

  constructor(options: GuardOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    // Subagents that ran before a plugin start are unknown: read usage for a while to notice them.
    this.lastActiveAt = this.now();
  }

  get enabled(): boolean {
    return this.settings?.guardEnabled === true;
  }

  /** One agent's step; its failure is logged and does not stop the others. */
  private async attempt(what: string, step: () => Promise<void>): Promise<boolean> {
    try {
      await step();
      return true;
    } catch (error) {
      this.options.log(`${what} failed: ${String(error)}`);
      return false;
    }
  }

  /** Runs guard work one piece at a time, so a pause and a restart never interleave. */
  private run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.then(work, work);
    this.chain = next.catch((error) => this.options.log(`guard error: ${String(error)}`));
    return next;
  }

  configure(settings: Settings): Promise<void> {
    const was = this.enabled;
    this.settings = settings;
    if (was === this.enabled) return Promise.resolve();
    this.options.log(`guard ${this.enabled ? "on" : "off"}`);
    // Subagents that started while it was off are unknown: read usage for a while to notice them.
    if (this.enabled) this.lastActiveAt = this.now();
    if (this.enabled) return this.run(() => this.restore());
    return this.run(() => this.forget());
  }

  /** The first Paseo client a hook or a call hands over; the guard keeps it. */
  connect(ports: GuardPorts): Promise<void> {
    if (this.ports) return Promise.resolve();
    this.ports = ports;
    this.options.log("guard connected");
    return this.enabled ? this.run(() => this.restore()) : Promise.resolve();
  }

  get connected(): boolean {
    return this.ports !== null;
  }

  /** The plugin stops: a restart in progress ends, and the markers left pick it up at the next start. */
  dispose(): void {
    this.stopped = true;
  }

  /** Rebuilds the pause from the agents' markers after a plugin start or a switch-on. */
  private async restore(): Promise<void> {
    if (!this.ports) return;
    this.marked.clear();
    this.deferred.clear();
    let latest: Marker | null = null;
    for (const agent of await this.ports.listAgents()) {
      const marker = readMarker(agent.metadata);
      if (!marker) continue;
      this.marked.set(agent.id, marker);
      if (marker.phase === "held") continue;
      if (!latest || Date.parse(marker.resetsAt) > Date.parse(latest.resetsAt)) latest = marker;
    }
    // A pause whose reset passed while the plugin was down is due: the next tick lifts it.
    // Held markers wait for "Resume now".
    if (latest) {
      this.pause = { windowId: latest.windowId, resetsAt: Date.parse(latest.resetsAt), since: this.now() };
      this.options.log(`guard restored a pause of ${this.marked.size} agents until ${latest.resetsAt}`);
    }
  }

  /** Switched off: no pause, and no marker left to restart from later. */
  private async forget(): Promise<void> {
    this.pause = null;
    this.deferred.clear();
    this.resumed.clear();
    // Updates stop while the guard is off, so what is known now would go stale.
    this.subagents.clear();
    const ids = [...this.marked.keys()];
    this.marked.clear();
    for (const id of ids) await this.attempt(`clearing ${id}`, async () => this.ports?.setMarker(id, null));
  }

  /** A report Paseo pushed, from a running Claude agent's rate-limit event (once per query). */
  onReport(key: string, reading: Reading | null): Promise<void> {
    if (!reading) return Promise.resolve();
    if (!this.readings.has(key)) {
      const fiveHour = reading.windows.five_hour;
      // The key names the login's account, so it stays out of the log.
      this.options.log(`first Claude usage reading${fiveHour ? `: 5-hour window at ${fiveHour.usedPct}%` : ""}`);
    }
    this.readings.set(key, reading);
    this.accept();
    return this.enabled ? this.run(() => this.evaluate()) : Promise.resolve();
  }

  private accept(): void {
    const reading = this.reading();
    if (!reading) return;
    for (const id of WINDOW_IDS) {
      const window = reading.windows[id];
      if (!window) continue;
      this.history[id] = addSample(this.history[id], window.resetsAt, this.historyResetsAt[id], {
        at: reading.at,
        usedPct: window.usedPct,
      });
      this.historyResetsAt[id] = window.resetsAt;
    }
  }

  private reading(): Reading | null {
    return fullest([...this.readings.values()]);
  }

  /**
   * Asks Paseo's cache when the reading is 5 minutes old, at most every 5 minutes; the cache answers
   * with a reading up to 15 minutes old. A login whose pushes stopped ages the merged reading too, so
   * this also refreshes it. A failed or empty poll keeps the last reading, which ages until the guard
   * warns. A poll before `after` (a reset) does not count against the five minutes.
   */
  private async poll(after = -Infinity): Promise<void> {
    const now = this.now();
    const reading = this.reading();
    const recentPoll = this.lastPollAt >= after && now - this.lastPollAt < POLL_AFTER_MS;
    if ((reading && reading.at >= after && now - reading.at < POLL_AFTER_MS) || recentPoll) return;
    this.lastPollAt = now;
    let polled = new Map<string, Reading>();
    await this.attempt("reading usage", async () => {
      polled = await this.ports!.readUsage();
    });
    if (polled.size) {
      this.readings = polled;
      this.accept();
    }
  }

  /**
   * A Claude subagent started, ended or wrote to its timeline. Background subagents outlive their
   * parent's turn: the parent is idle while they use the limit.
   */
  onSubagent(update: SubagentUpdate): void {
    const now = this.now();
    if (update.kind === "remove") {
      this.subagents.delete(update.id);
      return;
    }
    const known = this.subagents.get(update.id);
    if (update.kind === "seen") {
      // Only refreshes a running one: a line after its end, or a replay, must not bring it back.
      // A subagent known only from such lines (one from before a plugin start) is left to hiddenWork().
      if (known?.running) known.seenAt = now;
    } else {
      const running = update.status === "running";
      if (running && !known) {
        this.options.log(`subagent ${update.id} of ${update.parentAgentId} started`);
      }
      this.subagents.set(update.id, {
        parentAgentId: update.parentAgentId,
        running,
        startedAt: known?.startedAt ?? update.startedAt,
        seenAt: now,
      });
    }
    if (this.subagents.get(update.id)?.running) this.lastActiveAt = now;
  }

  /** Once a minute from index.server.ts. */
  tick(): Promise<void> {
    if (!this.enabled || !this.ports) return Promise.resolve();
    return this.run(async () => {
      if (this.pause && this.now() >= this.pause.resetsAt + MINUTE) {
        await this.lift(false);
        return;
      }
      const active = await this.listActive();
      if (this.pausing()) {
        await this.stopDeferred(active.running);
        await this.stopNewSubagents(active.idleWithSubagents);
      }
      // With nothing running, usage is read for a while after the last work, not during a pause.
      const quiet = !this.pause && this.now() - Math.max(this.lastActiveAt, this.hiddenAt) < QUIET_POLL_MS;
      if (active.count > 0 || quiet) await this.poll();
      await this.evaluate(active.count);
    });
  }

  /**
   * The running Claude agents, and the idle ones whose background subagents still run. `count`, for
   * decide(), adds up running agents and running subagents, since each burns usage.
   */
  private async listActive(): Promise<{ running: GuardAgent[]; idleWithSubagents: GuardAgent[]; count: number }> {
    const now = this.now();
    const agents = (await this.ports!.listAgents()).filter((agent) => isClaude(agent.provider));
    const open = new Map(agents.filter((agent) => agent.status !== "closed").map((agent) => [agent.id, agent]));
    // A subagent that ended, or whose parent is gone or closed, or that was silent for hours, is dropped.
    const perParent = new Map<string, number>();
    for (const [id, subagent] of this.subagents) {
      if (!subagent.running || !open.has(subagent.parentAgentId) || now - subagent.seenAt > SUBAGENT_STALE_MS) {
        this.subagents.delete(id);
        continue;
      }
      perParent.set(subagent.parentAgentId, (perParent.get(subagent.parentAgentId) ?? 0) + 1);
    }
    const running = agents.filter((agent) => agent.status === "running");
    const idleWithSubagents = [...open.values()].filter((agent) => agent.status !== "running" && perParent.has(agent.id));
    const subagents = [...perParent.values()].reduce((sum, n) => sum + n, 0);
    this.runningAgents = running.length;
    this.runningSubagents = subagents;
    this.activeCount = running.length + subagents;
    this.countedAt = now;
    if (this.activeCount > 0) this.lastActiveAt = now;
    return { running, idleWithSubagents, count: this.activeCount };
  }

  /** The start of the newest running subagent of an agent, or -Infinity. */
  private newestSubagent(agentId: string): number {
    let newest = -Infinity;
    for (const subagent of this.subagents.values()) {
      if (subagent.parentAgentId === agentId && subagent.running) newest = Math.max(newest, subagent.startedAt);
    }
    return newest;
  }

  /**
   * Usage that grew by a percent or more between readings taken after the last visible work: a
   * subagent the guard did not hear of (one started before the plugin), or another Claude client.
   */
  private hiddenWork(): boolean {
    const since = this.lastActiveAt + HIDDEN_AFTER_MS;
    for (const id of WINDOW_IDS) {
      const samples = this.history[id].filter((sample) => sample.at >= since);
      if (samples.length >= 2 && samples[samples.length - 1]!.usedPct - samples[0]!.usedPct >= 1) {
        if (this.now() - this.hiddenAt > 30 * MINUTE) {
          this.options.log(`${id} usage grows with no Claude agent or subagent seen running`);
        }
        this.hiddenAt = this.now();
        return true;
      }
    }
    return false;
  }

  /** Steers the agents whose permission request is now answered; those whose turn ended need nothing. */
  private async stopDeferred(running: GuardAgent[]): Promise<void> {
    if (!this.deferred.size) return;
    const byId = new Map(running.map((agent) => [agent.id, agent]));
    for (const id of [...this.deferred]) {
      const agent = byId.get(id);
      if (agent?.awaitingPermission) continue;
      this.deferred.delete(id);
      if (agent) await this.attempt(`stopping ${id}`, () => this.stop(id));
    }
  }

  private async evaluate(active?: number): Promise<void> {
    if (!this.enabled || !this.ports || this.pause) return;
    // Pushed readings come once per query of every agent; a count up to 30 s old does for them.
    let count = active ?? (this.now() - this.countedAt < 30_000 ? this.activeCount : (await this.listActive()).count);
    const reading = this.reading();
    const now = this.now();
    const age = reading ? now - reading.at : Infinity;
    if (!reading || age > STALE_MS) {
      this.note = reading ? `The Claude usage reading is ${Math.round(age / MINUTE)} minutes old` : "No Claude usage reading";
      if (count > 0 && now - this.lastWarnAt > 30 * MINUTE) {
        this.lastWarnAt = now;
        this.options.notify("Claude usage unknown", `${this.note}; agents are not paused on it.`, "usage-stale");
      }
      return;
    }
    this.note = null;
    // Work the guard cannot see still uses the limit: pause for it as for one agent.
    if (count === 0 && this.hiddenWork()) count = 1;
    for (const id of WINDOW_IDS) {
      const window = reading.windows[id];
      if (!window || window.resetsAt <= now) continue;
      // Resumed by hand: the user chose to go on until this reset.
      if (Math.abs((this.resumed.get(id) ?? -Infinity) - window.resetsAt) <= MINUTE) continue;
      const rate = burnRate(this.history[id], window, WINDOW_MS[id], now);
      const decision = decide(window, rate, age, count, this.threshold(), now);
      if (decision.pause) {
        this.options.log(
          `pause: ${id} at ${window.usedPct}% (threshold ${decision.thresholdPct}%, ${rate.toFixed(2)}%/min, ${count} running)`,
        );
        await this.begin(id, window.resetsAt, window.usedPct);
        return;
      }
    }
  }

  private threshold() {
    const settings = this.settings;
    return settings?.thresholdMode === "fixed"
      ? ({ mode: "fixed", pct: settings.fixedThresholdPct } as const)
      : ({ mode: "adaptive" } as const);
  }

  /**
   * Asks every running Claude agent to wrap up. Idle agents are left alone, since a message would
   * start a turn, except those whose background subagents still run (`stopIdleWithSubagents`): their
   * turn costs less than the subagents. An agent waiting for a permission is marked now and steered
   * once it is answered, because a steer denies the pending request. `except` is an agent whose turn
   * just ended.
   */
  private async begin(windowId: WindowId, resetsAt: number, usedPct: number, except?: string): Promise<void> {
    const active = await this.listActive();
    const agents = active.running.filter((agent) => agent.id !== except);
    this.pause = { windowId, resetsAt, since: this.now() };
    this.followedUp.clear();
    this.limited = except ?? null;
    for (const agent of agents) {
      if (agent.awaitingPermission) {
        await this.attempt(`marking ${agent.id}`, () => this.mark(agent.id, "stopping"));
        this.deferred.add(agent.id);
        this.options.log(`${agent.id} waits for a permission; asked to wrap up once it is answered`);
      } else await this.attempt(`stopping ${agent.id}`, () => this.stop(agent.id));
    }
    let idle = 0;
    if (this.settings!.stopIdleWithSubagents) {
      for (const agent of active.idleWithSubagents) {
        if (agent.id !== except && (await this.attempt(`stopping ${agent.id}`, () => this.stop(agent.id, "queue")))) idle++;
      }
    }
    const when = new Date(resetsAt).toISOString();
    const usage = `${windowId === "five_hour" ? "5-hour" : "Weekly"} usage at ${usedPct}%`;
    const body =
      agents.length + idle > 0
        ? `${usage}: ${agents.length} running agents${idle ? ` and ${idle} idle agents with background subagents` : ""} asked to wrap up until ${when}.`
        : active.count > 0
          ? `${usage}: ${active.count} background subagents of idle agents run, which are not messaged (switched off); turns that start are asked to wrap up until ${when}.`
          : `${usage} and growing with no Claude agent seen working: turns that start are asked to wrap up until ${when}.`;
    this.options.notify("Claude agents paused", body, `pause-${resetsAt}`);
  }

  /**
   * During the pause, an idle agent whose subagents still run gets the message again: at once for a
   * subagent started after its last wrap-up message (one it started while wrapping up, say), and
   * once per pause, three minutes after that message, for older ones it did not stop. Not near the
   * reset, as for new turns.
   */
  private async stopNewSubagents(idle: GuardAgent[]): Promise<void> {
    if (!this.settings!.stopIdleWithSubagents || this.pause!.resetsAt - this.now() <= 2 * MINUTE) return;
    for (const agent of idle) {
      if (agent.id === this.limited) continue;
      const steeredAt = this.steeredAt.get(agent.id) ?? -Infinity;
      const newer = this.newestSubagent(agent.id) > steeredAt;
      const ignored = !this.followedUp.has(agent.id) && this.now() - steeredAt >= RESTEER_AFTER_MS;
      if (!newer && !ignored) continue;
      // Either way this is the follow-up: subagents it then leaves running get no third message.
      this.followedUp.add(agent.id);
      await this.attempt(`stopping ${agent.id}`, () => this.stop(agent.id, "queue"));
    }
  }

  /** Sends the wrap-up message: a steer into a running turn, or queued to an idle agent, starting a turn. */
  private async stop(agentId: string, behavior: "steer" | "queue" = "steer"): Promise<void> {
    const pause = this.pause!;
    this.deferred.delete(agentId);
    // A follow-up to an agent already paused keeps its phase, so its turn does not bring a second /compact.
    const phase = this.marked.get(agentId)?.phase;
    if (!(behavior === "queue" && (phase === "paused" || phase === "compacting"))) await this.mark(agentId, "stopping");
    this.steeredAt.set(agentId, this.now());
    await this.ports!.send(agentId, stopMessage(pause.windowId, pause.resetsAt, this.settings!.restartEnabled), behavior);
    this.options.log(
      behavior === "steer" ? `asked ${agentId} to wrap up` : `asked idle ${agentId} to stop its background subagents`,
    );
  }

  private async mark(agentId: string, phase: Marker["phase"]): Promise<void> {
    const pause = this.pause!;
    await this.setMarker(agentId, { windowId: pause.windowId, resetsAt: new Date(pause.resetsAt).toISOString(), phase });
  }

  private async setMarker(agentId: string, marker: Marker | null): Promise<void> {
    if (marker) this.marked.set(agentId, marker);
    else this.marked.delete(agentId);
    await this.ports!.setMarker(agentId, marker);
  }

  private pausing(): boolean {
    return this.pause !== null && this.now() < this.pause.resetsAt;
  }

  onTurnBefore(agent: { id: string; provider: string }): Promise<void> {
    if (!this.enabled || !isClaude(agent.provider)) return Promise.resolve();
    this.lastActiveAt = this.now();
    return this.run(async () => {
      if (this.ownTurns.delete(agent.id)) return;
      // A steer that reached an agent just after its turn ended starts this turn; it already
      // carries the message, and the agent stays marked.
      const recent = this.now() - (this.steeredAt.get(agent.id) ?? 0) < RESTEER_AFTER_MS;
      if (this.pausing() && recent && this.marked.has(agent.id)) return;
      // Near the reset a new turn is likely a resume (Usage Auto Resume sends one at the reset).
      const steering = this.pausing() && this.pause!.resetsAt - this.now() > 2 * MINUTE && this.settings!.steerNewTurns;
      if (steering && this.ports) await this.stop(agent.id);
      else if (this.marked.has(agent.id) && this.ports) {
        // Someone resumed it; the restart must not send a second prompt.
        this.deferred.delete(agent.id);
        await this.setMarker(agent.id, null);
      }
    });
  }

  onTurnAfter(agent: { id: string; provider: string }, failure: TurnFailure | null): Promise<void> {
    if (!this.enabled || !isClaude(agent.provider)) return Promise.resolve();
    this.lastActiveAt = this.now();
    return this.run(async () => {
      if (!this.ports) return;
      this.deferred.delete(agent.id);
      const marker = this.marked.get(agent.id);
      // Claude often reports a limit as the closing text of a completed turn, so a window that is
      // used up counts as much as a limit error.
      const reading = this.reading();
      const current = WINDOW_IDS.flatMap((id) => {
        const window = reading?.windows[id];
        return window && window.resetsAt > this.now() ? [{ id, window }] : [];
      }).sort((a, b) => b.window.usedPct - a.window.usedPct);
      const exhausted = current.find(({ window }) => window.usedPct >= EXHAUSTED_PCT);
      const kind = limitKind(failure);
      // A bare 429 may pass: it counts only with a window used up.
      const limitHit = kind === "plan" || exhausted !== undefined;
      // The limit came before the guard paused: pause the others for the window that ran out. A
      // bare 429 may pass, so it counts only with a window used up; the plan's own message also
      // counts with a window at 90% or more (the reading may lag).
      const ranOut = exhausted ?? (kind === "plan" ? current.find(({ window }) => window.usedPct >= 90) : undefined);
      if (!this.pausing() && limitHit) {
        if (!ranOut) {
          this.options.log(`${agent.id} hit a ${kind ?? "usage"} limit, but no usage reading says a window ran out`);
          return;
        }
        await this.begin(ranOut.id, ranOut.window.resetsAt, ranOut.window.usedPct, agent.id);
      }
      if (!this.pausing() || (!marker && !limitHit)) return;
      const pause = this.pause!;
      if (
        this.settings!.compactBeforePause &&
        marker?.phase === "stopping" &&
        !limitHit &&
        pause.resetsAt - this.now() > CACHE_TTL_MS
      ) {
        await this.mark(agent.id, "compacting");
        this.ownTurns.add(agent.id);
        if (await this.attempt(`compacting ${agent.id}`, () => this.ports!.send(agent.id, "/compact", "queue"))) {
          this.options.log(`compacting ${agent.id} before the pause`);
          return;
        }
        this.ownTurns.delete(agent.id);
      }
      await this.mark(agent.id, "paused");
      this.options.log(`${agent.id} paused`);
    });
  }

  /**
   * Ends the pause and restarts its agents when the settings say so. `force` ("Resume now") restarts
   * every marked agent, held ones too, and keeps the guard from pausing again until that reset.
   */
  private async lift(force: boolean): Promise<number> {
    const pause = this.pause;
    if (!this.ports) return 0;
    if (force) this.keepGoing(pause);
    let blockedAt: number | null = null;
    if (!force && this.settings!.restartEnabled && pause?.windowId !== "weekly") {
      // All agents are paused, so no reading was pushed lately; ask Paseo's cache.
      await this.poll(pause?.resetsAt);
      const reading = this.reading();
      if (!reading || this.now() - reading.at > STALE_MS) {
        // The weekly window decides the restart; without a reading it waits, and the tick retries.
        this.note = "Paused agents wait for a Claude usage reading before the restart";
        if (this.now() - this.lastWarnAt > 30 * MINUTE) {
          this.lastWarnAt = this.now();
          this.options.notify("Claude agents not restarted yet", `${this.note}.`, "restart-unknown");
        }
        return 0;
      }
      const weekly = reading.windows.weekly;
      if (weekly && weekly.resetsAt > this.now() && weekly.usedPct >= this.settings!.weeklyRestartBlockPct) {
        blockedAt = weekly.usedPct;
      }
    }
    this.pause = null;
    this.note = null;
    this.deferred.clear();
    this.followedUp.clear();
    this.limited = null;
    // A new window: watch it for an hour, as after a start, for work that went on through the pause.
    this.lastActiveAt = this.now();
    const due = [...this.marked].filter(([, marker]) => force || marker.phase !== "held");
    if (!force && (!this.settings!.restartEnabled || blockedAt !== null)) {
      if (blockedAt !== null) {
        this.options.notify(
          "Claude agents not restarted",
          `Weekly usage is at ${blockedAt}%; ${due.length} paused agents wait for you.`,
          "restart-blocked",
        );
      }
      // Held, for "Resume now": a later reset does not restart them; an agent's next turn clears its own.
      for (const [id, marker] of due) {
        await this.attempt(`holding ${id}`, () => this.setMarker(id, { ...marker, phase: "held" }));
      }
      this.options.log(`pause over; ${blockedAt !== null ? "weekly window too full, " : ""}no restart`);
      return 0;
    }
    const agents = new Map((await this.ports.listAgents()).map((agent) => [agent.id, agent]));
    let restarted = 0;
    for (const [id, marker] of due) {
      if (this.stopped) break;
      const agent = agents.get(id);
      if (!agent || !["idle", "error", "closed"].includes(agent.status)) {
        // Gone, or running again: nothing to restart.
        await this.attempt(`clearing ${id}`, () => this.setMarker(id, null));
        continue;
      }
      if (restarted > 0) await this.sleep(RESTART_SPACING_MS);
      if (this.stopped) break;
      this.ownTurns.add(id);
      if (await this.attempt(`restarting ${id}`, () => this.ports!.send(id, this.settings!.restartMessage, "queue"))) {
        restarted++;
        this.options.log(`restarted ${id}`);
        await this.attempt(`clearing ${id}`, () => this.setMarker(id, null));
      } else {
        // Kept, held, for "Resume now".
        this.ownTurns.delete(id);
        await this.attempt(`holding ${id}`, () => this.setMarker(id, { ...marker, phase: "held" }));
      }
    }
    if (restarted) this.options.notify("Claude agents restarted", `${restarted} paused agents resumed.`, "restart");
    return restarted;
  }

  /**
   * "Resume now": no new pause before the reset for the paused window, nor for any window already
   * over its threshold, which would otherwise pause again at the next reading.
   */
  private keepGoing(pause: { windowId: WindowId; resetsAt: number } | null): void {
    const now = this.now();
    if (pause && now < pause.resetsAt) this.resumed.set(pause.windowId, pause.resetsAt);
    const reading = this.reading();
    if (!reading) return;
    for (const id of WINDOW_IDS) {
      const window = reading.windows[id];
      if (!window || window.resetsAt <= now) continue;
      const rate = burnRate(this.history[id], window, WINDOW_MS[id], now);
      // Counted with the agents about to restart, whose margin applies once they run.
      const agents = Math.max(1, this.activeCount + this.marked.size);
      const decision = decide(window, rate, now - reading.at, agents, this.threshold(), now);
      if (window.usedPct >= decision.thresholdPct) this.resumed.set(id, window.resetsAt);
    }
  }

  /** Starts the restart and returns how many agents it covers; the 30 s spacing runs on in the background. */
  resume(): { agents: number; done: Promise<number> } {
    const agents = this.marked.size;
    return { agents, done: this.run(() => this.lift(true)) };
  }

  status(): GuardStatus {
    const now = this.now();
    const reading = this.reading();
    const count = this.activeCount;
    const windows = WINDOW_IDS.flatMap((id) => {
      const window = reading?.windows[id];
      // A window past its reset has started again; its old numbers would mislead.
      if (!window || !reading || window.resetsAt <= now) return [];
      const rate = burnRate(this.history[id], window, WINDOW_MS[id], now);
      const decision = decide(window, rate, now - reading.at, Math.max(1, count), this.threshold(), now);
      return [
        {
          id,
          usedPct: window.usedPct,
          resetsAt: new Date(window.resetsAt).toISOString(),
          thresholdPct: decision.thresholdPct,
          compactionPct: decision.compactionPct,
          ratePctPerMin: Math.round(rate * 100) / 100,
          runsOutAt: decision.runsOutAt === null ? null : new Date(decision.runsOutAt).toISOString(),
        },
      ];
    });
    return {
      enabled: this.enabled,
      connected: this.connected,
      readingAt: reading ? new Date(reading.at).toISOString() : null,
      runningAgents: this.runningAgents,
      runningSubagents: this.runningSubagents,
      windows,
      pause: this.pause
        ? {
            windowId: this.pause.windowId,
            resetsAt: new Date(this.pause.resetsAt).toISOString(),
            since: new Date(this.pause.since).toISOString(),
          }
        : null,
      pausedAgents: this.marked.size,
      note: this.note,
    };
  }
}
