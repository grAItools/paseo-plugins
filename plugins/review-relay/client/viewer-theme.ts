import type { PluginHostProps } from "@getpaseo/plugin/client";

type PaseoTheme = PluginHostProps["theme"];

/** The subset and light/dark mode the shim applies to the viewer document. */
export interface ViewerFrameTheme {
  mode: "light" | "dark";
  colors: PaseoTheme["colors"];
}

/** PluginTheme has no appearance field, so infer the mode from its main background. */
export function viewerFrameTheme(theme: PaseoTheme): ViewerFrameTheme {
  return { mode: isDark(theme.colors.surface0) ? "dark" : "light", colors: theme.colors };
}

function isDark(color: string): boolean {
  const hex = /^#([\da-f]{3}|[\da-f]{6})$/i.exec(color.trim())?.[1];
  if (!hex) return true; // Paseo's themes are hex; an unknown dark host should not turn light.
  const full = hex.length === 3 ? [...hex].map((part) => part + part).join("") : hex;
  const red = Number.parseInt(full.slice(0, 2), 16);
  const green = Number.parseInt(full.slice(2, 4), 16);
  const blue = Number.parseInt(full.slice(4, 6), 16);
  return (red * 299 + green * 587 + blue * 114) / 255_000 < 0.5;
}
