import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const PLUGIN_ID = "review-relay";

export const settingsDefinition = defineSettings({
  id: PLUGIN_ID,
  scope: "host",
  version: 1,
  schema: z.object({
    /** An explicit path to the `review-relay` binary. Empty: look in paseo-vscode, then on PATH. */
    binaryPath: z.string().trim().default(""),
    /** auto: notify after a quiet period. manual: only "Send now" sends. */
    mode: z.enum(["auto", "manual"]).default("auto"),
    /** Seconds without comment changes before a notification is sent. */
    /** 0 sends each change at once; a change while that message is still queued merges into it. */
    quietSeconds: z.number().int().min(0).max(600).default(30),
    /** Upper bound, from the first change, on how long the quiet timer can wait. */
    maxWaitSeconds: z.number().int().min(10).max(1800).default(120),
  }),
});
export type Settings = z.output<typeof settingsDefinition.schema>;

const AgentInput = z.object({ agentId: z.string().min(1) });

/** Starts the lazy restore. The client calls it once as each app loads. */
export const helloRpc = defineRpc({
  name: "review.hello",
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
});

export const connectRpc = defineRpc({
  name: "review.connect",
  input: AgentInput,
  output: z.object({
    ok: z.boolean(),
    root: z.string().optional(),
    /** Title (or id) of the agent the review was moved from. */
    movedFrom: z.string().optional(),
    error: z.string().optional(),
  }),
});

export const disconnectRpc = defineRpc({
  name: "review.disconnect",
  input: AgentInput,
  output: z.object({ ok: z.boolean(), error: z.string().optional() }),
});

export const sendNowRpc = defineRpc({
  name: "review.send-now",
  input: AgentInput,
  output: z.object({ ok: z.boolean(), sent: z.number().int(), error: z.string().optional() }),
});

/** `/review-relay` with an argument it doesn't know: the server says so in the chat. */
export const usageRpc = defineRpc({
  name: "review.usage",
  input: AgentInput.extend({ arg: z.string() }),
  output: z.object({ ok: z.boolean() }),
});

/** The pinned Review Relay release, for the settings screen's download button. */
export const PinnedRelease = z.object({
  version: z.string(),
  /** Where the download would come from: "github.com/statiolake/review-relay", or the override. */
  source: z.string(),
});
export type PinnedRelease = z.infer<typeof PinnedRelease>;

/** The settings screen's button: what version is on offer and where it would come from. */
export const pinnedReleaseRpc = defineRpc({
  name: "review.pinned-release",
  input: z.object({}),
  output: PinnedRelease,
});

/**
 * `/review-relay install` and the settings screen's button: downloads the pinned release. The
 * download happens only on this explicit request, never on its own. `agentId` is set by the
 * slash command, whose answer is a chat row; the settings screen sends none.
 */
export const installRpc = defineRpc({
  name: "review.install",
  input: z.object({ agentId: z.string().optional() }),
  output: z.object({
    ok: z.boolean(),
    version: z.string().optional(),
    path: z.string().optional(),
    error: z.string().optional(),
  }),
});

/** Starts (or reuses) the review's web viewer and returns its URL, to open in a Paseo browser tab. */
export const viewerRpc = defineRpc({
  name: "review.viewer",
  input: AgentInput.extend({ kind: z.enum(["branch", "files"]) }),
  output: z.object({ ok: z.boolean(), url: z.string().optional(), error: z.string().optional() }),
});

export const ReviewStatus = z.object({
  connected: z.boolean(),
  root: z.string().optional(),
  /** Threads whose last comment is from a human and which are not resolved. */
  waiting: z.number().int(),
  /** The watcher for the root is attached. */
  online: z.boolean(),
  binary: z.string().optional(),
  version: z.string().optional(),
  tmpdir: z.string(),
  mode: z.enum(["auto", "manual"]),
  /** Set when a notified thread has had no answer for more than 10 minutes (auto mode only). */
  unansweredMinutes: z.number().int().optional(),
  /**
   * The plugin's message is held: the user stopped the agent's turn, and Paseo keeps queued messages
   * until the next one. Send now or a new comment sends what is still waiting; the plugin's timers
   * never release it.
   */
  held: z.boolean().optional(),
  /** The last error for this agent or its root, if any. */
  error: z.string().optional(),
});
export type ReviewStatus = z.infer<typeof ReviewStatus>;

export const statusRpc = defineRpc({
  name: "review.status",
  input: AgentInput,
  output: ReviewStatus,
});

/**
 * The plugin's chat rows. Drawn by the client's timeline renderer. The app (0.21.5) only accepts
 * renderer kinds matching /^[a-z][a-z0-9-]*$/ and refuses the whole client entry otherwise.
 */
export const TIMELINE_KIND = "review-relay-event";
export const TIMELINE_VERSION = 1;
export const TimelineRow = z.object({
  level: z.enum(["info", "error"]),
  text: z.string(),
});
export type TimelineRow = z.infer<typeof TimelineRow>;
