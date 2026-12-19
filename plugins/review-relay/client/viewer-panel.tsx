// The review viewer as a workspace pane (ADR 0019, option B2). The viewer page comes from the
// plugin server as one HTML string and runs in the SDK's `HtmlFrame`; its `/v1` requests and SSE
// events cross the frame boundary as postMessages that this component bridges to the plugin's RPCs
// and event subscription. The browser-tab viewer (viewer-screen.tsx) stays as the fallback for
// apps without `HtmlFrame`.
//
// The page load does NOT go through React Query: a workspace panel's tree may not carry a
// QueryClient (unconfirmed for panels; the SDK supplies none itself), and a query whose queryFn
// never settles shows the spinner forever. The RPC is called directly with local state and a
// 20 s bound, so a wedged load becomes a diagnosable error. Every lifecycle step logs with a
// `[review-relay pane]` prefix, which the spike harness captures from the page console.
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import * as ui from "@getpaseo/plugin/client/ui";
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

/** A page load that has not answered within this long becomes an error, not an endless spinner. */
const PAGE_TIMEOUT_MS = 20_000;

type PageState =
  | { status: "loading" }
  | { status: "ok"; html: string; ms: number }
  | { status: "error"; error: string; ms: number };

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
export function ViewerPanel({ theme, layout, workspaceId, params, tab }: PluginWorkspacePanelProps<ViewerPanelParams>) {
  const kind: ViewerKind = params.kind ?? "branch";
  const frameRef = useRef<ui.HtmlFrameHandle | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [clipboard, setClipboard] = useState<string | null>(null);
  const [pageState, setPageState] = useState<PageState>({ status: "loading" });
  const page = useRpc(viewerPageRpc);
  // useRpc may return a new function each render: keep the effect keyed on the inputs only.
  const pageRef = useRef(page);
  pageRef.current = page;
  const request = useRpc(viewerRequestRpc);

  useEffect(() => {
    tab.setTitle(kind === "branch" ? "Review" : "Review (all files)");
    return () => {
      tab.setTitle(null);
    };
  }, [kind, tab]);

  // The page load: one direct RPC, bounded, observable. Not React Query (see the header).
  useEffect(() => {
    let active = true;
    const startedAt = performance.now();
    setPageState({ status: "loading" });
    console.log(`[review-relay pane] page request: workspace ${workspaceId}, kind ${kind}`);
    const timeout = setTimeout(() => {
      if (!active) return;
      const ms = Math.round(performance.now() - startedAt);
      console.error(`[review-relay pane] page request gave no answer in ${PAGE_TIMEOUT_MS / 1000} s`);
      setPageState({ status: "error", error: `no answer from review.viewer.page in ${PAGE_TIMEOUT_MS / 1000} s`, ms });
    }, PAGE_TIMEOUT_MS);
    pageRef.current({ workspaceId, kind }).then(
      (answer) => {
        if (!active) return;
        clearTimeout(timeout);
        const ms = Math.round(performance.now() - startedAt);
        if (answer.ok && answer.html) {
          console.log(`[review-relay pane] page resolved in ${ms} ms (${Math.round(answer.html.length / 1024)} KB)`);
          setPageState({ status: "ok", html: answer.html, ms });
        } else {
          console.error(`[review-relay pane] page failed in ${ms} ms: ${answer.error ?? "no html"}`);
          setPageState({ status: "error", error: answer.error ?? "the viewer returned no page", ms });
        }
      },
      (error: unknown) => {
        if (!active) return;
        clearTimeout(timeout);
        const ms = Math.round(performance.now() - startedAt);
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[review-relay pane] page rejected in ${ms} ms: ${message}`);
        setPageState({ status: "error", error: message, ms });
      },
    );
    return () => {
      active = false;
      clearTimeout(timeout);
    };
  }, [workspaceId, kind]);

  const subscription = useSubscription(viewerEventsSubscription, { workspaceId, kind }, (event) => {
    frameRef.current?.postMessage({ v: 1, type: "event", name: event.name, ...(event.data === undefined ? {} : { data: event.data }) });
  });

  const pushError = useCallback((line: string) => {
    setErrors((current) => [...current.slice(-4), line]);
  }, []);

  // The subscription's state changes are pane lifecycle too: report from an effect, never render.
  useEffect(() => {
    if (subscription.status === "connecting") console.log("[review-relay pane] events connecting");
    else if (subscription.status === "live") console.log("[review-relay pane] events live");
    else if (subscription.status === "closed") console.log("[review-relay pane] events closed");
    else console.error(`[review-relay pane] events error: ${subscription.error.message}`);
    if (subscription.status === "error") pushError(`events: ${subscription.error.message}`);
  }, [subscription, pushError]);

  /** The page's messages: hello, bridged requests, clipboard. */
  const onMessage = useCallback(
    (message: unknown) => {
      const decoded = message as PageMessage;
      if (!decoded || decoded.v !== 1) return;
      if (decoded.type === "hello") {
        console.log("[review-relay pane] frame said hello; answering ready");
        frameRef.current?.postMessage({ v: 1, type: "ready" });
        return;
      }
      if (decoded.type === "clipboard") {
        // The frame's sandbox has no clipboard API (the shim installs a stand-in); the host copies.
        console.log(`[review-relay pane] clipboard: ${decoded.text.slice(0, 80)}`);
        void ui
          .copyText(decoded.text)
          .then(() => setClipboard(decoded.text))
          .catch((error: unknown) => pushError(`clipboard: ${error instanceof Error ? error.message : String(error)}`));
        return;
      }
      if (decoded.type === "request") {
        // The page polls GETs every 1.5 s; log the writes, not the polls.
        if (decoded.method !== "GET") console.log(`[review-relay pane] request ${decoded.method} ${decoded.path}`);
        void request({ workspaceId, kind, method: decoded.method as "GET", path: decoded.path, ...(decoded.body === undefined ? {} : { body: decoded.body }) })
          .then((answer) => {
            const response: HostMessage = { v: 1, type: "response", id: decoded.id, status: answer.status, body: answer.body };
            for (const piece of shard(response)) frameRef.current?.postMessage(piece);
          })
          .catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            console.error(`[review-relay pane] request ${decoded.method} ${decoded.path} failed: ${message}`);
            const failure: HostMessage = { v: 1, type: "error", id: decoded.id, message };
            for (const piece of shard(failure)) frameRef.current?.postMessage(piece);
          });
      }
    },
    [kind, pushError, request, workspaceId],
  );

  const onError = useCallback(
    (event: ui.HtmlFrameErrorEvent) => {
      console.error(`[review-relay pane] frame ${event.type}: ${event.message}`);
      pushError(`${event.type}: ${event.message}`);
    },
    [pushError],
  );

  const onLoad = useCallback(() => {
    console.log("[review-relay pane] frame loaded");
  }, []);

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

  if (pageState.status === "loading") {
    return (
      <View style={styles.root}>
        <ui.Loading />
      </View>
    );
  }

  if (pageState.status === "error") {
    return (
      <View style={styles.root}>
        <View style={styles.bar}>
          <Text style={styles.error}>The review viewer could not start: {pageState.error}</Text>
          <Text style={styles.clipboard}>
            workspace {workspaceId}, kind {kind}, {pageState.ms} ms
          </Text>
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
        html={pageState.html}
        onMessage={onMessage}
        onError={onError}
        onLoad={onLoad}
      />
    </View>
  );
}
