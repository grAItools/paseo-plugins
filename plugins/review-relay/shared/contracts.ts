import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const PLUGIN_ID = "review-relay";

export const settingsDefinition = defineSettings({
  id: PLUGIN_ID,
  scope: "host",
  version: 1,
  schema: z.object({
    /** An explicit path to the `review-relay` binary. Empty: look in paseo-vscode, the plugin's downloads, then on PATH. */
    binaryPath: z.string().trim().default(""),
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

/** Sends the threads no message has listed yet, and a held message, then returns to Immediate mode. Also the retry. */
export const submitRpc = defineRpc({
  name: "review.submit",
  input: AgentInput,
  output: z.object({ ok: z.boolean(), sent: z.number().int(), error: z.string().optional() }),
});

/** Review mode: comments are held until the user submits. */
export const startReviewRpc = defineRpc({
  name: "review.start-review",
  input: AgentInput,
  output: z.object({ ok: z.boolean(), error: z.string().optional() }),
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

/** What the settings screen's download button offers: the version and its source. */
export const pinnedReleaseRpc = defineRpc({
  name: "review.pinned-release",
  input: z.object({}),
  output: PinnedRelease,
});

/** The places the binary lookup tries, in its order (dev/docs/review-relay/design.md, "The binary"). */
export const BinarySourceId = z.enum(["setting", "extension", "download", "path"]);
export type BinarySourceId = z.infer<typeof BinarySourceId>;

/**
 * One place the lookup tries, as the settings screen shows it. `found`: a binary there runs and
 * reports `version`; `too-old`: it runs but is older than the plugin supports; `failed`: a file is
 * there but does not run; `missing`: nothing there; `unset`: the binary path setting is empty.
 */
export const BinaryLocation = z.object({
  source: BinarySourceId,
  /** The path, folder or `PATH` this place covers, on the daemon machine. */
  where: z.string(),
  state: z.enum(["found", "too-old", "failed", "missing", "unset"]),
  /** The binary found, or the one that failed to run. */
  path: z.string().optional(),
  /** The `x.y.z` that `review-relay version` printed, or its whole output when it has none. */
  version: z.string().optional(),
  /** Why nothing usable is there. */
  detail: z.string().optional(),
});
export type BinaryLocation = z.infer<typeof BinaryLocation>;

export const BinaryLocations = z.object({
  locations: z.array(BinaryLocation),
  /** The place whose binary the plugin uses, or null when the lookup finds none or fails. */
  used: BinarySourceId.nullable(),
  /** Set when the lookup fails although a binary runs: the first one that runs is too old. */
  error: z.string().optional(),
});
export type BinaryLocations = z.infer<typeof BinaryLocations>;

/** The settings screen's binary status: runs the lookup on request and reports every place it tries. */
export const binaryLocationsRpc = defineRpc({
  name: "review.binary.locations",
  input: z.object({}),
  output: BinaryLocations,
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

/**
 * Starts (or reuses) the review's web viewer and returns its URL for a Paseo browser tab. The
 * browser cannot renew a lease, so this viewer stays held until the plugin stops. Existing callers
 * identify the review by agent; a workspace panel's browser fallback uses workspaceId instead.
 */
export const viewerRpc = defineRpc({
  name: "review.viewer",
  input: z
    .object({
      agentId: z.string().min(1).optional(),
      workspaceId: z.string().min(1).optional(),
      kind: z.enum(["branch", "files"]),
    })
    .refine((input) => input.agentId !== undefined || input.workspaceId !== undefined, {
      message: "agentId or workspaceId is required",
    }),
  output: z.object({ ok: z.boolean(), url: z.string().optional(), error: z.string().optional() }),
});

/** The viewer's view kinds, shared by the pane's RPCs and subscription. */
export const ViewerKind = z.enum(["branch", "files"]);
export type ViewerKind = z.infer<typeof ViewerKind>;

const ViewerTarget = z.object({ workspaceId: z.string().min(1), kind: ViewerKind });

/** The agent currently connected to the review root, or null when nobody is connected. */
export const ViewerAgent = z.object({ id: z.string().min(1), title: z.string().min(1) });
export type ViewerAgent = z.infer<typeof ViewerAgent>;

/**
 * The viewer's page as one HTML string, for a pane's `HtmlFrame` (ADR 0019). The server starts or
 * reuses the viewer for the workspace's review root, fetches `/` and the four files it names, and
 * inlines them (the icon as a `data:` URL) with a shim script before `app.js`.
 */
export const viewerPageRpc = defineRpc({
  name: "review.viewer.page",
  /** A page call acquires a new 90-second lease or recovers an expired one. */
  input: ViewerTarget.extend({ leaseId: z.string().min(1).max(200) }),
  output: z.object({
    ok: z.boolean(),
    /** The whole page, about 220 KB. */
    html: z.string().optional(),
    /** The root's connected agent when the page was built. */
    agent: ViewerAgent.nullable().optional(),
    error: z.string().optional(),
  }),
});

/** Renews a pane lease every 30 seconds, or releases it when the pane unmounts. */
export const viewerLeaseRpc = defineRpc({
  name: "review.viewer.lease",
  input: ViewerTarget.extend({
    leaseId: z.string().min(1).max(200),
    action: z.enum(["renew", "release"]),
  }),
  output: z.object({
    ok: z.boolean(),
    /** False after renewal when the viewer went away; the panel reacquires it through page. */
    running: z.boolean().optional(),
    error: z.string().optional(),
  }),
});

/** A full object id. These become git arguments, so nothing else may pass for one. */
const CommitId = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);

/**
 * A part of the branch's changes to show instead of all of them (ADR 0029): what came after `base`,
 * up to and including `head`, or up to the files on disk when `head` is null. `HEAD` as the base
 * leaves the uncommitted changes alone.
 */
export const ViewerRange = z
  .object({ base: z.union([z.literal("HEAD"), CommitId]), head: CommitId.nullable() })
  .refine(({ base, head }) => base !== "HEAD" || head === null, { message: "nothing comes after HEAD but the files on disk" });
export type ViewerRange = z.infer<typeof ViewerRange>;

/** The two sides of the branch view's diff, which runs from their merge base to the files on disk. */
export const ViewerComparison = z.object({
  /**
   * What the branch is compared with, as Review Relay names it; `commit` is where the diff starts:
   * the merge base, or the base of the range asked for.
   */
  target: z.object({ name: z.string().min(1), commit: z.string() }),
  /** What is checked out: `branch` is null on a detached HEAD, `commit` is HEAD. */
  source: z.object({ branch: z.string().nullable(), commit: z.string(), uncommitted: z.boolean() }),
  /** Commits from there to HEAD, or to the end of the range asked for. */
  commits: z.number().int().nonnegative(),
  /** The range asked for is no longer part of the branch, as after a rebase. */
  gone: z.boolean(),
});
export type ViewerComparison = z.infer<typeof ViewerComparison>;

/** One `/v1` request forwarded to the viewer (the page's own traffic, bridged over plugin RPC). */
export const viewerRequestRpc = defineRpc({
  name: "review.viewer.request",
  input: ViewerTarget.extend({
    method: z.enum(["GET", "PUT", "POST", "PATCH", "DELETE"]),
    /** Path with query, always starting `/v1/`. */
    path: z.string().min(1),
    /** The JSON body the page sent, if any. */
    body: z.unknown().optional(),
    /** Branch view only: the part of the branch's changes the pane shows. Left out for all of them. */
    range: ViewerRange.optional(),
  }),
  output: z.object({
    /** The viewer's HTTP status; a bridge failure itself is an RPC error. */
    status: z.number().int(),
    /** The viewer's answer body: parsed JSON when it is JSON, text otherwise. */
    body: z.unknown(),
    /**
     * With a file list (`GET /v1/files`) only: what that list compares, or null when it compares
     * nothing (the files view) or git failed. Left out while git has not answered yet.
     */
    comparison: ViewerComparison.nullable().optional(),
  }),
});

/** One commit of the branch, with the parent that a range starting at this commit has as its base. */
export const BranchCommit = z.object({
  commit: CommitId,
  parent: CommitId,
  subject: z.string(),
  /** Committer date, ISO 8601. */
  date: z.string(),
});
export type BranchCommit = z.infer<typeof BranchCommit>;

/** The branch's own commits, newest first, for the pane's commit picker (ADR 0029). */
export const viewerCommitsRpc = defineRpc({
  name: "review.viewer.commits",
  input: z.object({ workspaceId: z.string().min(1) }),
  output: z.object({
    ok: z.boolean(),
    commits: z.array(BranchCommit).optional(),
    /** The branch has older commits that are not listed. */
    more: z.boolean().optional(),
    error: z.string().optional(),
  }),
});

/** One viewer event, or the connected agent after it changes. */
export const ViewerEvent = z.object({
  name: z.enum(["open", "state", "navigate", "agent"]),
  /** `navigate` carries its location; `agent` carries ViewerAgent or null; the others carry nothing. */
  data: z.unknown().optional(),
});
export type ViewerEvent = z.infer<typeof ViewerEvent>;

/**
 * The viewer's event stream for one root and kind, relayed from `/v1/events` SSE. It starts no
 * viewer: it waits until `review.viewer.page` has started one, and follows a restarted one.
 */
export const viewerEventsSubscription = defineSubscription({
  name: "review.viewer.events",
  input: ViewerTarget,
  event: ViewerEvent,
});

export const ReviewStatus = z.object({
  connected: z.boolean(),
  root: z.string().optional(),
  /** Threads whose last comment is from a human and which are not resolved. */
  waiting: z.number().int(),
  /** Waiting threads that no message has listed yet. */
  unsent: z.number().int(),
  /** The overall comment changed since the last message and is not blank. */
  overallUnsent: z.boolean(),
  /** The watcher for the root is attached. */
  online: z.boolean(),
  binary: z.string().optional(),
  version: z.string().optional(),
  tmpdir: z.string(),
  mode: z.enum(["immediate", "review"]),
  /**
   * The plugin's message is held: the user stopped the agent's turn, and Paseo keeps queued messages
   * until the next one. Submit, or a new comment in Immediate mode, sends what is still waiting.
   */
  held: z.boolean().optional(),
  /** A send or the watcher failed; Submit retries. */
  failed: z.boolean().optional(),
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
