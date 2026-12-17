import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginComposerPillItemProps, PluginComposerPillPopoverProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { ComposerPill, ScrollView } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Pressable, Text, View } from "react-native";
import { disconnectRpc, sendNowRpc, statusRpc } from "../shared/contracts.ts";

const REFETCH_INTERVAL_MS = 5_000;

function pillLabel(online: boolean, waiting: number, unansweredMinutes?: number, held?: boolean): string {
  if (!online) return "Review · offline";
  if (held) return "Review · held after Stop";
  if (unansweredMinutes !== undefined) return `Review · no answer for ${unansweredMinutes} min`;
  return `Review · ${waiting} waiting`;
}

/** The composer pill, shown only while this agent is connected to Review Relay. */
export function ReviewRelayPill({ agentId, openPopover }: PluginComposerPillItemProps) {
  const readStatus = useRpc(statusRpc);
  const status = useQuery({
    queryKey: ["review-relay", "status", agentId],
    queryFn: () => readStatus({ agentId }),
    refetchInterval: REFETCH_INTERVAL_MS,
  });
  const data = status.data;
  if (!data || !data.connected) return null;
  return (
    <ComposerPill
      icon="MessageSquare"
      label={pillLabel(data.online, data.waiting, data.unansweredMinutes, data.held)}
      onPress={() => openPopover(ReviewRelayPopover)}
    />
  );
}

function ReviewRelayPopover({ agentId, theme, close }: PluginComposerPillPopoverProps) {
  const readStatus = useRpc(statusRpc);
  const sendNow = useRpc(sendNowRpc);
  const disconnect = useRpc(disconnectRpc);
  const status = useQuery({
    queryKey: ["review-relay", "status", agentId],
    queryFn: () => readStatus({ agentId }),
    refetchInterval: REFETCH_INTERVAL_MS,
  });
  const sendNowMutation = useMutation({
    mutationFn: () => sendNow({ agentId }),
    onSettled: () => void status.refetch(),
  });
  const disconnectMutation = useMutation({
    mutationFn: () => disconnect({ agentId }),
    onSettled: () => {
      close();
      void status.refetch();
    },
  });
  const data = status.data;
  const colors = theme.colors;
  const size = theme.fontSize?.base ?? 14;
  const small = theme.fontSize?.sm ?? 12;
  const button = {
    alignItems: "center" as const,
    backgroundColor: colors.surface1,
    borderColor: colors.border,
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
  };
  return (
    <ScrollView contentContainerStyle={{ gap: 10, padding: 16 }}>
      <Text style={{ color: colors.foreground, fontSize: size, fontWeight: "600" as const }}>grAItools Review Relay</Text>
      <Row theme={theme} label="Root" value={data?.root ?? null} />
      <Row theme={theme} label="Binary" value={data?.binary ?? null} />
      <Row theme={theme} label="Version" value={data?.version ?? null} />
      <Row theme={theme} label="TMPDIR" value={data?.tmpdir ?? null} />
      <Row theme={theme} label="Mode" value={data?.mode ?? null} />
      <Row
        theme={theme}
        label="State"
        value={data ? (data.online ? `${data.waiting} waiting` : "offline") : null}
      />
      {data?.held ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: small }}>
          The agent's turn was stopped, so its message is held. Send now sends what is still waiting.
        </Text>
      ) : null}
      {data?.error ? <Text style={{ color: colors.statusDanger, fontSize: small }}>{data.error}</Text> : null}
      {status.error ? (
        <Text style={{ color: colors.statusDanger, fontSize: small }}>{String(status.error)}</Text>
      ) : null}
      <Pressable
        disabled={sendNowMutation.isPending}
        onPress={() => sendNowMutation.mutate()}
        style={[button, sendNowMutation.isPending && { opacity: 0.5 }]}
      >
        <Text style={{ color: colors.foreground, fontSize: small }}>
          {sendNowMutation.isPending ? "Sending..." : "Send now"}
        </Text>
      </Pressable>
      <Pressable
        disabled={disconnectMutation.isPending}
        onPress={() => disconnectMutation.mutate()}
        style={[button, disconnectMutation.isPending && { opacity: 0.5 }]}
      >
        <Text style={{ color: colors.foreground, fontSize: small }}>
          {disconnectMutation.isPending ? "Disconnecting..." : "Disconnect"}
        </Text>
      </Pressable>
    </ScrollView>
  );
}

function Row({ theme, label, value }: { theme: PluginTheme; label: string; value: string | null }) {
  if (!value) return null;
  const colors = theme.colors;
  const small = theme.fontSize?.sm ?? 12;
  return (
    <View style={{ flexDirection: "row", gap: 8 }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: small, width: 64 }}>{label}</Text>
      <Text style={{ color: colors.foreground, flex: 1, fontSize: small }}>{value}</Text>
    </View>
  );
}
