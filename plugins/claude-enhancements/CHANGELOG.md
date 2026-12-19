# Changelog

All notable changes to this plugin are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions use
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). This plugin is versioned independently of other plugins.

## [Unreleased]

## [0.5.0] - 2026-12-19

### Changed

- The minimum Paseo version is now 0.21.6 (was 0.19.3), the version the plugin is built and tested against.

### Fixed

- The usage guard no longer takes a reading polled from Paseo's usage cache as fresher than it is. Paseo 0.21.6 and
  later keep that cache for 15 minutes, not five, so in long turns the guard paused later than it should; it now pauses
  earlier, and warns about an old reading only after 25 minutes instead of 15.

## [0.4.1] - 2026-12-17

### Changed

- The plugin and its settings tab appear as "grAItools Claude Enhancements"; its ID, installs, tags and settings
  carry over.

## [0.4.0] - 2026-12-11

### Added

- Running background Claude subagents count as work even while their parent is idle, and wrap-up messages ask agents
  to stop background work.
- `stopIdleWithSubagents` (on): at a pause, an idle agent whose subagents are running gets the wrap-up message, with one
  follow-up per pause if they still run.
- Usage readings continue for an hour after the last visible work, after switch-on and after a pause; growth counts as
  hidden work.

### Changed

- The adaptive threshold reserves one compaction per running agent and subagent when the reset follows the stop by
  over 50 minutes.

## [0.3.0] - 2026-12-09

### Added

- An opt-in usage guard asks running Claude agents to wrap up before a usage limit and restarts them after reset.
- Adaptive and fixed thresholds are available, with staggered restarts, a weekly restart block and Resume now to end
  a pause early.
- Pauses survive plugin restarts, and optional compaction can run before a long pause.

### Changed

- The minimum Paseo version is now 0.19.3 (was 0.17.4).

## [0.2.0] - 2026-12-02

### Changed

- A saved entrypoint label setting survives the update.

### Removed

- Idle compaction, its transcript parser and its three settings are gone; the separate Auto Compact for Claude plugin
  takes over.

## [0.1.1] - 2026-12-02

### Changed

- A parent is compacted while a Paseo child agent it started is running; Claude's own subagents still hold the parent
  back.

## [0.1.0] - 2026-12-02

### Added

- Idle compaction runs 50 to 57 minutes after an agent's last request when its context holds at least 150,000 tokens;
  it starts in dry-run mode.
- An off-by-default entrypoint label starts Claude Code with `CLAUDE_CODE_ENTRYPOINT=Paseo`.
- Paseo 0.17.4 or later is required.

[Unreleased]: https://github.com/grAItools/paseo-plugins/compare/claude-enhancements-v0.5.0...main
[0.5.0]: https://github.com/grAItools/paseo-plugins/compare/claude-enhancements-v0.4.1...claude-enhancements-v0.5.0
[0.4.1]: https://github.com/grAItools/paseo-plugins/compare/claude-enhancements-v0.4.0...claude-enhancements-v0.4.1
[0.4.0]: https://github.com/grAItools/paseo-plugins/compare/claude-enhancements-v0.3.0...claude-enhancements-v0.4.0
[0.3.0]: https://github.com/grAItools/paseo-plugins/compare/claude-enhancements-v0.2.0...claude-enhancements-v0.3.0
[0.2.0]: https://github.com/grAItools/paseo-plugins/compare/claude-enhancements-v0.1.1...claude-enhancements-v0.2.0
[0.1.1]: https://github.com/grAItools/paseo-plugins/compare/claude-enhancements-v0.1.0...claude-enhancements-v0.1.1
[0.1.0]: https://github.com/grAItools/paseo-plugins/tree/claude-enhancements-v0.1.0
