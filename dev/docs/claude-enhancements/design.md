# Design

A Paseo plugin for Claude Code agents with two switches: the **entrypoint label**, which starts Claude Code with
`CLAUDE_CODE_ENTRYPOINT=Paseo`, and the **usage guard**, which pauses running Claude agents before the usage limit and
restarts them after the reset. The guard is described in its own section below.

This document describes how the plugin works now. The reasons for each choice are in the [decision
records](README.md#decision-records).

## Entrypoint label

Why the label exists and why it is off by default: [ADR 0001](adr/0001-label-sessions-as-paseo.md).

While the switch is on, `agent.open.before` adds `CLAUDE_CODE_ENTRYPOINT=Paseo` for provider `claude` and keeps the rest
of the environment, so other plugins can add variables there too. Checked on 2026-12-02 with Auto Compact for Claude: a
new session had the label and that plugin's `CLAUDE_CODE_PLUGIN_DIRS`.

- The hook is registered only while the switch is on, and added 2 s after the plugin starts ([ADR
  0003](adr/0003-open-hook-only-while-label-on.md)). Turning the switch on or off, and a plugin start, stop or reload
  while the label is on, reopen every open session. In Paseo 0.21.6 and 0.22.1, not in 0.19.3, a session with a turn
  running, or with background shells, monitors or subagents, is reopened only at its first prompt after that work ends
  (`agent-manager.js`, `needsPluginSessionReload`), so the label reaches it later. If `label on` is missing from the
  log after a start, toggle the switch.
- In both `sdk-cli` to `Paseo` reopens found in the transcripts on 2026-12-02, the earlier prefix was read from the
  cache.
- **The auto-compact window.** In Claude Code 2.1.334's code the default of about 400k tokens applies only to known
  entrypoints, so a custom label may lose it. This was read, not measured. An `autoCompactWindow` set for each model in
  `~/.claude/settings.json` should not be affected.
- **The label does not bring back `idleCompaction`.** Claude Code runs that only in interactive sessions and for a fixed
  list of entrypoints, and neither `sdk-cli` nor `Paseo` is on it (read in the same code).

## Settings

A `defineSettings` document in host scope: `labelEnabled` (false) and the guard's keys, below. Only client code can
write settings, so a small settings screen edits it. The version is still 1: settings saved by 0.1.x have three more
keys, which the schema drops ([ADR 0004](adr/0004-remove-idle-compaction.md)), and the guard's keys have defaults, so a
saved label choice survives both updates. Settings that are invalid when read leave the label as it is, off after a
start.

## Usage guard (0.3.0, subagents and compaction reserve in 0.4.0)

The goal: running Claude agents should not hit the subscription's 5-hour or weekly limit mid-turn, and should carry on
by themselves after the reset, at as low a cost as possible. The decisions behind it are ADRs 0005 to 0012.

### Reading usage without disturbing anyone

Paseo has a built-in Claude usage source. It reads the OAuth usage endpoint with the Claude Code login, keeps a cache,
backs off on a 429, and merges into that cache the `rate_limit_event` that Claude Code sends once per query, after its
first API response. The cache lasts 15 minutes in Paseo 0.21.6 and 0.22.1, and five in 0.19.3 ([ADR
0013](adr/0013-age-polled-readings-by-paseos-cache.md)). Read in `@getpaseo/server` 0.19.3, 0.21.6 and 0.22.1:
`builtin-plugins/claude-usage-source`, `providers/claude/rate-limit-usage.js`, `plugins/usage-sources/index.js`, and
the comment in `providers/claude/agent.js`.

- The guard subscribes to `status.usage_report_changed` while it is on. Paseo sends it for a merged `rate_limit_event`,
  not after its own fetches, so a push comes roughly when an agent starts a turn. This costs no request. In 0.21.6 and
  0.22.1 it also announces a report that turned to an error, which the guard ignores.
- During long turns no push comes. When the reading is five minutes old while Claude agents run, and before a restart,
  the guard calls `paseo.providers.listUsage()`, at most every five minutes. That answers from the cache, or refetches
  the usage endpoint once the cache is 15 minutes old, as the Usage panel does, whether the panel is open or not. So
  while agents run the guard costs at most one usage request every 15 minutes, and the call also refreshes the other
  automatic usage sources.
- `listUsage` is Paseo's legacy list: it gives no fetch time per source, only the oldest of all sources. The guard dates
  a polled reading by that oldest time, but never earlier than 15 minutes ago, the most the cache can hold; when
  another source's fetch is older, a fresh Claude reading looks 15 minutes old, so the guard pauses early. Between
  polls it ages up to five more minutes, so a reading counts as stale, and the guard warns instead of acting, only past
  25 minutes.
- A poll that fails or has no Claude report keeps the last reading, which then ages into that warning. A 429 does not
  show as either: for 30 minutes after one, Paseo answers with the last good report, marked `available` and dated at
  the failed attempt (`fetchId`, `TRANSIENT_BACKOFF_GRACE_MS`). The fields that tell it apart (`successfulAt`,
  `refreshDeferred`) are not in the legacy list, and the plugin API offers no other. So a reading can be older than it
  looks by up to 30 minutes, until pushes resume.
- A push stamps the whole report as fresh, though Claude Code's event names one window; the other window's numbers may
  be older than they look, by up to the 15-minute cache.
- Why the guard reads Paseo's cache and not `/usage`: [ADR 0006](adr/0006-read-usage-from-paseo.md).

Several Claude logins: each window keeps the fullest login, so all agents pause for the first login to run out. The
merged reading is as old as its oldest login, so a login whose pushes stopped makes the guard poll, and does not leave
the reading stale.

### The threshold

For each window that has not reset yet, the guard measures the burn rate `r`, in % per minute: the larger of the usage
divided by the time since the window began, and a least-squares slope over the last 20 minutes when their readings span
at least five. Usage comes in whole percents, so a short slope alone read 0 %/min in a live check while three agents
were working.

- **Adaptive** (default): the threshold is `100 − r × (age of the reading + 5 min of wind-down) − (1 + 0.5 × running
  agents and subagents)%`, the margin capped at 5%, the threshold held between 50% and 98%. When the reset comes more
  than 50 minutes after the agents stop (now plus the wind-down), the reserve also keeps one compaction for each running
  agent and subagent, each costing 2 minutes of its share of the burn rate: `agents × (r / agents) × 2 min`, that is `2
  min × r`, since the rate already grows with the number of agents. Subagents are stopped rather than compacted; their
  share stays as margin. Where the 2 min come from: [ADR 0012](adr/0012-reserve-a-compaction-per-agent.md). The status
  shows this part of the reserve. The guard pauses when the usage reaches the threshold and the projected run-out comes
  before the reset (or the usage is at 98%). Why it is adaptive: [ADR 0007](adr/0007-adaptive-threshold.md).
- **Fixed**: pauses at the percent set: the screen offers 70–97%, the settings accept 50–99%.

Both need work, and the reset more than five minutes away. Work counts as running Claude agents plus running Claude
subagents (see below); with neither, usage that grew by a percent or more between readings taken more than two minutes
after the last visible work counts as one agent. A reading older than 25 minutes, or none, pauses nothing: the guard
notifies at most every 30 minutes instead.

### Background subagents

Claude Code's background subagents (the Agent tool with `run_in_background`) and workflows outlive the turn that started
them. Their agent is `idle` in Paseo while they use the limit, and when one finishes, its notification starts a new
turn. The overruns that led to this section: [ADR 0011](adr/0011-count-and-stop-background-subagents.md).

- Paseo keeps them apart from `backgroundWork`, which lists only shells and monitors (0.19.3 to 0.22.1)
  (`providers/claude/background-work.js` drops the subagent and workflow task types). The guard follows
  `agent.provider_subagents.update` while it is on, an event `observeEvents` accepts with `workspace.read`; the daemon
  sends each subagent's status changes for every agent (`session.js`, `forwardProviderSubagentUpdate`), and timeline
  lines to clients that take them, which the guard counts as a sign of life.
- There is no list call for plugins, and Paseo sends a status only when it changes, so subagents already running at a
  plugin start, or when the guard is switched on, stay unknown; only the growth of usage shows them (below). A timeline
  line only refreshes a subagent known to run, so a late line cannot bring back one that ended. A subagent whose end was
  missed is dropped after six silent hours, or when its parent is closed or gone.
- The wrap-up message asks the agent to stop its background agents, workflows and monitors (TaskStop) and to start none.
  Plugins cannot stop a subagent themselves: Paseo's background-work stop covers shells only.
- `stopIdleWithSubagents` (on): at the pause, an idle agent with running subagents gets the wrap-up message, queued,
  which starts a turn. During the pause, an idle agent whose subagents still run gets it again: at once for a subagent
  started after its last wrap-up message, and once per pause, three minutes after that message, for older subagents it
  did not stop. Not in the last two minutes before the reset, and not for an agent whose own turn met the limit.
- With nothing visible running, the guard keeps reading Paseo's cache for an hour after the last turn or subagent, after
  the guard is switched on, and after a pause ends: at most one usage request every five minutes, as while agents run,
  and none during a pause.

### Pausing

Paseo has no cancel for plugins, and turn hooks only notify, so a turn cannot be blocked ([ADR
0005](adr/0005-pause-by-asking-agents-to-wrap-up.md)). What the guard does:

- Each running Claude agent gets a wrap-up message as a **steer** into its turn: finish the step, leave the work
  resumable, end the turn. It gets the marker `claudeEnhancements.pause` in its metadata, with the window, the reset and
  the phase (`stopping`, `compacting`, `paused`).
- **Idle agents get nothing,** except those with running background subagents (above). A message would start a turn, and
  pay the prefill the guard exists to save.
- **An agent waiting for a permission is marked, not steered.** In 0.19.3 to 0.22.1 a steer from a plugin denies the
  agent's pending permission requests (`session.js` sets `clearPendingPermissions`; the Claude provider's
  `steerActiveTurn` calls `denyPendingPermissionsSupersededBySteer`). The guard steers it at the first tick after the
  request is answered, if its turn is still running.
