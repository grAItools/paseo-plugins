import type { PluginServerContext } from "@getpaseo/plugin/server";
import { labelRequest } from "./server/label.ts";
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
  let stopped = false;
  const apply = (state: Awaited<ReturnType<typeof settings.read>>) => {
    if (stopped) return;
    if (state.status === "ready") applyLabel(state.values.labelEnabled);
    else log(`settings invalid: ${state.error}`);
  };
  const unsubscribe = settings.subscribe(apply);
  // A hook added while the plugin is still loading can be missed by the daemon, hence the delay.
  const start = setTimeout(() => {
    settings.read().then(apply, (error) => log(`settings unreadable: ${String(error)}`));
  }, 2_000);

  return () => {
    stopped = true;
    clearTimeout(start);
    unsubscribe();
    removeLabel?.();
  };
}
