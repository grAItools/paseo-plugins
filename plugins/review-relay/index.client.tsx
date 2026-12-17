import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ReviewRelayPill } from "./client/pill.tsx";
import { SettingsScreen } from "./client/settings-screen.tsx";
import { TimelineRowComponent } from "./client/timeline-row.tsx";
import { VIEWER_SCREEN_ID, ViewerScreen } from "./client/viewer-screen.tsx";
import {
  connectRpc,
  disconnectRpc,
  helloRpc,
  sendNowRpc,
  TIMELINE_KIND,
  TIMELINE_VERSION,
  TimelineRow,
  usageRpc,
  viewerRpc,
} from "./shared/contracts.ts";

export default function contribute(client: PluginClientContext) {
  // The server context has no Paseo client (plan F7): handlers and hooks receive one. This call,
  // made as each app loads, is the earliest one, so the restore starts without waiting for a turn.
  void client.rpc(helloRpc, {}).catch(() => undefined);

  const cleanups = [
    client.addSlashCommand({
      name: "review-relay",
      description:
        "Connect this agent to Review Relay. off disconnects, send sends now, view opens the branch's review (view files: every file)",
      argumentHint: "[off|send|view [files]]",
      context: "agent",
      onSubmit({ agent, workspace, rpc, openScreen, args }) {
        // The server answers each of these with a plugin row in the chat, so the command needs no UI.
        const [arg = "", sub] = args.trim().split(/\s+/);
        const agentId = agent.id;
        if (arg === "") void rpc(connectRpc, { agentId }).catch(() => undefined);
        else if (arg === "off") void rpc(disconnectRpc, { agentId }).catch(() => undefined);
        else if (arg === "send") void rpc(sendNowRpc, { agentId }).catch(() => undefined);
        else if (arg === "view") {
          const kind = sub === "files" ? "files" : "branch";
          void rpc(viewerRpc, { agentId, kind })
            .then((result): Record<string, string> =>
              result.ok && result.url ? { url: result.url } : { error: result.error ?? "unknown error" },
            )
            .catch((error: unknown): Record<string, string> => ({
              error: error instanceof Error ? error.message : String(error),
            }))
            .then((outcome) => openScreen({ screenId: VIEWER_SCREEN_ID, params: { ...outcome, workspaceId: workspace.id } }));
        } else void rpc(usageRpc, { agentId, arg: args.trim() }).catch(() => undefined);
      },
    }),
    client.addTimelineRenderer({
      kind: TIMELINE_KIND,
      version: TIMELINE_VERSION,
      schema: TimelineRow,
      Component: TimelineRowComponent,
    }),
    client.addComposerPillItem({ id: "review-relay", title: "grAItools Review Relay", Component: ReviewRelayPill }),
    client.addScreen({ id: VIEWER_SCREEN_ID, title: "Review Relay viewer", Component: ViewerScreen }),
    client.addSettingsScreen({ id: "main", title: "grAItools Review Relay", icon: "MessageSquare", Component: SettingsScreen }),
  ];
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
