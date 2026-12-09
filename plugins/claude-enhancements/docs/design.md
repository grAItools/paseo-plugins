# Design

A Paseo plugin for Claude Code agents with two switches: the **entrypoint label**, which starts Claude Code with
`CLAUDE_CODE_ENTRYPOINT=Paseo`, and the **usage guard**, which pauses running Claude agents before the usage limit and
restarts them after the reset. The guard is described in its own section below.

## Why

Users report that `sdk-*` sessions, which is how Paseo drives Claude Code, use up the subscription's 5-hour window
faster than other entrypoints (anthropics/claude-code#97074; no explanation from Anthropic there when this was written).
`Paseo` is a truthful name for the client. The plugin never claims to be another client. The label is off by
default, because Anthropic has not said whether custom values are acceptable.

## Behaviour

While the switch is on, `agent.open.before` adds `CLAUDE_CODE_ENTRYPOINT=Paseo` for provider `claude` and keeps the rest
of the environment, so other plugins can add variables there too. Checked on 2026-12-02 with Auto Compact for Claude:
a new session had the label and that plugin's `CLAUDE_CODE_PLUGIN_DIRS`.

- The hook is registered only while the switch is on. Adding or removing it makes Paseo reopen every open session before
  its next prompt, which ends the crons, wake-ups and background work of that session. The same happens on a plugin
  start, stop or reload while the label is on. Running turns are not interrupted.
- The hook is added 2 s after the plugin starts, because the daemon can miss one added while the plugin is loading.
  If `label on` is missing from the log after a start, toggle the switch.
- In both `sdk-cli` to `Paseo` reopens found in the transcripts on 2026-12-02, the earlier prefix was read from the cache.
- **The auto-compact window.** In Claude Code 2.1.334's code the default of about 400k tokens applies only to known
  entrypoints, so a custom label may lose it. This was read, not measured. An `autoCompactWindow` set for each model in
  `~/.claude/settings.json` should not be affected.
- **The label does not bring back `idleCompaction`.** Claude Code runs that only in interactive sessions and for a fixed
  list of entrypoints, and neither `sdk-cli` nor `Paseo` is on it (read in the same code).

## Settings

A `defineSettings` document in host scope: `labelEnabled` (false) and the guard's keys, below. Only client code can
write settings, so a small settings screen edits it. The version is still 1: settings saved by 0.1.x have three more
keys, which the schema drops, and the guard's keys have defaults, so a saved label choice survives both updates.
Settings that are invalid when read leave the label as it is, off after a start.

## Usage guard (0.3.0)

The goal: running Claude agents should not hit the subscription's 5-hour or weekly limit mid-turn, and should carry on
by themselves after the reset, at as low a cost as possible.

### Reading usage without disturbing anyone

Paseo 0.19.3 has a built-in Claude usage source. It reads the OAuth usage endpoint with the Claude Code login, keeps a
five-minute cache, backs off on a 429, and merges into that cache the `rate_limit_event` that Claude Code reports with
its responses, so the numbers stay current while agents run (read in `@getpaseo/server` 0.19.3:
`claude-usage-source`, `rate-limit-usage.js` and `usage-sources/index.js`).

- The guard subscribes to `status.usage_report_changed`, which Paseo sends after each fetch or merged event. This costs
  no request.
- When no reading came for five minutes while Claude agents run, it calls `paseo.providers.listUsage()`. That answers from
  the cache, or refetches once it is five minutes old, like the Usage panel. The call also refreshes the other automatic
  usage sources, which is why it is the fallback and not the main path. A polled reading is taken as up to five minutes
  old. A poll that fails or has no Claude report (Paseo backs off after a 429) keeps the last reading, which then ages
  into the warning below.
- Running `/usage` in an agent was rejected: it would add a turn to an agent that is working.

Several Claude logins: each window keeps the fullest login, so all agents pause for the first login to run out.

### The threshold

For each window that has not reset yet, the guard measures the burn rate `r`, in % per minute: the larger of the usage
divided by the time since the window began, and a least-squares slope over the last 20 minutes when their readings span
at least five. Usage comes in whole percents, so a short slope alone read 0 %/min in a live check while three agents
were working.

- **Adaptive** (default): the threshold is `100 − r × (age of the reading + 5 min of wind-down) − (1 + 0.5 × agents)%`,
  the margin capped at 5%, the threshold held between 50% and 98%. The guard pauses when the usage reaches it and the
  projected run-out comes before the reset (or the usage is at 98%).
- **Fixed**: pauses at the percent set, 70–97%.

Both need a running Claude agent, and the reset more than five minutes away. A reading older than 15 minutes, or none,
pauses nothing: the guard notifies at most every 30 minutes instead.

Stopping as late as is safe matters: the prompt cache lives at most an hour, so the shorter the pause, the likelier a
warm cache at the restart.

### Pausing

Paseo has no cancel for plugins, and turn hooks only notify, so a turn cannot be blocked. What the guard does:

- Each running Claude agent gets a wrap-up message as a **steer** into its turn: finish the step, leave the work
  resumable, end the turn. It gets the marker `claudeEnhancements.pause` in its metadata, with the window, the reset and
  the phase (`stopping`, `compacting`, `paused`).
- **Idle agents get nothing.** A message would start a turn, and pay the prefill the guard exists to save.
- A turn that starts during the pause gets the same steer, unless `steerNewTurns` is off. Not in the last two minutes
  before the reset, where a new turn is most likely a resume, for example from Usage Auto Resume, and not within three
  minutes of the agent's last wrap-up message. In Paseo 0.19.3 a steer into a running turn joins it, and starts no turn;
  a steer that reaches an agent whose turn has just ended starts a new turn with it (`agent-manager.js`,
  `steerOrReplaceActiveTurn`), which must not get the message a second time.
- The hook payload does not say who started a turn, so a turn another plugin starts during the pause (a compaction by
  Auto Compact for Claude, say) is treated like any other: steered, marked, restarted after the reset.
- When a marked agent's turn ends, its phase becomes `paused`. With `compactBeforePause` and a reset more than an hour
  away, it first gets `/compact` (queued; that turn is not steered), and is `paused` after it.
- No hard interrupt. An agent that reaches the limit anyway ends its turn, which costs nothing, and is marked `paused`.
  Claude often reports the limit as the closing text of a completed turn, so a turn counts as stopped by the limit when
  it failed with a limit code or text (billing and context errors excluded), or when a window is at 99.5% as it ends.
  Such a turn before any pause starts the pause for the window that is at 90% or more.
- Each agent's step is attempted on its own: one that cannot be reached is logged and does not stop the others.

The markers make the pause survive a plugin reload: at start the guard rebuilds it from them.

### Restarting

A minute after the reset, the guard lifts the pause. With `restartEnabled` (default on), and the weekly window below
`weeklyRestartBlockPct` (95% by default, "Never" is 100), each marked agent that is idle, failed or closed gets
`restartMessage`, queued, 30 s apart. A marked agent that has started a turn since the reset was resumed by someone else
and loses its marker, so it does not get a second prompt. When the restart is skipped, the markers stay, for "Resume
now", which lifts the pause and restarts at once whatever the settings say; the call returns at once and the spacing
runs on in the plugin. Switching the guard off clears the markers.

### Limits

- **The Paseo client.** `PluginServerContext` has no Paseo client; hooks and RPC handlers get one. In 0.19.3 it is one
  client per plugin process (`plugin-process.js`), so the guard keeps the first it is handed. Each app calls
  `guard.connect` as it loads the plugin, and every turn boundary of any agent hands it over too. With no app open
  after a plugin start, the guard waits for the next turn boundary; a long turn that began before then is not seen.
  Checked live on 2026-12-09: the app's call connected the guard 0.1 s after the plugin was ready, and the first pushed
  Claude reading came 43 s later.
- **Hooks.** The guard uses only `agent.turn.before` and `agent.turn.after`, added after the same 2 s delay as the label
  hook. Only `agent.open.before` makes Paseo
  reopen sessions (`runtime.js`, `sessionOpenPlugins`), so the guard can be switched on, off and reloaded freely.
- **Steering an agent that just went idle.** Between listing the running agents and sending, a turn can end; the steer
  then starts a short turn while the cache is still warm.
- **Usage Auto Resume** (babo-jeonguk) resumes agents that hit a limit. The two cover different agents: the guard's end
  their turns cleanly. For one that hit the limit anyway, whichever resumes first wins, and the other sees the turn and
  does not send a second prompt.
- **Auto Compact for Claude** may compact the same agents; leave `compactBeforePause` off when it runs.

## Idle compaction, removed in 0.2.0

Versions 0.1.x also sent `/compact` to idle agents shortly before their 1 h prompt cache expired. It worked: the first
real compaction, on 2026-12-02, took an agent from 154,368 to 15,392 tokens. It was removed because
[Auto Compact for Claude](https://github.com/babo-jeonguk/paseo-auto-compact-for-claude) does the same with a countdown,
a skip button and a confirmed result for each compaction. Never run 0.1.x with compaction on next to it. The design and
its reasons are in this file at the tag `claude-enhancements-v0.1.1`.

## Code

| File | Content |
|---|---|
| `shared/settings.ts` | settings document |
| `shared/guard.ts` | the guard's status and resume calls |
| `server/label.ts` | the change to the open request |
| `server/usage.ts` | readings, burn rate and the pause decision |
| `server/guard.ts` | the guard: pause, markers, restart |
| `server/paseo-ports.ts` | the guard's access to Paseo: agents, usage, messages, metadata |
| `index.server.ts` | wiring: settings, hooks, calls, timer, cleanup |
| `client/settings-screen.tsx`, `index.client.tsx` | settings screen and the guard's status |

Unit tests (`node --test`) cover the change to the request, the settings of 0.1.x and 0.2.0, the usage model, and the
guard driven through a fake Paseo. Type check and tests run in CI.
