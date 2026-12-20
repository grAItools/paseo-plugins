// The review viewer as a workspace pane (ADR 0019, option B2). The binary's own page runs in an
// HtmlFrame; its /v1 traffic crosses plugin RPC. Leases stop unused viewers, a failed request or
// renewal reloads the page once per failure burst, and older apps can open the browser fallback.
//
// Page loading deliberately does not use React Query: useQuery stayed pending in a workspace panel
// in the real-app checks. Keep useRpc functions in refs so effects are keyed only on their inputs.
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import * as ui from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { z } from "zod";
import {
  viewerEventsSubscription,
  viewerLeaseRpc,
  viewerPageRpc,
  viewerRequestRpc,
  viewerRpc,
  type ViewerAgent,
  type ViewerKind,
} from "../shared/contracts.ts";
import { viewerErrorAdvice } from "./viewer-errors.ts";
import { ViewerHandshake } from "./viewer-handshake.ts";
import { viewerFrameTheme, type ViewerFrameTheme } from "./viewer-theme.ts";

/** Panel params: `{}` is valid, so the pane shows in the "+" launcher. */
export const viewerPanelParams = z.object({ kind: z.enum(["branch", "files"]).default("branch") });
export type ViewerPanelParams = z.output<typeof viewerPanelParams>;

const PAGE_TIMEOUT_MS = 20_000;
const LEASE_RENEW_MS = 30_000;

type PageState =
  | { status: "loading" }
  | { status: "ok"; html: string; generation: number }
  | { status: "error"; error: string; ms: number };

type PageMessage =
  | { v: 1; type: "hello" }
  | { v: 1; type: "request"; id: number; method: string; path: string; body?: unknown }
  | { v: 1; type: "clipboard"; text: string };

type HostMessage =
  | { v: 1; type: "ready"; theme: ViewerFrameTheme }
  | { v: 1; type: "theme"; theme: ViewerFrameTheme }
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