- A turn that starts during the pause gets the same steer, unless `steerNewTurns` is off. Not in the last two minutes
  before the reset, where a new turn is most likely a resume, for example from Usage Auto Resume, and not within three
  minutes of the agent's last wrap-up message. In Paseo 0.19.3 to 0.22.1 a steer into a running turn joins it, and
  starts no turn; a steer that reaches an agent whose turn has just ended starts a new turn with it (`agent-manager.js`,
  `steerOrReplaceActiveTurn`), which must not get the message a second time.
- The hook payload does not say who started a turn, so a turn another plugin starts during the pause (a compaction by
  Auto Compact for Claude, say) is treated like any other: steered, marked, restarted after the reset.
- When a marked agent's turn ends, its phase becomes `paused`. With `compactBeforePause` and a reset more than an hour
  away, it first gets `/compact` (queued; that turn is not steered), and is `paused` after it.
- No hard interrupt. An agent that reaches the limit anyway ends its turn, which costs nothing, and is marked `paused`.
  Claude often reports the limit as the closing text of a completed turn, so a turn counts as stopped by the limit when
  it failed with a limit code or text (billing and context errors excluded), or when a window is at 99.5% as it ends.
  Before any pause, such a turn starts the pause, except for the agent whose turn ended: for a window at 99.5%, or, when
  the turn failed with the plan's own limit message, for the fullest window at 90% or more. A bare API 429
  (`rate_limit_error`) may pass, so it starts a pause only with a window used up.
