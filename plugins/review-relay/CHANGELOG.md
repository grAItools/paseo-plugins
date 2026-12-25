# Changelog

All notable changes to this plugin are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions use
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). This plugin is versioned independently of other plugins.

## [Unreleased]

## [0.6.0] - 2026-12-25

### Added

- The Review pane names what it compares, target first as on GitHub: `origin/main ← my-branch`, with the number of
  commits, whether there are uncommitted changes, and the commit the diff starts from.
- **Choose commits** in the Review pane shows a part of the branch: the uncommitted changes, everything from a commit up
  to now, or only older commits, which are read-only.

## [0.5.1] - 2026-12-25

### Security

- The Review pane refuses `git diff` arguments from the viewer's page. In 0.5.0 a request with `--output=<path>` could
  overwrite a file on the daemon machine. Review Relay's own page never sends any.

## [0.5.0] - 2026-12-20

### Added

- The Review Relay viewer opens in a workspace pane from **+**, Ctrl+T or `/review-relay view [files]`, with Paseo theme
  colours and a connected-agent chip that opens the agent's tab. Phones are untested.
- The plugin's settings start with **How to review**: the agent chat's slash commands, the Review pane and VS Code
  through paseo-vscode, with a link to the full guide in the README.
- A viewer a pane started stops when no pane holds it any more (a browser tab still keeps its viewer until the plugin
  stops), and the pane reloads itself once after a failed request or an expired viewer.
- Startup, repository, asset-layout and RPC errors explain what failed and how to retry; desktop includes a browser-tab
  fallback, including for apps without `HtmlFrame`.

## [0.4.0] - 2026-12-19

### Added

- The settings show where the plugin looks for `review-relay`, what it finds in each place and which binary it uses, so
  you can tell whether you need the download.

### Changed

- The minimum Paseo version is now 0.21.6 (was 0.21.3), the version the plugin is built and tested against.

### Fixed

- The binary lookup order in the settings hint and the overview matches the actual lookup.

## [0.3.0] - 2026-12-18

### Added

- Immediate and Review send modes: comments go at once, or stay held until the review is submitted.
- The pill shows and switches the mode; `/review-relay review` and `/review-relay submit` replace `send`.

### Fixed

- A comment whose send was cut off by a crash or a failed write is sent again, not lost or sent twice.

### Removed

- The quiet and maximum-wait timers, the retry tick, and the mode and timing settings.

## [0.2.0] - 2026-12-18

### Added

- Five `review_relay_*` tools let connected agents read and answer reviews without running the CLI.
- Consent-gated installation of the pinned Review Relay 0.12.0 binary is available through `/review-relay install` or
  settings.
- The archive's SHA-256 hash and the binary's version are checked before installation.

### Changed

- The binary lookup tries downloaded versions after the paseo-vscode extension and before `PATH`, skipping versions
  below 0.11.0.

### Fixed

- Review Relay's GNU tar release archives install correctly.
- A broken pinned-install folder is replaced rather than causing every retry to fail.

## [0.1.2] - 2026-12-17

### Fixed

- A message held after Stop is delivered only once when a replacement or new comment is sent.
- Send now with nothing waiting drops an out-of-date held message.

## [0.1.1] - 2026-12-17

### Changed

- Every `/review-relay` command answers in the chat, including errors and commands with nothing to do.
- The plugin appears as "grAItools Review Relay"; its ID remains `review-relay`.
- Binaries older than 0.11.0 are refused instead of falling through to another candidate.

### Fixed

- The binary is found again before `attach` restarts, and a missing one is retried with backoff.

## [0.1.0] - 2026-12-16

### Added

- Review threads written in VS Code or the viewer reach an agent, whose answers appear in the same threads.
- `/review-relay` connects an agent, with Send now, Disconnect and viewer commands, a composer pill and a settings
  screen.
- Threads are batched after 30 seconds without changes, with a two-minute maximum wait. `Quiet seconds` set to 0 sends
  each change at once, and `manual` mode sends only with Send now.
- The Review Relay 0.11.0 CLI is found through the path setting, the paseo-vscode extension or `PATH`.
- Delivery state survives reloads and restarts; newer threads replace queued messages, and archived agents are never
  written to.
- Paseo 0.21.3 or later is required.

[Unreleased]: https://github.com/grAItools/paseo-plugins/compare/review-relay-v0.6.0...main
[0.6.0]: https://github.com/grAItools/paseo-plugins/compare/review-relay-v0.5.1...review-relay-v0.6.0
[0.5.1]: https://github.com/grAItools/paseo-plugins/compare/review-relay-v0.5.0...review-relay-v0.5.1
[0.5.0]: https://github.com/grAItools/paseo-plugins/compare/review-relay-v0.4.0...review-relay-v0.5.0
[0.4.0]: https://github.com/grAItools/paseo-plugins/compare/review-relay-v0.3.0...review-relay-v0.4.0
[0.3.0]: https://github.com/grAItools/paseo-plugins/compare/review-relay-v0.2.0...review-relay-v0.3.0
[0.2.0]: https://github.com/grAItools/paseo-plugins/compare/review-relay-v0.1.2...review-relay-v0.2.0
[0.1.2]: https://github.com/grAItools/paseo-plugins/compare/review-relay-v0.1.1...review-relay-v0.1.2
[0.1.1]: https://github.com/grAItools/paseo-plugins/compare/review-relay-v0.1.0...review-relay-v0.1.1
[0.1.0]: https://github.com/grAItools/paseo-plugins/tree/review-relay-v0.1.0
