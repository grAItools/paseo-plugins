import type { PluginClientContext } from "@getpaseo/plugin/client";
import { parseCommand } from "./client/command.ts";
import { ReviewRelayPill } from "./client/pill.tsx";
import { SettingsScreen } from "./client/settings-screen.tsx";
import { TimelineRowComponent } from "./client/timeline-row.tsx";
import { ViewerPanel, viewerPanelParams } from "./client/viewer-panel.tsx";
import { VIEWER_SCREEN_ID, ViewerScreen } from "./client/viewer-screen.tsx";
import {
  connectRpc,
  disconnectRpc,
  helloRpc,
  installRpc,
  startReviewRpc,
  submitRpc,
  TIMELINE_KIND,
  TIMELINE_VERSION,
  TimelineRow,
  usageRpc,
  viewerRpc,
} from "./shared/contracts.ts";

export default function contribute(client: PluginClientContext) {
  // The server context has no Paseo client (F7 in dev/docs/review-relay/facts.md): handlers and hooks receive one. This call,
  // made as each app loads, is the earliest one, so the restore starts without waiting for a turn.
  void client.rpc(helloRpc, {}).catch(() => undefined);

  const cleanups = [
    client.addSlashCommand({
      name: "review-relay",
      description:
        "Connect this agent to Review Relay. review holds comments until submit sends them, off disconnects, install downloads the pinned binary, view opens the branch's review (view files: every file)",
      argumentHint: "[review|submit|off|install|view [files]]",
      context: "agent",
      onSubmit({ agent, workspace, rpc, openScreen, workspaceLayout, args }) {
        // The server answers each of these with a plugin row in the chat, so the command needs no UI.
        const command = parseCommand(args);
        const agentId = agent.id;
        if (command.kind === "connect") void rpc(connectRpc, { agentId }).catch(() => undefined);
        else if (command.kind === "disconnect") void rpc(disconnectRpc, { agentId }).catch(() => undefined);
        else if (command.kind === "review") void rpc(startReviewRpc, { agentId }).catch(() => undefined);
        else if (command.kind === "submit") void rpc(submitRpc, { agentId }).catch(() => undefined);
        else if (command.kind === "install") void rpc(installRpc, { agentId }).catch(() => undefined);
        else if (command.kind === "view") {
          // The pane is the primary target (ADR 0019); the browser tab is the fallback.
          const target = { panelId: "review", params: { kind: command.view } };
          try {
            workspaceLayout.open(target);
          } catch {
            // Older apps have no workspaceLayout, or the panel failed to register: open the tab.
            void rpc(viewerRpc, { agentId, kind: command.view })
              .then((result): Record<string, string> =>
                result.ok && result.url ? { url: result.url } : { error: result.error ?? "unknown error" },
              )
              .catch((error: unknown): Record<string, string> => ({
                error: error instanceof Error ? error.message : String(error),
              }))
              .then((outcome) => openScreen({ screenId: VIEWER_SCREEN_ID, params: { ...outcome, workspaceId: workspace.id } }));
          }
        } else void rpc(usageRpc, { agentId, arg: command.arg }).catch(() => undefined);
      },
    }),
    client.addTimelineRenderer({
      kind: TIMELINE_KIND,
      version: TIMELINE_VERSION,
      schema: TimelineRow,
      Component: TimelineRowComponent,
    }),
    client.addComposerPillItem({ id: "review-relay", title: "grAItools Review Relay", Component: ReviewRelayPill }),
    client.addWorkspacePanel({
      id: "review",
      title: "Review",
      icon: "MessageSquare",
      params: viewerPanelParams,
      Component: ViewerPanel,
    }),
    client.addScreen({ id: VIEWER_SCREEN_ID, title: "Review Relay viewer", Component: ViewerScreen }),
    client.addSettingsScreen({ id: "main", title: "grAItools Review Relay", icon: "MessageSquare", Component: SettingsScreen }),
  ];
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