- When a steer reaches a turn that cannot take it, Paseo cancels the turn and starts one with the message
  (`agent-manager.js` `steerOrReplaceActiveTurn`). No healthy turn was seen to reach that path, but it is an interrupt.
- Each agent's step is attempted on its own: one that cannot be reached is logged and does not stop the others.

The markers make the pause survive a plugin reload ([ADR 0008](adr/0008-keep-the-pause-in-agent-metadata.md)): at start
the guard rebuilds it from them, also when its reset passed while the plugin was down; the next tick then lifts it.

### Restarting

A minute after the reset, the guard lifts the pause ([ADR 0009](adr/0009-restart-with-a-queued-message.md)). With
`restartEnabled` (default on), it first reads Paseo's cache: all agents are paused, so nothing pushed a reading. Without
a reading the pause stays and the guard retries each minute, with a notification at most every 30 minutes. With the
weekly window below `weeklyRestartBlockPct` (95% by default, "Never" is 100), each marked agent that is idle, failed or
closed gets `restartMessage`, queued, 30 s apart, and loses its marker once the message is sent. A marked agent that is
running again, or gone, loses its marker without a message. A marked agent whose turn starts outside the wrap-up window
(after the reset, in the last two minutes before it, or with `steerNewTurns` off) was resumed by someone else and loses
its marker, so it does not get a second prompt.

