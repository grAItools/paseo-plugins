import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import type { TimelineRow } from "../shared/contracts.ts";

/** One compact chat row for the plugin's timeline items (kind TIMELINE_KIND). */
export function TimelineRowComponent({ theme, item }: PluginTimelineItemProps<TimelineRow>) {
  const { level, text } = item.data;
  const color = level === "error" ? theme.colors.statusDanger : theme.colors.foregroundMuted;
  const size = theme.fontSize?.sm ?? 12;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      <Icon name={level === "error" ? "CircleAlert" : "MessageSquare"} size={size} color={color} />
      <Text style={{ color, fontSize: size }} numberOfLines={1}>
        Review Relay · {text}
      </Text>
    </View>
  );
}
