import type { PluginServerContext } from "@getpaseo/plugin/server";
import { type AgentFacts, skipBySnapshot } from "./server/decide.ts";
import { readTranscript } from "./server/transcript.ts";
import { createWatcher } from "./server/watcher.ts";
import { settingsDefinition } from "./shared/settings.ts";

/** The Paseo API type, derived because a Git install does not resolve `@getpaseo/client`. */
type Paseo = Parameters<Parameters<PluginServerContext["addHook"]>[1]>[1]["paseo"];

const CHECK_INTERVAL = 60_000;

/** Counts of skip reasons. A threshold of 1 token shows whether the list carries context sizes. */
function summary(agents: AgentFacts[]): string {
  const counts = new Map<string, number>();
  for (const agent of agents) {
    const reason = skipBySnapshot(agent, 1) ?? "idle with a known context size";
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  return `${agents.length} agents; ${[...counts].map(([reason, count]) => `${reason}: ${count}`).join(", ")}`;
}

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(settingsDefinition);
  const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

  // The API handle comes only with hook events, so checks start after the first one.
  let paseo: Paseo | null = null;
  const keepHandle = async (_event: unknown, context: { paseo: Paseo }) => {
    paseo ??= context.paseo;
  };
  const removers = [server.addHook("agent.turn.before", keepHandle), server.addHook("agent.turn.after", keepHandle)];

  let announced = false;
  const watcher = createWatcher({
    async readSettings() {
      const state = await settings.read();
      return state.status === "ready" ? state.values : null;
    },
    async listAgents() {
      const agents: AgentFacts[] = [];
      let cursor: string | undefined;
      do {
        // Without the flag the list also hides ordinary agents in background workspaces.
        const page = await paseo!.agents.list({ includeBackground: true, page: { limit: 200, cursor } });
        agents.push(...page.entries.map((entry) => entry.agent));
        cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
      } while (cursor);
      if (!announced) log(`first check: ${summary(agents)}`);
      announced = true;
      return agents;
    },
    async refresh(id) {
      const agent = paseo!.agents.ref(id);
      await agent.refresh();
      return agent.current();
    },
    send: (id, text) => paseo!.agents.ref(id).send(text),
    readTranscript,
    log,
    now: Date.now,
  });
  const timer = setInterval(() => {
    if (paseo) void watcher.tick();
  }, CHECK_INTERVAL);

  // Registered only while the label is on: adding or removing this hook makes Paseo reopen every
  // session before its next prompt, which ends the crons and wake-ups of that session.
  let removeLabel: (() => void) | null = null;
  const applyLabel = (enabled: boolean) => {
    if (enabled === (removeLabel !== null)) return;
    log(`label ${enabled ? "on" : "off"}`);
    if (enabled) {
      removeLabel = server.addHook("agent.open.before", async ({ request }) => {
        if (request.provider !== "claude") return;
        return { ...request, env: { ...request.env, CLAUDE_CODE_ENTRYPOINT: "Paseo" } };
      });
    } else {
      removeLabel?.();
      removeLabel = null;
    }
  };
  let stopped = false;
  const apply = (state: Awaited<ReturnType<typeof settings.read>>) => {
    if (!stopped && state.status === "ready") applyLabel(state.values.labelEnabled);
  };
  const unsubscribe = settings.subscribe(apply);
  // A hook added while the plugin is still loading can be missed by the daemon, hence the delay.
  const start = setTimeout(() => {
    settings.read().then(apply, (error) => log(`settings unreadable: ${String(error)}`));
  }, 2_000);

  return () => {
    stopped = true;
    clearInterval(timer);
    clearTimeout(start);
    unsubscribe();
    watcher.stop();
    removeLabel?.();
    for (const remove of removers) remove();
  };
}
