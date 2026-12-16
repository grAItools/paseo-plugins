import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";

export const VIEWER_SCREEN_ID = "viewer";

/**
 * Opened by `/review-relay view`. Slash commands have no browser navigation, screens do: this one
 * opens the viewer URL in a Paseo browser tab of the workspace, which also leaves the screen.
 * It stays visible only to show an error or, outside the desktop app, the URL to open by hand.
 */
export function ViewerScreen({ theme, params, navigation }: PluginScreenProps) {
  const { url, workspaceId, error } = params;
  const opened = useRef(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const openBrowser = navigation?.openBrowser;

  useEffect(() => {
    if (opened.current || !url || !workspaceId || !openBrowser) return;
    opened.current = true;
    try {
      openBrowser({ url, workspaceId });
    } catch (caught) {
      setOpenError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [url, workspaceId, openBrowser]);

  const size = theme.fontSize?.base ?? 14;
  let message: string;
  if (error) message = `The review viewer could not start: ${error}`;
  else if (openError) message = `Could not open a browser tab (${openError}). Viewer: ${url}`;
  else if (!openBrowser) message = `Browser tabs need the Paseo desktop app. Viewer: ${url}`;
  else message = "Opening the review viewer…";

  return (
    <View style={{ flex: 1, padding: 24, backgroundColor: theme.colors.surface0 }}>
      <Text selectable style={{ color: error || openError ? theme.colors.statusDanger : theme.colors.foreground, fontSize: size }}>
        {message}
      </Text>
    </View>
  );
}