When the restart is skipped (switch off, weekly window too full) or its message fails, the marker becomes `held`. A held
agent is restarted only by "Resume now", not at a later reset, and its next turn clears the marker. "Resume now" lifts
the pause and restarts every marked agent at once, held ones too, whatever the settings say; the call returns at once
and the spacing runs on in the plugin. After a "Resume now", the guard does not pause again before the reset for the
paused window, nor for any window already over its threshold, unless the window is used up (99.5%) or a turn ends with
the plan's own limit message. This is kept in memory, so a plugin restart forgets it. A plugin restart also forgets
which agents wait for a permission before their wrap-up message: they are paused when their turn ends, unsteered.

A plugin stop during the restart ends it; the markers left make the next start finish it. Switching the guard off clears
the markers.

### Limits

- **The Paseo client.** `PluginServerContext` has no Paseo client; hooks and RPC handlers get one. In 0.19.3 to 0.22.1
  it is one client per plugin process (`plugin-process.js`), so the guard keeps the first it is handed ([ADR
  0010](adr/0010-keep-the-first-paseo-client.md)). Each app calls `guard.connect` as it loads the plugin, and every turn
  boundary of any agent hands it over too. With no app open after a plugin start, the guard waits for the next turn
  boundary; a long turn that began before then is not seen. If the daemon restarts during a pause with no app open, the
  paused agents are idle and no turn comes, so they wait until an app is opened; the restart then follows within a
  minute. Checked live on 2026-12-09: the app's call connected the guard 0.1 s after the plugin was ready, and the first
  pushed Claude reading came 43 s later.
- **Hooks.** The guard uses only `agent.turn.before` and `agent.turn.after`, added after the same 2 s delay as the label
  hook. Only `agent.open.before` makes Paseo reopen sessions (`runtime.js`, `sessionOpenPlugins`), so the guard can be
  switched on, off and reloaded freely.
- **Steering an agent that just went idle.** Between listing the running agents and sending, a turn can end; the steer
  then starts a short turn while the cache is still warm.
- **Usage Auto Resume** (babo-jeonguk) resumes agents that hit a limit. The two cover different agents: the guard's end
  their turns cleanly. For one that hit the limit anyway, whichever resumes first wins, and the other sees the turn and
  does not send a second prompt.
- **Auto Compact for Claude** may compact the same agents; leave `compactBeforePause` off when it runs.
- **Workspaces without a project (Paseo 0.22).** The daemon leaves agents in such a workspace out of the agent list,
  the agent fetch and the subagent updates for a client that does not opt in to `projectlessWorkspaces`. The app and
  the CLI opt in; the plugin's client does not (`plugin-process.js` declares only `workspaceArchiveWarnings`). So the
  guard neither counts nor pauses agents there. Read in 0.22.1's `session.js` and `@getpaseo/client`, not seen live.

## Idle compaction, removed in 0.2.0

Versions 0.1.x also sent `/compact` to idle agents shortly before their 1 h prompt cache expired ([ADR
0002](adr/0002-compact-idle-agents.md)). It was removed in favour of Auto Compact for Claude ([ADR
0004](adr/0004-remove-idle-compaction.md)). Its full design is in `plugins/claude-enhancements/docs/design.md` at the
tag `claude-enhancements-v0.1.1`.

## Code

| File | Content |
|---|---|
| `shared/settings.ts` | settings document |
| `shared/guard.ts` | the guard's status and resume calls |
| `server/label.ts` | the change to the open request |
| `server/usage.ts` | readings, burn rate and the pause decision |
| `server/guard.ts` | the guard: pause, markers, restart |
| `server/paseo-ports.ts` | the guard's access to Paseo: agents, usage, subagents, messages, metadata |
| `index.server.ts` | wiring: settings, hooks, calls, timer, cleanup |
| `client/settings-screen.tsx`, `index.client.tsx` | settings screen and the guard's status |

Unit tests (`node --test`) cover the change to the request, the settings of 0.1.x and 0.2.0, the usage model, and the
guard driven through a fake Paseo. Type check and tests run in CI.
