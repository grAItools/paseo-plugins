# Design

A Paseo plugin for Claude Code agents, with two independent switches:

1. **Idle compaction**: sends `/compact` to an idle agent shortly before its 1 h prompt cache expires.
2. **Entrypoint label**: starts Claude Code with `CLAUDE_CODE_ENTRYPOINT=Paseo`.

## Why

**Idle compaction.** A session that has been idle for more than an hour pays for its whole context again, as
a cache write at twice the input price. Claude Code's own `idleCompaction` avoids this, but it requires an interactive
session or one of a fixed list of entrypoints. Paseo drives Claude Code through the SDK (`sdk-cli`), which is
neither. Compacting while the cache is still warm costs one cache read of the context plus the summary. The
next turn then starts from a small context, whether or not the cache has expired by then.

**Label.** Users report that `sdk-*` sessions use up the subscription's 5-hour window faster than other
entrypoints (anthropics/claude-code#97074; no explanation from Anthropic there when this was written).
`Paseo` is a truthful name for the client. The plugin never claims to be another client. The label is off by
default, because Anthropic has not said whether custom values are acceptable.

## Behaviour of idle compaction

Once a minute, the plugin lists the agents and looks at each one. It compares wall-clock times and keeps no
per-agent timers, because timers stop during a suspend.

An agent is compacted when **all** of these hold:

| Condition | Source |
|---|---|
| provider `claude`, not archived, no parent agent, not a background agent | agent snapshot |
| status `idle`, no active turn, no pending permission or question, last turn did not fail | snapshot |
| context at or above the threshold (default 150,000 tokens) | `lastUsage.contextWindowUsedTokens` |
| background work known and empty (shells, heartbeats) | `backgroundWork.count` of the snapshot |
| no Claude subagent, workflow or background command that has not reported back | transcript |
| no `CronCreate`, and no `ScheduleWakeup` in the last hour | transcript |
| the last request **started** 50 to 57 minutes ago | transcript |
| every cache breakpoint of that request asked for the 1 h TTL | transcript |
| the model was not changed since (a full model ID that differs) | snapshot, transcript |
| no compaction after the last response, and no earlier attempt (below) | transcript, memory |

Paseo does not publish Claude subagents, crons and wake-ups as background work, hence the transcript checks.

- **Anchor.** The cache lifetime counts from the start of the last request: the `api-request` entry whose `id` is
  the `requestRef` of the last assistant entry. Without one (a fork that has not run yet) the agent is skipped, as
  it is when the last response is a synthetic error.
- **Upper bound.** 57 minutes leaves time to start the request. After that the plugin does nothing:
  compacting a cold context costs more than the next turn would.
- **Context size comes from Paseo.** Transcript usage can add up several model calls within one message.
- **Transcript.** `${CLAUDE_CONFIG_DIR:-~/.claude}/projects/*/<session ID>.jsonl`, read only for agents that
  pass the snapshot conditions: the last 2 MB for the age, and all of it once the agent is in the window, because a
  task or cron can be older. If it cannot be read, the agent is skipped.
- **Re-check.** A refresh of the snapshot is the last wait before sending. `send` interrupts whatever runs, so a turn
  that starts within those milliseconds would be interrupted; there is no SDK option to send only when idle.
  The same holds for a message that Paseo is delivering at that moment, such as a child's finish report: its turn is
  interrupted and the report counts as delivered, so the parent may not act on it. The window is normally milliseconds,
  longer if that delivery first has to reopen the session.
- **One attempt per user message.** A sent `/compact` blocks another until a later user message or a compaction,
  so a failing one cannot repeat every hour in turns the agent starts by itself. It is kept in memory, so a plugin
  reload inside the window allows one more attempt. At most one `/compact` is sent per check.
- **Dry run** (the default) goes through all of this, logs `would compact` once per last request in place of sending, and
  blocks no later attempt.

### Agents and their children

- **Claude's own subagents, workflows and background commands** belong to the session of the agent that started them, so
  an agent waiting for one is left alone. The first `/compact` after a plugin start or a label change reopens the
  session when the label is on, which can end that work. Whether it survives a plain `/compact` has not been tested.
- **A parent whose Paseo child is running can be compacted** (since 0.1.1; before, it was skipped). The child has its
  own session, so a reopen of the parent does not end it, and its finish report queues behind a running turn, so it
  should not interrupt the compaction (read in Paseo 0.17.4, not run). If the child takes longer than the hour, the
  parent's cache goes cold. The cost is that the summary can lose detail of what was delegated.
  A child's permission request and its ordinary messages queue too and wait out the compaction; a message sent as
  `interrupt` cancels it, and one sent as `steer` should be held until it ends.
- **A Paseo child agent is left alone.** The first reason was that compacting it might report to its parent again, which
  would start a turn there. In Paseo 0.17.4's code a finish subscription is removed once "finished" was delivered, so
  that should not happen, but it has not been run. What remains is a small benefit: many child
  agents are never used again after a long pause.

### Limits

- After a daemon restart agents are `closed`, and Paseo does not keep their context size. They are left alone until
  their next turn.
- The plugin gets its SDK handle from turn hooks, so checks start after the first turn of any agent following a
  plugin start.
- The compaction turn marks the chat as finished again and may send a push notification. Paseo has no option to
  suppress it. Accepted.
- A message sent during the compaction cancels it and is answered as usual.
- Whether the compaction request reads the cache is inferred from its cost, not seen in the transcript.

## Label

While the switch is on, `agent.open.before` adds `CLAUDE_CODE_ENTRYPOINT=Paseo` for provider `claude`. The hook
is registered only then. Adding or removing it makes Paseo reopen every open session before its next prompt, which
ends the crons and wake-ups of that session. The same happens on a plugin start, stop or reload while the label is on.

## Settings

A `defineSettings` document in host scope: `compactEnabled` (true), `dryRun` (true), `thresholdTokens` (150000,
minimum 50000), `labelEnabled` (false). Only client code can write settings, so a small settings screen edits them. The
50 and 57 minute bounds are constants. Invalid settings mean: do nothing.

## Code

| File | Content |
|---|---|
| `shared/settings.ts` | settings document |
| `server/decide.ts` | pure conditions, each returning a reason to skip or null |
| `server/transcript.ts` | pure parser of transcript lines, and the file lookup |
| `server/watcher.ts` | the minute loop: facts, decision, re-check, send, log |
| `index.server.ts` | wiring: settings, hooks, cleanup |
| `client/settings-screen.tsx`, `index.client.tsx` | settings screen |

Logs hold agent IDs, ages, sizes and reasons, and never message text. Inside the window a skip is logged once
per agent and reason.

## Tests and rollout

Unit tests (`node --test`) cover every condition, both window bounds, a suspend across the window, the parser and the
one-attempt rule. Type check and tests run in CI. Rollout: pinned commit, 2–3 days of dry run, then compaction
on; the label later and separately, so that its effect can be measured alone.
