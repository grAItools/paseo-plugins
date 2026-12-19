// The review viewer as a workspace pane (ADR 0019, option B2). The viewer page comes from the
// plugin server as one HTML string and runs in the SDK's `HtmlFrame`; its `/v1` requests and SSE
// events cross the frame boundary as postMessages that this component bridges to the plugin's RPCs
// and event subscription. The browser-tab viewer (viewer-screen.tsx) stays as the fallback for
// apps without `HtmlFrame`.
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import * as ui from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { z } from "zod";
import {
  viewerEventsSubscription,
  viewerPageRpc,
  viewerRequestRpc,
  type ViewerKind,
} from "../shared/contracts.ts";

/** Panel params: `{}` is valid, so the pane shows in the "+" launcher. */
export const viewerPanelParams = z.object({ kind: z.enum(["branch", "files"]).default("branch") });
export type ViewerPanelParams = z.output<typeof viewerPanelParams>;

/** The pane's messages with the page, protocol `review-relay-pane` v1 (server/pane.ts has the other half). */
type PageMessage =
  | { v: 1; type: "hello" }
  | { v: 1; type: "request"; id: number; method: string; path: string; body?: unknown }
  | { v: 1; type: "clipboard"; text: string };

type HostMessage =
  | { v: 1; type: "ready" }
  | { v: 1; type: "response"; id: number; status: number; body: unknown }
  | { v: 1; type: "error"; id: number; message: string }
  | { v: 1; type: "event"; name: "open" | "state" | "navigate"; data?: unknown }
  | { v: 1; shard: { id: string; count: number }; index: number; piece: string };

/** The shim reassembles sharded messages from pieces of at most this many characters. */
const PIECE_CHARS = 3.5 * 1024 * 1024;

/** Splits one host message when its JSON is too big for the frame's 4 MB limit. */
function shard(message: HostMessage): HostMessage[] {
  const whole = JSON.stringify(message);
  if (whole.length <= PIECE_CHARS) return [message];
  const id = Math.random().toString(36).slice(2);
  const pieces: string[] = [];
  for (let at = 0; at < whole.length; at += PIECE_CHARS) pieces.push(whole.slice(at, at + PIECE_CHARS));
  return pieces.map((piece, index) => ({ v: 1, shard: { id, count: pieces.length }, index, piece }) as HostMessage);
}

/**
 * The pane. `params.kind` picks the viewer ("branch": everything this branch changes; "files":
 * every file). The frame's messages are handled by `onMessage`; events flow back through
 * `frameRef.current.postMessage`.
 */
