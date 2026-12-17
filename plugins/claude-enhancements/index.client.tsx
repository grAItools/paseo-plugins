import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SettingsScreen } from "./client/settings-screen.tsx";
import { guardConnectRpc } from "./shared/guard.ts";

export default function contribute(client: PluginClientContext) {
  // The guard's server code gets a Paseo client only from a hook or a call; this call is the
  // earliest one, so it starts watching without waiting for an agent's turn to start or end.
  void client.rpc(guardConnectRpc, {}).catch(() => undefined);
  return client.addSettingsScreen({ id: "main", title: "grAItools Claude Enhancements", icon: "Tag", Component: SettingsScreen });
}
