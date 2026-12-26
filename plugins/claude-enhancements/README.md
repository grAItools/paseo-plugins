# grAItools Claude Enhancements

A [Paseo](https://paseo.sh) plugin for Claude Code agents. Requires Paseo 0.21.6 or later. Both features are off
until you turn them on in the plugin's settings screen (Settings → Plugins).

**Entrypoint label**: starts Claude Code with `CLAUDE_CODE_ENTRYPOINT=Paseo`. Anthropic has not said whether custom
values are acceptable. Decide for yourself before turning it on.

- Turning it on or off, and updating or reloading the plugin while it is on, makes Paseo reopen each open session before
  its next prompt, which ends that session's crons, wake-ups and background work.
- Claude Code's default auto-compact window of about 400k tokens may not apply to a custom label. To be sure of it, set
  `autoCompactWindow` for each model in `~/.claude/settings.json`.

**Usage guard**: asks the running Claude agents to wrap up before the 5-hour or weekly usage limit, and restarts them
once the window has reset.

- It reads the Claude usage that Paseo already tracks. Claude Code reports it once per query of each agent, so during
  long turns the guard asks Paseo's cache when its reading is five minutes old. The cache refetches the usage endpoint
  at most every 15 minutes, as the Usage panel does: while agents run, the guard costs at most one usage request every
  15 minutes. The adaptive threshold reserves for the age of the reading. It never sends anything to an agent just to
  measure.
- By default the threshold adapts: it keeps in reserve what the running agents burn while they finish their step, plus a
  margin that grows with their number, plus one compaction for each agent and subagent when the reset is more than 50
  minutes after they stop, and does nothing when the window resets before it would run out. A fixed percentage is an
  option.
- Claude subagents running in the background count as work, also while their agent is idle between turns. With nothing
  visible running, the guard still reads usage for an hour after the last work, and usage that keeps growing then
  counts as work it cannot see.
- Agents in a turn get the wrap-up message, as a steer into that turn. It also asks them to stop their background
  agents, workflows and monitors, which would otherwise go on using the limit after the turn ends. An idle agent whose
  background subagents still run gets the message too, which starts a short turn; turn off "Wake idle agents with
  background subagents" to leave it alone. Other idle agents are left alone, because a message would start a turn. An agent waiting for your approval is asked only once you have answered, since the
  message would deny the request. While paused, turns that start anyway (your prompts, crons, wake-ups) get it too,
  unless you turn that off.
- After the reset, each paused agent gets the restart message, 30 s apart, unless the weekly window is nearly full
  (95% by default). An agent that hit the limit anyway is restarted too. Agents not restarted wait for "Resume now" in
  the settings screen, which also ends a pause early; after it, the guard does not pause again before that reset unless
  the window is used up or an agent hits the limit.
- If Paseo restarts during a pause, the restart happens once a Paseo app is open, or an agent's turn starts or ends.
- A turn that another plugin starts during the pause, such as a compaction by Auto Compact for Claude, is asked to wrap
  up and is restarted after the reset like the others. Turn off "Wrap up new turns while paused" to let such turns run.
- Optionally, it sends `/compact` to a paused agent while its cache is warm, when the reset is more than an hour away.
- Turning it on or off reopens no session.

The pause saves work that a turn cut off by the limit would lose, and keeps the cache warm when the reset is less than an
hour away. A longer pause still costs each agent a full prefill at the restart, unless it was compacted.

```bash
paseo plugin install git:grAItools/paseo-plugins:plugins/claude-enhancements --ref claude-enhancements-v0.5.0
paseo plugin logs claude-enhancements
```

Paseo offers an update for every commit in the repository, even one that changes nothing here. To stay on tagged
releases, update with `--ref`; see the [repository README](../../README.md#install).

The plugin reads no transcripts and sends nothing anywhere.

Version 0.2.0 removed idle compaction, which 0.1.x had. For that, see
[Auto Compact for Claude](https://github.com/babo-jeonguk/paseo-auto-compact-for-claude), a separate plugin by another
author.

The design, its reasons and its limits are in [dev/docs/claude-enhancements/](../../dev/docs/claude-enhancements/README.md).
To work on it, see the [repository README](../../README.md).
