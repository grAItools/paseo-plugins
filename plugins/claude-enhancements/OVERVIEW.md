Starts Claude Code with `CLAUDE_CODE_ENTRYPOINT=Paseo`, a truthful name for the client, instead of the `sdk-cli` that
Claude Code reports by default under Paseo. Users report that `sdk-*` sessions use up the 5-hour window faster;
Anthropic has not confirmed it, nor said whether custom values are acceptable.

The label is off until you turn it on in the settings screen. Changing it, and updating or reloading the plugin while it
is on, makes Paseo reopen each open session before its next prompt, which ends that session's crons, wake-ups and
background work. Claude Code's default auto-compact window of about 400k tokens may not apply to a custom label, so set
`autoCompactWindow` explicitly if you rely on it. It needs Paseo 0.17.4 or later.

Up to 0.1.1 the plugin also compacted idle agents. 0.2.0 removed that.
