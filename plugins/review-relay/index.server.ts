import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { defaultDownloadBinDir, defaultExtensionsJsonPath, findBinary, runVersionDefault } from "./server/binary.ts";
import { Connections } from "./server/connections.ts";
import { GITHUB_RELEASES_BASE_URL, installPinned } from "./server/download.ts";
import { type PaseoApi, paseoAgentPort } from "./server/paseo-ports.ts";
import { PIN } from "./server/pin.ts";
import { resolveRoot } from "./server/root.ts";
import { makeTools, toolsFor, type RequestFor } from "./server/tools.ts";
import type { Clock } from "./server/types.ts";
import { Viewers } from "./server/viewer.ts";
import { startWatcher } from "./server/watcher.ts";
import {
  connectRpc,
  disconnectRpc,
  helloRpc,
  installRpc,
  type Settings,
  pinnedReleaseRpc,
  sendNowRpc,
  settingsDefinition,
  statusRpc,
  usageRpc,
  viewerRpc,
} from "./shared/contracts.ts";

const clock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

export default function contribute(server: PluginServerContext) {
  const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
  const settingsStore = server.registerSettings(settingsDefinition);
  let settings: Settings = settingsDefinition.schema.parse({});
  let stopped = false;

  // The server context has no Paseo client (plan F7). RPC handlers and hooks receive one; the most
  // recent is kept and used by timers. Whether it stays usable for the plugin's lifetime on 0.21.3
  // is open question 1 of the plan.
  let paseo: PaseoApi | null = null;
  const getPaseo = (): PaseoApi => {
    if (!paseo) throw new Error("no Paseo client yet");
    return paseo;
  };

  // The end-to-end test serves the release files from 127.0.0.1 and points this at them; the pin
  // and the checksum check are the same either way. `downloadSource` names the origin for the UI.
  const downloadBaseUrl = process.env.REVIEW_RELAY_DOWNLOAD_BASE_URL || GITHUB_RELEASES_BASE_URL;
  const downloadSource = process.env.REVIEW_RELAY_DOWNLOAD_BASE_URL
    ? new URL(downloadBaseUrl).host
    : "github.com/statiolake/review-relay";

  const lookupBinary = () =>
    findBinary({
      settingPath: settings.binaryPath,
      extensionsJsonPath: defaultExtensionsJsonPath(),
      downloadBinDir: defaultDownloadBinDir(),
      envPath: process.env.PATH,
      platform: process.platform,
      arch: process.arch,
      runVersion: runVersionDefault,
    });
  const agentPort = paseoAgentPort(getPaseo);
  const viewers = new Viewers();
  const connections = new Connections({
    agents: agentPort,
    startWatcher: (root, binaryPath) =>
      startWatcher(root, binaryPath, {
        log,
        resolveBinary: async () => {
          const found = await lookupBinary();
          return found.ok ? found.binary.path : null;
        },
      }),
    findBinary: lookupBinary,
    resolveRoot: (cwd) => resolveRoot(cwd),
    settings: () => settings,
    clock,
    newId: () => randomUUID(),
    log,
  });

  // The agent tools (0.2 plan, "2. Agent tools") act on the review through the watcher, one request
  // per call, for the agent that is connected.
  const requestFor: RequestFor = (agentId, method, path, body) => connections.requestFor(agentId, method, path, body);
  const agentTools = makeTools(requestFor);

  /** Keeps the newest client and starts the lazy restore (the scan) once one is known. */
  const take = (context: PluginHandlerContext): Promise<void> => {
    paseo = context.paseo;
    if (stopped) return Promise.resolve();
    return connections.ensureRestored().catch((error) => log(`restore failed: ${String(error)}`));
  };

  server.handle(helloRpc, async (_input, context) => {
    await take(context);
    return { ok: true };
  });
  server.handle(connectRpc, async ({ agentId }, context) => {
    await take(context);
    return connections.connect(agentId);
  });
  server.handle(disconnectRpc, async ({ agentId }, context) => {
    await take(context);
    return connections.disconnectCommand(agentId);
  });
  server.handle(sendNowRpc, async ({ agentId }, context) => {
    await take(context);
    return connections.sendNow(agentId);
  });
  server.handle(usageRpc, async ({ agentId, arg }, context) => {
    await take(context);
    return connections.usage(agentId, arg);
  });
  server.handle(pinnedReleaseRpc, async () => ({ version: PIN.version, source: downloadSource }));
  server.handle(installRpc, async ({ agentId }, context) => {
    await take(context);
    try {
      const installed = await installPinned({
        baseUrl: downloadBaseUrl,
        runVersion: runVersionDefault,
      });
      if (agentId !== undefined) await connections.installed(agentId, installed.version, installed.path);
      return { ok: true, version: installed.version, path: installed.path };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (agentId !== undefined) await connections.installFailed(agentId, message);
      return { ok: false, error: message };
    }
  });
  server.handle(viewerRpc, async ({ agentId, kind }, context) => {
    await take(context);
    try {
      const agent = await agentPort.refresh(agentId);
      if (!agent?.cwd) return { ok: false, error: "Agent has no working directory" };
      const binary = await lookupBinary();
      if (!binary.ok) return { ok: false, error: binary.error };
      const root = await resolveRoot(agent.cwd);
      return { ok: true, url: await viewers.open(root, binary.binary.path, kind) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  server.handle(statusRpc, async ({ agentId }, context) => {
    await take(context);
    return { ...(await connections.status(agentId)), tmpdir: tmpdir() };
  });

  // Every hook is added after a delay: one added while the plugin is still loading can be missed
  // (plan F7). Adding an agent.open.before hook reruns it for every open agent, but a session whose
  // tools don't change is left alone (0.2 tools spike), so the delay costs nothing here either.
  const hooks: (() => void)[] = [];
  const addHooks = () => {
    hooks.push(
      server.addHook("agent.turn.before", async (_payload, context) => {
        void take(context);
      }),
      server.addHook("agent.turn.after", async (_payload, context) => {
        void take(context);
      }),
      server.addHook("agent.archive.after", async ({ agent }, context) => {
        await take(context);
        await connections.forgetAgent(agent.id);
      }),
      server.addHook("workspace.archive.after", async ({ workspace }, context) => {
        await take(context);
        await connections.forgetWorkspace(workspace.id);
      }),
      // Attaches the review_relay_* tools to a connected agent's session. A metadata change such
      // as connect does not rerun this hook, so connect reloads the session (connections.ts).
      server.addHook("agent.open.before", async ({ request }, context) => {
        void take(context);
        const tools = toolsFor(request, agentTools);
        if (tools.length === 0) return;
        return { ...request, tools: [...request.tools, ...tools] };
      }),
    );
  };

  const apply = (state: Awaited<ReturnType<typeof settingsStore.read>>) => {
    if (stopped) return;
    if (state.status === "ready") {
      settings = state.values;
      connections.settingsChanged();
    } else log(`settings invalid: ${state.error}`);
  };
  const unsubscribe = settingsStore.subscribe(apply);
  settingsStore.read().then(apply, (error) => log(`settings unreadable: ${String(error)}`));
  const start = setTimeout(() => {
    if (!stopped) addHooks();
  }, 2_000);

  return async () => {
    stopped = true;
    clearTimeout(start);
    unsubscribe();
    for (const remove of hooks) remove();
    await Promise.all([connections.stop(), viewers.stop()]);
  };
}
