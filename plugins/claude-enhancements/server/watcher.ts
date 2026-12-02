import { type AgentFacts, isOutsideWindow, skipBySnapshot, skipByTranscript } from "./decide.ts";
import type { TranscriptResult } from "./transcript.ts";

export interface CompactionSettings {
  compactEnabled: boolean;
  dryRun: boolean;
  thresholdTokens: number;
}

export interface WatcherDeps {
  /** Null when the settings cannot be used. */
  readSettings(): Promise<CompactionSettings | null>;
  listAgents(): Promise<AgentFacts[]>;
  /** A fresh snapshot, or null when the agent is gone. */
  refresh(id: string): Promise<AgentFacts | null>;
  send(id: string, text: string): Promise<void>;
  readTranscript(sessionId: string, now: number, whole: boolean): Promise<TranscriptResult>;
  log(line: string): void;
  now(): number;
}

export function createWatcher(deps: WatcherDeps) {
  /** When `/compact` was last sent, by agent. */
  const attempts = new Map<string, number>();
  /** The request a dry run last reported, by agent. Separate, so a dry run never blocks a real attempt. */
  const reported = new Map<string, number>();
  const logged = new Map<string, string>();
  let busy = false;
  let stopped = false;

  /** Logs once per agent until the message changes, so a window of minutes gives one line. */
  function logOnce(id: string, message: string) {
    if (logged.get(id) === message) return;
    logged.set(id, message);
    deps.log(`${id} ${message}`);
  }

  /** True when `/compact` was sent. */
  async function check(agent: AgentFacts, all: AgentFacts[], settings: CompactionSettings): Promise<boolean> {
    const skip = (reason: string) => {
      if (!isOutsideWindow(reason)) logOnce(agent.id, `skip: ${reason}`);
      return false;
    };
    if (skipBySnapshot(agent, all, settings.thresholdTokens)) return false;
    const sessionId = agent.runtimeInfo?.sessionId;
    if (!sessionId) return skip("no session ID");

    // The end of the transcript settles the age; tasks and crons can be older, so then read all of it.
    let transcript = await deps.readTranscript(sessionId, deps.now(), false);
    if (!transcript.ok) return skip(transcript.reason);
    const early = skipByTranscript(agent, transcript.facts, attempts.get(agent.id), deps.now());
    if (early) return skip(early);
    if (settings.dryRun && reported.get(agent.id) === transcript.facts.requestStartedAt) return false;
    transcript = await deps.readTranscript(sessionId, deps.now(), true);
    if (!transcript.ok) return skip(transcript.reason);
    const { facts } = transcript;

    // The refresh is the last wait before sending: `send` would interrupt a turn that began meanwhile.
    const fresh = await deps.refresh(agent.id);
    if (fresh === null || stopped) return false;
    const now = deps.now();
    const late =
      skipBySnapshot(fresh, all, settings.thresholdTokens) ??
      (fresh.lastUserMessageAt !== agent.lastUserMessageAt ? "new message" : null) ??
      skipByTranscript(fresh, facts, attempts.get(agent.id), now);
    if (late) return skip(late);

    const minutes = Math.round((now - facts.requestStartedAt) / 60_000);
    const size = `${fresh.lastUsage?.contextWindowUsedTokens} tokens, last request ${minutes} min ago`;
    logged.delete(agent.id);
    if (settings.dryRun) {
      reported.set(agent.id, facts.requestStartedAt);
      deps.log(`${agent.id} would compact: ${size}`);
      return false;
    }
    deps.log(`${agent.id} compacting: ${size}`);
    try {
      await deps.send(agent.id, "/compact");
    } finally {
      // The daemon stamps the message when the turn starts, which can take a while.
      attempts.set(agent.id, deps.now());
    }
    return true;
  }

  return {
    async tick() {
      if (busy || stopped) return;
      busy = true;
      try {
        const settings = await deps.readSettings();
        if (!settings?.compactEnabled) return;
        const all = await deps.listAgents();
        const ids = new Set(all.map((agent) => agent.id));
        for (const map of [attempts, reported, logged]) for (const id of map.keys()) if (!ids.has(id)) map.delete(id);
        for (const agent of all) {
          if (stopped) return;
          try {
            // Sending takes a while and makes `all` stale, so the rest waits for the next tick.
            if (await check(agent, all, settings)) return;
          } catch (error) {
            deps.log(`${agent.id} failed: ${String(error)}`);
          }
        }
      } catch (error) {
        deps.log(`check failed: ${String(error)}`);
      } finally {
        busy = false;
      }
    },
    stop() {
      stopped = true;
    },
  };
}
