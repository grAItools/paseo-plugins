import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  defaultDownloadBinDir,
  defaultExtensionsJsonPath,
  findBinary,
  type FindBinaryOptions,
  inspectBinaryLocations,
  runVersionDefault,
} from "./server/binary.ts";
import { Connections } from "./server/connections.ts";
import { GITHUB_RELEASES_BASE_URL, installPinned } from "./server/download.ts";
import { type PaseoApi, paseoAgentPort } from "./server/paseo-ports.ts";
import { PaneDeps, ViewerPane } from "./server/pane.ts";
import { PIN } from "./server/pin.ts";
import { resolveRoot } from "./server/root.ts";
import { makeTools, toolsFor } from "./server/tools.ts";
import type { Clock } from "./server/types.ts";
import { Viewers } from "./server/viewer.ts";
import { startWatcher } from "./server/watcher.ts";
import {
  binaryLocationsRpc,
  connectRpc,
  disconnectRpc,
  helloRpc,
  installRpc,
  type Settings,
  pinnedReleaseRpc,
  settingsDefinition,
  startReviewRpc,
  statusRpc,
  submitRpc,
  usageRpc,
  viewerCommitsRpc,
  viewerEventsSubscription,
  viewerLeaseRpc,
  viewerPageRpc,
  viewerRequestRpc,
  viewerRpc,
} from "./shared/contracts.ts";

const clock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export default function contribute(server: PluginServerContext) {
  const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
  const settingsStore = server.registerSettings(settingsDefinition);
  let settings: Settings = settingsDefinition.schema.parse({});
  let stopped = false;

  // The server context has no Paseo client (F7 in dev/docs/review-relay/facts.md). RPC handlers and hooks receive one; the most
  // recent is kept and used by watcher events. Whether it stays usable for the plugin's lifetime on 0.21.3
  // was open question 1 of the 0.1 plan; it held on 0.21.5 (ADR 0004).
  let paseo: PaseoApi | null = null;
  const getPaseo = (): PaseoApi => {
    if (!paseo) throw new Error("no Paseo client yet");
    return paseo;
  };

  // The end-to-end test serves the release files from 127.0.0.1 and points this at them; the pin
  // and the checksum check are the same either way. `downloadSource` names the origin for the UI.
  const downloadBaseUrl = process.env.REVIEW_RELAY_DOWNLOAD_BASE_URL || GITHUB_RELEASES_BASE_URL;
  const downloadSource = process.env.REVIEW_RELAY_DOWNLOAD_BASE_URL
    ? hostOf(downloadBaseUrl)
    : "github.com/statiolake/review-relay";

  const lookupOptions = (settingPath: string): FindBinaryOptions => ({
    settingPath,
    extensionsJsonPath: defaultExtensionsJsonPath(),
    downloadBinDir: defaultDownloadBinDir(),
    envPath: process.env.PATH,
    platform: process.platform,
    arch: process.arch,
    runVersion: runVersionDefault,
  });
  const lookupBinary = () => findBinary(lookupOptions(settings.binaryPath));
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
    clock,
    newId: () => randomUUID(),
    log,
  });

  const agentTools = makeTools((agentId) => connections.reviewFor(agentId));

  // The pane (ADR 0019): resolves a workspace's review root as connect does for an agent's cwd.
  // A workspace directory is not yet a root: it still goes through git rev-parse --show-toplevel.
  const paneDeps: PaneDeps = {
    async resolveRoot(workspaceId) {
      const handle = getPaseo().workspaces.ref(workspaceId);
      const snapshot = await handle.refresh();
      const directory = handle.current()?.workspaceDirectory ?? snapshot?.workspaceDirectory ?? null;
      if (!directory) throw new Error("Workspace has no directory");
      return resolveRoot(directory);
    },
    async resolveBinary() {
      const found = await lookupBinary();
      return found.ok ? found.binary.path : null;
    },
    connectedAgent: (root) => connections.connectedAgent(root),
    onConnectionChange: (listener) => connections.onConnectionChange(listener),
    log,
  };
  const pane = new ViewerPane(viewers, paneDeps);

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
  server.handle(submitRpc, async ({ agentId }, context) => {
    await take(context);
    return connections.submit(agentId);
  });
  server.handle(startReviewRpc, async ({ agentId }, context) => {
    await take(context);
    return connections.startReview(agentId);
  });
  server.handle(usageRpc, async ({ agentId, arg }, context) => {
    await take(context);
    return connections.usage(agentId, arg);
  });
  server.handle(pinnedReleaseRpc, async () => ({ version: PIN.version, source: downloadSource }));
  server.handle(binaryLocationsRpc, async () => {
    // The stored settings, not the copy kept above: the screen asks again right after saving the path.
    const state = await settingsStore.read().catch(() => null);
    return inspectBinaryLocations(lookupOptions(state?.status === "ready" ? state.values.binaryPath : settings.binaryPath));
  });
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
  server.handle(viewerPageRpc, async ({ workspaceId, kind, leaseId }, context) => {
    await take(context);
    try {
      const { html, agent } = await pane.page(workspaceId, kind, leaseId);
      return { ok: true, html, agent };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  server.handle(viewerLeaseRpc, async ({ workspaceId, kind, leaseId, action }, context) => {
    await take(context);
    try {
      return await pane.lease(workspaceId, kind, leaseId, action);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  server.handle(viewerRequestRpc, async ({ workspaceId, kind, method, path, body, range }, context) => {
    await take(context);
    return pane.request(workspaceId, kind, method, path, body, range);
  });
  server.handle(viewerCommitsRpc, async ({ workspaceId }, context) => {
    await take(context);
    try {
      return { ok: true, ...(await pane.commits(workspaceId)) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  server.handle(viewerEventsSubscription, (input, context) => {
    // The subscription's context has a Paseo client too (PluginHandlerContext); adopt it so
    // `resolveRoot` can use one even before any RPC ran.
    paseo = context.paseo;
    return pane.events(input, context);
  });
  server.handle(viewerRpc, async ({ agentId, workspaceId, kind }, context) => {
    await take(context);
    try {
      let root: string;
      if (agentId !== undefined) {
        const agent = await agentPort.refresh(agentId);
        if (!agent?.cwd) return { ok: false, error: "Agent has no working directory" };
        root = await resolveRoot(agent.cwd);
      } else if (workspaceId !== undefined) {
        root = await paneDeps.resolveRoot(workspaceId);
      } else {
        return { ok: false, error: "Agent or workspace is required" };
      }
      const binary = await lookupBinary();
      if (!binary.ok) return { ok: false, error: binary.error };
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
  // (F7). Adding an agent.open.before hook reruns it for every open agent, but a session whose
  // tools don't change is left alone, so no agent reopens.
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
      // Attaches the review_relay_* tools to a connected agent's session.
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
    if (state.status === "ready") settings = state.values;
    else log(`settings invalid: ${state.error}`);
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

/** The URL's host, or the text itself when it is not a URL: a bad test setting must not stop the plugin. */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
