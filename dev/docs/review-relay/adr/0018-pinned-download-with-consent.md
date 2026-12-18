# 0018. Download a pinned Review Relay release, only when the user asks

- Status: Accepted. Amends [0012](0012-look-up-the-binary-on-every-use.md).
- Date: 2026-12-17 (0.2.0)

## Context

Without a binary the plugin could only report that it was missing. Review Relay's releases have an archive per platform
and a `SHA256SUMS` file, and are immutable, but have no signatures. The SDK has no download helper and no data-directory
API. The plugin registry requires disclosure and explicit consent before any runtime download, and declining must leave
the plugin working; we don't list in the registry, but follow the rule anyway ([facts.md](../facts.md#binary-releases)).

## Decision

- `server/pin.ts` pins a version and the SHA-256 of each platform's archive. `scripts/pin-review-relay.mjs <tag>` fills
  it from `SHA256SUMS`, cross-checked against the GitHub release API's digests. Bumping the pin is a reviewed pull
  request.
- Nothing downloads by itself: only the settings button and `/review-relay install` do.
- The install downloads to a temporary folder, checks the hash before reading the archive, extracts the one
  `review-relay[.exe]` entry with `node:zlib` and a small tar reader (so Windows needs no `tar`), runs `review-relay
  version`, and renames the folder into `<PASEO_HOME>/plugin-data/review-relay/bin/<version>/`. A versioned folder means
  an upgrade never replaces a running binary.
- The lookup order becomes: the setting, the VS Code extension (so VS Code and the agent share one version), the newest
  download at or above the minimum, then `PATH` (decision 2 of 2026-12-17).

## Consequences

- The pin protects against a changed asset, not against a bad release.
- macOS may quarantine a downloaded binary; untested, with no Mac at hand.
- Deferred to the first pin bump: showing both versions when the extension and a download differ, offering the new
  version after a bump, removing old versions, and the download size on the button ([roadmap](../roadmap.md)).
- What the build changed from this design, such as accepting GNU tar archives, is in [history.md](../history.md#020).
