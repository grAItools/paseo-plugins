import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { Guard } from "./server/guard.ts";
import { labelRequest } from "./server/label.ts";
import { observeClaudeUsage, observeSubagents, paseoPorts } from "./server/paseo-ports.ts";
import { guardConnectRpc, guardResumeRpc, guardStatusRpc } from "./shared/guard.ts";
import { settingsDefinition } from "./shared/settings.ts";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(settingsDefinition);
  const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

  // Registered only while the label is on: adding or removing this hook makes Paseo reopen every
  // session before its next prompt, which ends the crons and wake-ups of that session.
  let removeLabel: (() => void) | null = null;
  const applyLabel = (enabled: boolean) => {
    if (enabled === (removeLabel !== null)) return;
    log(`label ${enabled ? "on" : "off"}`);
    if (enabled) {
      removeLabel = server.addHook("agent.open.before", async ({ request }) => labelRequest(request));
    } else {
      removeLabel?.();
      removeLabel = null;
    }
  };

  // The usage guard. Its turn hooks do not reopen sessions; only agent.open.before does.
  const guard = new Guard({
    log,
    notify: (title, body, key) => {
      void server.notifications.send({ title, body, key }).catch((error) => log(`notification failed: ${String(error)}`));
    },
  });
  let client: PluginHandlerContext["paseo"] | null = null;
  let releaseUsage: (() => void) | null = null;
  let stopped = false;
  // Usage and subagent events only while the guard is on: with a listener, Paseo does more work per event.
  const syncUsage = () => {
    if (stopped || !client || guard.enabled === (releaseUsage !== null)) return;
    if (guard.enabled) {
      const usage = observeClaudeUsage(
        client,
        (key, reading) => void guard.onReport(key, reading),
        (error) => log(`usage events failed: ${String(error)}`),
      );
      const subagents = observeSubagents(
        client,
        (update) => guard.onSubagent(update),
        (error) => log(`subagent events failed: ${String(error)}`),
      );
      releaseUsage = () => {
        usage();
        subagents();
      };
    } else {
      releaseUsage?.();
      releaseUsage = null;
    }
  };
  // The server context has no Paseo client of its own; hooks and calls get the plugin's one client,
  // which lives as long as the plugin process (Paseo 0.19.3), so the first one is kept. Each app
  // calls guard.connect as it loads, and every turn boundary of any agent also hands it over.
  const connect = ({ paseo }: PluginHandlerContext) => {
    if (stopped || client) return;
    client = paseo;
    void guard.connect(paseoPorts(paseo));
    syncUsage();
  };
  // Added in the delayed start below, like the label hook, so the daemon does not miss them.
  const turnHooks: (() => void)[] = [];
  const addTurnHooks = () => {
    turnHooks.push(
      server.addHook("agent.turn.before", async ({ agent }, context) => {
        connect(context);
        void guard.onTurnBefore(agent);
      }),
      server.addHook("agent.turn.after", async ({ agent, outcome }, context) => {
        connect(context);
        void guard.onTurnAfter(agent, outcome.kind === "failed" ? outcome.error : null);
      }),
    );
  };
  server.handle(guardConnectRpc, async (_input, context) => {
    connect(context);
    return { connected: guard.connected };
  });
  server.handle(guardStatusRpc, async (_input, context) => {
    connect(context);
    return guard.status();
  });
  server.handle(guardResumeRpc, async (_input, context) => {
    connect(context);
    const { agents, done } = guard.resume();
    void done.catch((error) => log(`resume failed: ${String(error)}`));
    return { restarting: agents };
  });
  const tick = setInterval(() => void guard.tick(), 60_000);

  const apply = (state: Awaited<ReturnType<typeof settings.read>>) => {
    if (stopped) return;
    if (state.status === "ready") {
      applyLabel(state.values.labelEnabled);
      void guard.configure(state.values);
      syncUsage();
    } else log(`settings invalid: ${state.error}`);
  };
  const unsubscribe = settings.subscribe(apply);
  // A hook added while the plugin is still loading can be missed by the daemon, hence the delay.
  const start = setTimeout(() => {
    if (!stopped) addTurnHooks();
    settings.read().then(apply, (error) => log(`settings unreadable: ${String(error)}`));
  }, 2_000);

  return () => {
    stopped = true;
    guard.dispose();
    clearTimeout(start);
    clearInterval(tick);
    unsubscribe();
    removeLabel?.();
    for (const remove of turnHooks) remove();
    releaseUsage?.();
  };
}