export function ViewerPanel({
  theme,
  layout,
  workspaceId,
  params,
  tab,
  navigation,
}: PluginWorkspacePanelProps<ViewerPanelParams>) {
  const kind: ViewerKind = params.kind ?? "branch";
  const frameRef = useRef<ui.HtmlFrameHandle | null>(null);
  const handshakeRef = useRef(new ViewerHandshake());
  const frameOutboxRef = useRef<{ frame: ui.HtmlFrameHandle; message: HostMessage }[]>([]);
  const mountedRef = useRef(true);
  const loadSequenceRef = useRef(0);
  const recoveryAttemptedRef = useRef(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [clipboard, setClipboard] = useState<string | null>(null);
  const [browserError, setBrowserError] = useState<string | null>(null);
  const [browserBusy, setBrowserBusy] = useState(false);
  const [agent, setAgent] = useState<ViewerAgent | null>(null);
  const [pageState, setPageState] = useState<PageState>({ status: "loading" });
  const [leaseBase] = useState(() => `pane-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);
  const leaseId = `${leaseBase}:${kind}`;
  const hasFrame = ui.HtmlFrame != null;
  const openBrowser = navigation?.openBrowser;

  const page = useRpc(viewerPageRpc);
  const pageRef = useRef(page);
  pageRef.current = page;
  const lease = useRpc(viewerLeaseRpc);
  const leaseRef = useRef(lease);
  leaseRef.current = lease;
  const browserViewer = useRpc(viewerRpc);
  const browserViewerRef = useRef(browserViewer);
  browserViewerRef.current = browserViewer;
  const request = useRpc(viewerRequestRpc);
  const frameTheme = useMemo(() => viewerFrameTheme(theme), [theme]);
  const themeRef = useRef(frameTheme);
  themeRef.current = frameTheme;

  // The initial srcdoc can say hello before React attaches HtmlFrame's imperative handle. Capture
  // both events, then send ready once; a fresh page generation repeats this handshake.
  const postToFrame = useCallback((frame: ui.HtmlFrameHandle, message: HostMessage) => {
    if (handshakeRef.current.ready) frame.postMessage(message);
    else frameOutboxRef.current.push({ frame, message });
  }, []);
  const sendReady = useCallback(() => {
    const frame = frameRef.current;
    if (!frame || !handshakeRef.current.claimReady()) return;
    frame.postMessage({ v: 1, type: "ready", theme: themeRef.current });
    for (const pending of frameOutboxRef.current.splice(0)) {
      if (pending.frame === frame) frame.postMessage(pending.message);
    }
  }, []);
  const setFrameRef = useCallback((handle: ui.HtmlFrameHandle | null) => {
    frameRef.current = handle;
    handshakeRef.current.setAttached(handle !== null);
    sendReady();
  }, [sendReady]);

  const pushError = useCallback((line: string) => {
    setErrors((current) => [...current.slice(-2), line]);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    tab.setTitle(kind === "branch" ? "Review" : "Review (all files)");
    return () => {
      tab.setTitle(null);
    };
  }, [kind, tab]);

  const loadPage = useCallback(() => {
    if (!hasFrame) return;
    const sequence = ++loadSequenceRef.current;
    const startedAt = performance.now();
    handshakeRef.current.reset();
    frameOutboxRef.current = [];
    setPageState({ status: "loading" });
    setBrowserError(null);
    const timeout = setTimeout(() => {
      if (!mountedRef.current || loadSequenceRef.current !== sequence) return;
      setPageState({
        status: "error",
        error: `no answer from review.viewer.page in ${PAGE_TIMEOUT_MS / 1000} s`,
        ms: Math.round(performance.now() - startedAt),
      });
    }, PAGE_TIMEOUT_MS);
    pageRef.current({ workspaceId, kind, leaseId }).then(
      (answer) => {
        if (!mountedRef.current || loadSequenceRef.current !== sequence) return;
        clearTimeout(timeout);
        if (answer.ok && answer.html) {
          setAgent(answer.agent ?? null);
          setPageState({ status: "ok", html: answer.html, generation: sequence });
        } else {
          setPageState({
            status: "error",
            error: answer.error ?? "the viewer returned no page",
            ms: Math.round(performance.now() - startedAt),
          });
        }
      },
      (error: unknown) => {
        if (!mountedRef.current || loadSequenceRef.current !== sequence) return;
        clearTimeout(timeout);
        setPageState({
          status: "error",
          error: error instanceof Error ? error.message : String(error),
          ms: Math.round(performance.now() - startedAt),
        });
      },
    );
  }, [hasFrame, kind, leaseId, workspaceId]);

  const recover = useCallback(() => {
    // Many polls can fail together. One page call covers the burst; a successful bridged request
    // rearms recovery for a later burst. A failed recovery stays as an error, never a retry loop.
    if (recoveryAttemptedRef.current) return;
    recoveryAttemptedRef.current = true;
    loadPage();
  }, [loadPage]);
  const recoverRef = useRef(recover);
  recoverRef.current = recover;

  // The page acquires the lease initially. Renewals do not restart a dead process: false takes the
  // same one-shot recovery path as a failed request. Unmount releases this pane's lease only.
  useEffect(() => {
    if (!hasFrame) return;
    let active = true;
    const renew = () => {
      void leaseRef.current({ workspaceId, kind, leaseId, action: "renew" }).then(
        (answer) => {
          if (!active) return;
          if (answer.ok && answer.running === false) recoverRef.current();
          else if (!answer.ok) pushError(`viewer lease: ${answer.error ?? "renewal failed"}`);
        },
        (error: unknown) => {
          if (active) pushError(`viewer lease: ${error instanceof Error ? error.message : String(error)}`);
        },
      );
    };
    const timer = setInterval(renew, LEASE_RENEW_MS);
    return () => {
      active = false;
      clearInterval(timer);
      void leaseRef.current({ workspaceId, kind, leaseId, action: "release" }).catch((error: unknown) => {
        console.warn(`[review-relay] viewer lease release failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    };
  }, [hasFrame, kind, leaseId, pushError, workspaceId]);

  const subscription = useSubscription(viewerEventsSubscription, { workspaceId, kind }, (event) => {
    if (event.name === "agent") {
      setAgent((event.data as ViewerAgent | null | undefined) ?? null);
      return;
    }
    const frame = frameRef.current;
    if (!frame) return;
    postToFrame(frame, {
      v: 1,
      type: "event",
      name: event.name,
      ...(event.data === undefined ? {} : { data: event.data }),
    });
  });

  useEffect(() => {
    if (!hasFrame) return;
    recoveryAttemptedRef.current = false;
    loadPage();
    return () => {
      loadSequenceRef.current += 1;
    };
  }, [hasFrame, loadPage]);

  useEffect(() => {
    if (subscription.status === "error") {
      pushError(`events: ${subscription.error.message}`);
    }
  }, [pushError, subscription]);

  useEffect(() => {
    const frame = frameRef.current;
    if (frame) postToFrame(frame, { v: 1, type: "theme", theme: frameTheme });
  }, [frameTheme, postToFrame]);

  const retry = useCallback(() => {
    recoveryAttemptedRef.current = false;
    loadPage();
  }, [loadPage]);

  const openBrowserFallback = useCallback(() => {
    if (!openBrowser || browserBusy) return;
    setBrowserBusy(true);
    setBrowserError(null);
    void browserViewerRef.current({ workspaceId, kind }).then(
      (answer) => {
        if (!mountedRef.current) return;
        setBrowserBusy(false);
        if (!answer.ok || !answer.url) {
          setBrowserError(answer.error ?? "The browser viewer returned no URL.");
          return;
        }
        try {
          openBrowser({ url: answer.url, workspaceId });
        } catch (error) {
          setBrowserError(error instanceof Error ? error.message : String(error));
        }
      },
      (error: unknown) => {
        if (!mountedRef.current) return;
        setBrowserBusy(false);
        setBrowserError(error instanceof Error ? error.message : String(error));
      },
    );
  }, [browserBusy, kind, openBrowser, workspaceId]);

  const onMessage = useCallback(
    (message: unknown) => {
      const decoded = message as PageMessage;
      if (!decoded || decoded.v !== 1) return;
      if (decoded.type === "hello") {
        handshakeRef.current.noteHello();
        sendReady();
        return;
      }
      if (decoded.type === "clipboard") {
        void ui
          .copyText(decoded.text)
          .then(() => setClipboard(decoded.text))
          .catch((error: unknown) => pushError(`clipboard: ${error instanceof Error ? error.message : String(error)}`));
        return;
      }
      if (decoded.type === "request") {
        const targetFrame = frameRef.current;
        const sequence = loadSequenceRef.current;
        void request({
          workspaceId,
          kind,
          method: decoded.method as "GET",
          path: decoded.path,
          ...(decoded.body === undefined ? {} : { body: decoded.body }),
        })
          .then((answer) => {
            if (loadSequenceRef.current === sequence) recoveryAttemptedRef.current = false;
            const response: HostMessage = {
              v: 1,
              type: "response",
              id: decoded.id,
              status: answer.status,
              body: answer.body,
            };
            if (targetFrame) for (const piece of shard(response)) postToFrame(targetFrame, piece);
          })
          .catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            const failure: HostMessage = { v: 1, type: "error", id: decoded.id, message };
            if (targetFrame) for (const piece of shard(failure)) postToFrame(targetFrame, piece);
            if (loadSequenceRef.current === sequence) recoverRef.current();
          });
      }
    },
    [kind, postToFrame, pushError, request, sendReady, workspaceId],
  );

  const onLoad = useCallback(() => {
    const sequence = loadSequenceRef.current;
    // HtmlFrame resets its own outbox from a passive effect. Let that effect run before sending.
    setTimeout(() => {
      if (loadSequenceRef.current !== sequence) return;
      handshakeRef.current.noteLoaded();
      sendReady();
    }, 0);
  }, [sendReady]);

  const onError = useCallback(
    (event: ui.HtmlFrameErrorEvent) => {
      console.warn(`[review-relay] viewer frame ${event.type}: ${event.message}`);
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
      bar: {
        padding: layout.compact ? 8 : 12,
        gap: 8,
        backgroundColor: colors.surface1,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
      },
      row: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8 },
      error: { color: colors.statusDanger, fontSize: small },
      detail: { color: colors.foregroundMuted, fontSize: small },
      message: { color: colors.foreground, fontSize: size },
      agent: { color: agent ? colors.accent : colors.foregroundMuted, fontSize: small, fontWeight: "600" as const },
      button: {
        alignSelf: "flex-start" as const,
        backgroundColor: colors.surface2,
        borderColor: colors.border,
        borderRadius: 6,
        borderWidth: 1,
        paddingHorizontal: 12,
        paddingVertical: 7,
      },
      buttonText: { color: colors.foreground, fontSize: small, fontWeight: "600" as const },
    }),
    [agent, colors, layout.compact, size, small],
  );

  const agentChip = (
    <Pressable
      accessibilityRole={agent && openAgentAvailable(navigation) ? "button" : "text"}
      accessibilityLabel={agent ? `Connected to ${agent.title}` : "No agent connected. Run /review-relay in an agent."}
      disabled={!agent || !openAgentAvailable(navigation)}
      onPress={() => {
        if (agent && openAgentAvailable(navigation)) navigation.openAgent({ agentId: agent.id });
      }}
    >
      <Text style={styles.agent}>
        {agent ? `Connected to ${agent.title}` : "No agent connected. Run /review-relay in an agent."}
      </Text>
    </Pressable>
  );

  if (!hasFrame) {
    return (
      <View style={styles.root}>
        <View style={styles.bar}>
          <Text style={styles.message}>This Paseo version has no HtmlFrame, so the review viewer cannot show here.</Text>
          {openBrowser ? (
            <Pressable accessibilityRole="button" disabled={browserBusy} onPress={openBrowserFallback} style={styles.button}>
              <Text style={styles.buttonText}>{browserBusy ? "Opening…" : "Open in browser tab"}</Text>
            </Pressable>
          ) : (
            <Text style={styles.detail}>Browser tabs need the Paseo desktop app. Use a newer app to open the pane.</Text>
          )}
          {browserError && <Text selectable style={styles.error}>{browserError}</Text>}
        </View>
      </View>
    );
  }

  if (pageState.status === "loading") {
    return (
      <View style={styles.root}>
        <View style={styles.bar}>{agentChip}</View>
        <ui.Loading />
      </View>
    );
  }

  if (pageState.status === "error") {
    const advice = viewerErrorAdvice(pageState.error);
    return (
      <View style={styles.root}>
        <View style={styles.bar}>
          {agentChip}
          <Text style={styles.error}>{advice.title}</Text>
          <Text style={styles.message}>{advice.action}</Text>
          <Text selectable style={styles.detail}>{pageState.error}</Text>
          <View style={styles.row}>
            <Pressable accessibilityRole="button" onPress={retry} style={styles.button}>
              <Text style={styles.buttonText}>Retry</Text>
            </Pressable>
            {openBrowser && (
              <Pressable
                accessibilityRole="button"
                disabled={browserBusy}
                onPress={openBrowserFallback}
                style={styles.button}
              >
                <Text style={styles.buttonText}>{browserBusy ? "Opening…" : "Open in browser tab"}</Text>
              </Pressable>
            )}
          </View>
          {browserError && <Text selectable style={styles.error}>{browserError}</Text>}
          <Text style={styles.detail}>Workspace {workspaceId} · {kind} view · {pageState.ms} ms</Text>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.root}>
      <View style={styles.bar}>
        {agentChip}
        {clipboard !== null && (
          <Text style={styles.detail} numberOfLines={1}>Copied: {clipboard}</Text>
        )}
        {errors.map((line, index) => (
          <Text key={`${index}-${line}`} style={styles.error} numberOfLines={2}>{line}</Text>
        ))}
      </View>
      <ui.HtmlFrame
        key={pageState.generation}
        ref={setFrameRef}
        fill
        html={pageState.html}
        onMessage={onMessage}
        onError={onError}
        onLoad={onLoad}
      />
    </View>
  );
}

/** Older hosts omit navigation entirely or only part of it. */
function openAgentAvailable(
  navigation: PluginWorkspacePanelProps["navigation"],
): navigation is NonNullable<PluginWorkspacePanelProps["navigation"]> {
  return typeof navigation?.openAgent === "function";
}
