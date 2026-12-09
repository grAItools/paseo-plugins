Two switches for Claude Code agents, both off until you turn them on in the settings screen. Needs Paseo 0.19.3 or later.

The entrypoint label starts Claude Code with `CLAUDE_CODE_ENTRYPOINT=Paseo`, a truthful name for the client, instead of
the `sdk-cli` that Claude Code reports by default under Paseo. Users report that `sdk-*` sessions use up the 5-hour
window faster; Anthropic has not confirmed it, nor said whether custom values are acceptable. Changing it, and updating
or reloading the plugin while it is on, makes Paseo reopen each open session before its next prompt, which ends that
session's crons, wake-ups and background work. Claude Code's default auto-compact window of about 400k tokens may not
apply to a custom label, so set `autoCompactWindow` explicitly if you rely on it.

The usage guard asks running Claude agents to finish their step and end their turn before the 5-hour or weekly usage
limit, then sends each of them a restart message once the window has reset. It reads the Claude usage Paseo already
tracks, which the agents' own responses keep current; only when they go quiet does it ask Paseo's five-minute cache. It
never messages an agent to measure. The threshold adapts by default to how fast usage grows and how many agents run; a
fixed percentage is an option. Idle agents are never messaged. The restart is skipped while the weekly window is nearly
full, and can be turned off. Optionally, a paused agent is compacted while its cache is warm when the reset is more than an hour away.
Turning the guard on or off reopens no session.

The plugin reads no transcripts and sends nothing anywhere. Up to 0.1.1 it also compacted idle agents; 0.2.0 removed
that.
