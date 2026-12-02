import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SettingsScreen } from "./client/settings-screen.tsx";

export default function contribute(client: PluginClientContext) {
  return client.addSettingsScreen({ id: "main", title: "Claude enhancements", icon: "Tag", Component: SettingsScreen });
}
