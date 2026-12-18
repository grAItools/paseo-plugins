import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginComposerPillItemProps, PluginComposerPillPopoverProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { ComposerPill, ScrollView } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Pressable, Text, View } from "react-native";
import { disconnectRpc, startReviewRpc, statusRpc, submitRpc } from "../shared/contracts.ts";
import { pillLabel, sendLabel } from "./pill-labels.ts";

const REFETCH_INTERVAL_MS = 5_000;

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
  return <ComposerPill icon="MessageSquare" label={pillLabel(data)} onPress={() => openPopover(ReviewRelayPopover)} />;
}

function ReviewRelayPopover({ agentId, theme, close }: PluginComposerPillPopoverProps) {
  const readStatus = useRpc(statusRpc);
  const submit = useRpc(submitRpc);
  const startReview = useRpc(startReviewRpc);
  const disconnect = useRpc(disconnectRpc);
  const status = useQuery({
    queryKey: ["review-relay", "status", agentId],
    queryFn: () => readStatus({ agentId }),
    refetchInterval: REFETCH_INTERVAL_MS,
  });
  const submitMutation = useMutation({
    mutationFn: () => submit({ agentId }),
    onSettled: () => void status.refetch(),
  });
  const reviewMutation = useMutation({
    mutationFn: () => startReview({ agentId }),
    onSettled: () => void status.refetch(),
  });
  const disconnectMutation = useMutation({
    mutationFn: () => disconnect({ agentId }),
    onSuccess: (result) => {
      if (result.ok) close();
    },
    onSettled: () => void status.refetch(),
  });
  // Each press starts from a clean slate: an older action's error would describe a state that is gone.
  const run = (mutation: { mutate: () => void }) => {
    for (const other of [submitMutation, reviewMutation, disconnectMutation]) other.reset();
    mutation.mutate();
  };
  const data = status.data;
  const colors = theme.colors;
  const size = theme.fontSize?.base ?? 14;
  const small = theme.fontSize?.sm ?? 12;
  const busy = submitMutation.isPending || reviewMutation.isPending || disconnectMutation.isPending;
  // The server also writes each failure as a chat row; this keeps it in view while the popover is open.
  const failure = [submitMutation, reviewMutation, disconnectMutation]
    .map((mutation) => (mutation.error ? String(mutation.error) : mutation.data && !mutation.data.ok ? mutation.data.error : undefined))
    .find((text) => text);
  const button = {
    alignItems: "center" as const,
    backgroundColor: colors.surface1,
    borderColor: colors.border,
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
  };
  const segment = (active: boolean) => ({
    ...button,
    flex: 1,
    backgroundColor: active ? colors.accent : colors.surface1,
    borderColor: active ? colors.accent : colors.border,
  });
  const review = data?.mode === "review";
  const send = data ? sendLabel(data) : null;
  return (
    <ScrollView contentContainerStyle={{ gap: 10, padding: 16 }}>
      <Text style={{ color: colors.foreground, fontSize: size, fontWeight: "600" as const }}>grAItools Review Relay</Text>
      <Row theme={theme} label="Root" value={data?.root ?? null} />
      <Row theme={theme} label="Binary" value={data?.binary ?? null} />
      <Row theme={theme} label="Version" value={data?.version ?? null} />
      <Row theme={theme} label="TMPDIR" value={data?.tmpdir ?? null} />
      <Row
        theme={theme}
        label="State"
        value={data ? (data.online ? `${data.waiting} waiting, ${data.unsent} not sent` : "offline") : null}
      />
      {data ? (
        <View style={{ flexDirection: "row", gap: 6 }}>
          {/* Leaving Review mode submits the review. */}
          <Pressable disabled={busy || !review} onPress={() => run(submitMutation)} style={segment(!review)}>
            <Text style={{ color: review ? colors.foreground : colors.accentForeground, fontSize: small }}>Immediate</Text>
          </Pressable>
          <Pressable disabled={busy || review} onPress={() => run(reviewMutation)} style={segment(review)}>
            <Text style={{ color: review ? colors.accentForeground : colors.foreground, fontSize: small }}>Review</Text>
          </Pressable>
        </View>
      ) : null}
      <Text style={{ color: colors.foregroundMuted, fontSize: small }}>
        {review
          ? "Comments are held until you submit the review."
          : "Each new comment is sent at once. A change to the overall comment goes with the next message."}
      </Text>
      {data?.held ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: small }}>
          The agent's turn was stopped, so its message is held. Send delivers it with anything newer.
        </Text>
      ) : null}
      {data?.error ? <Text style={{ color: colors.statusDanger, fontSize: small }}>{data.error}</Text> : null}
      {failure ? <Text style={{ color: colors.statusDanger, fontSize: small }}>{failure}</Text> : null}
      {status.error ? (
        <Text style={{ color: colors.statusDanger, fontSize: small }}>{String(status.error)}</Text>
      ) : null}
      {send ? (
        <Pressable disabled={busy} onPress={() => run(submitMutation)} style={[button, busy && { opacity: 0.5 }]}>
          <Text style={{ color: colors.foreground, fontSize: small }}>{submitMutation.isPending ? "Sending..." : send}</Text>
        </Pressable>
      ) : null}
      <Pressable
        disabled={busy}
        onPress={() => run(disconnectMutation)}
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
