import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ReviewRelayPill } from "./client/pill.tsx";
import { SettingsScreen } from "./client/settings-screen.tsx";
import { TimelineRowComponent } from "./client/timeline-row.tsx";
import {
  connectRpc,
  disconnectRpc,
  helloRpc,
  sendNowRpc,
  TIMELINE_KIND,
  TIMELINE_VERSION,
  TimelineRow,
} from "./shared/contracts.ts";

export default function contribute(client: PluginClientContext) {
  // The server context has no Paseo client (plan F7): handlers and hooks receive one. This call,
  // made as each app loads, is the earliest one, so the restore starts without waiting for a turn.
  void client.rpc(helloRpc, {}).catch(() => undefined);

  const cleanups = [
    client.addSlashCommand({
      name: "review-relay",
      description: "Connect this agent to Review Relay. /review-relay off disconnects, /review-relay send sends now",
      argumentHint: "[off|send]",
      context: "agent",
      onSubmit({ agent, rpc, args }) {
        // The server appends the result as a plugin row in the chat, so the command needs no UI.
        const arg = args.trim().split(/\s+/, 1)[0];
        const agentId = agent.id;
        if (arg === "") void rpc(connectRpc, { agentId }).catch(() => undefined);
        else if (arg === "off") void rpc(disconnectRpc, { agentId }).catch(() => undefined);
        else if (arg === "send") void rpc(sendNowRpc, { agentId }).catch(() => undefined);
      },
    }),
    client.addTimelineRenderer({
      kind: TIMELINE_KIND,
      version: TIMELINE_VERSION,
      schema: TimelineRow,
      Component: TimelineRowComponent,
    }),
    client.addComposerPillItem({ id: "review-relay", title: "Review Relay", Component: ReviewRelayPill }),
    client.addSettingsScreen({ id: "main", title: "Review Relay", icon: "MessageSquare", Component: SettingsScreen }),
  ];
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