export function ViewerPanel({ theme, layout, workspaceId, params, tab, navigation }: PluginWorkspacePanelProps<ViewerPanelParams>) {
  const kind: ViewerKind = params.kind ?? "branch";
  const frameRef = useRef<ui.HtmlFrameHandle | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [clipboard, setClipboard] = useState<string | null>(null);
  const page = useRpc(viewerPageRpc);
  const request = useRpc(viewerRequestRpc);

  useEffect(() => {
    tab.setTitle(kind === "branch" ? "Review" : "Review (all files)");
    return () => {
      tab.setTitle(null);
    };
  }, [kind, tab]);

  const query = useQuery({
    queryKey: ["review-relay", "viewer-page", workspaceId, kind],
    queryFn: () => page({ workspaceId, kind }),
    staleTime: Infinity,
  });

  const subscription = useSubscription(viewerEventsSubscription, { workspaceId, kind }, (event) => {
    frameRef.current?.postMessage({ v: 1, type: "event", name: event.name, ...(event.data === undefined ? {} : { data: event.data }) });
  });

  const pushError = useCallback((line: string) => {
    setErrors((current) => [...current.slice(-4), line]);
  }, []);

  // A closed or failed subscription shows in the pane's own bar, not just the log: report it from
  // an effect, since the updater must not run during render.
  useEffect(() => {
    if (subscription.status === "error") pushError(`events: ${subscription.error.message}`);
  }, [subscription, pushError]);

  /** The page's messages: hello, bridged requests, clipboard. */
  const onMessage = useCallback(
    (message: unknown) => {
      const decoded = message as PageMessage;
      if (!decoded || decoded.v !== 1) return;
      if (decoded.type === "hello") {
        frameRef.current?.postMessage({ v: 1, type: "ready" });
        return;
      }
      if (decoded.type === "clipboard") {
        // The frame's sandbox has no clipboard API (the shim installs a stand-in); the host copies.
        void ui
          .copyText(decoded.text)
          .then(() => setClipboard(decoded.text))
          .catch((error: unknown) => pushError(`clipboard: ${error instanceof Error ? error.message : String(error)}`));
        return;
      }
      if (decoded.type === "request") {
        void request({ workspaceId, kind, method: decoded.method as "GET", path: decoded.path, ...(decoded.body === undefined ? {} : { body: decoded.body }) })
          .then((answer) => {
            const response: HostMessage = { v: 1, type: "response", id: decoded.id, status: answer.status, body: answer.body };
            for (const piece of shard(response)) frameRef.current?.postMessage(piece);
          })
          .catch((error: unknown) => {
            const failure: HostMessage = { v: 1, type: "error", id: decoded.id, message: error instanceof Error ? error.message : String(error) };
            for (const piece of shard(failure)) frameRef.current?.postMessage(piece);
          });
      }
    },
    [kind, pushError, request, workspaceId],
  );

  const onError = useCallback(
    (event: ui.HtmlFrameErrorEvent) => {
      pushError(`${event.type}: ${event.message}`);
    },
    [pushError],
  );

  const colors = theme.colors;
  const size = theme.fontSize?.base ?? 14;
  const small = theme.fontSize?.sm ?? 12;
  const styles = useMemo(
    () => ({
      root: { flex: 1, backgroundColor: colors.surface0 },
      bar: { padding: layout.compact ? 8 : 12, gap: 6, backgroundColor: colors.surface1, borderBottomWidth: 1, borderBottomColor: colors.border },
      error: { color: colors.statusDanger, fontSize: small },
      clipboard: { color: colors.foregroundMuted, fontSize: small },
      message: { color: colors.foreground, fontSize: size, padding: layout.compact ? 16 : 24 },
    }),
    [colors, layout.compact, size, small],
  );

  // Older apps have no HtmlFrame (roadmap risk "App version"): say so; the browser tab stays
  // reachable through /review-relay view, which falls back to the viewer screen.
  // HtmlFrame is a forwardRef component: an object, not a function. Missing means undefined.
  if (ui.HtmlFrame == null) {
    return (
      <View style={styles.root}>
        <View style={styles.bar}>
          <Text style={styles.error}>This Paseo version has no HtmlFrame; the review viewer cannot show here.</Text>
          <Text style={styles.clipboard}>Run /review-relay view to open it in a browser tab.</Text>
        </View>
      </View>
    );
  }

  if (query.isPending) {
    return (
      <View style={styles.root}>
        <ui.Loading />
      </View>
    );
  }

  if (query.isError || !query.data?.ok || !query.data.html) {
    const reason = query.error instanceof Error ? query.error.message : query.data?.error ?? "unknown error";
    return (
      <View style={styles.root}>
        <View style={styles.bar}>
          <Text style={styles.error}>The review viewer could not start: {reason}</Text>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.root}>
      {(errors.length > 0 || clipboard !== null) && (
        <View style={styles.bar}>
          {clipboard !== null && (
            <Text style={styles.clipboard} numberOfLines={1}>
              Copied: {clipboard}
            </Text>
          )}
          {errors.map((line, index) => (
            <Text key={`${index}-${line}`} style={styles.error} numberOfLines={2}>
              {line}
            </Text>
          ))}
        </View>
      )}
      <ui.HtmlFrame
        ref={frameRef}
        fill
        html={query.data.html}
        onMessage={onMessage}
        onError={onError}
      />
    </View>
  );
}

