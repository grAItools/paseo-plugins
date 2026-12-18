# 0012. Look up the binary on every connect and send, and refuse old versions

- Status: Accepted. Amended by [0018](0018-pinned-download-with-consent.md).
- Date: 2026-12-16 (0.1.0; the minimum version and the lookup before each watcher restart since 0.1.1)

## Context

The binary path is brittle (review finding R11). paseo-vscode lists its extensions in `extensions.json`, and the VSIX
ships a binary for each platform with Go names (F5). The user updates the extension by hand.

## Decision

`server/binary.ts` looks in order at the `binaryPath` setting, the newest `statiolake.vscode-review-relay` entry in
paseo-vscode's `extensions.json` (its `bin/<os>-<arch>/review-relay`, with Node's `x64` and `win32` mapped to `amd64`
and `windows`), and `review-relay` on the daemon's `PATH`. It runs `<bin> version`.

- The lookup runs again on every connect and every send, and since 0.1.1 before each restart of `review-relay attach`,
  so a VSIX update is picked up.
- Every message quotes the current path.
- Since 0.1.1 a binary older than Review Relay 0.11.0 is refused with a message naming it, instead of falling through to
  the next candidate. Output without a version number (a development build) is accepted.

## Alternatives

- Dropping the `extensions.json` step to simplify (the scope review). Kept, because it is what this setup uses.

## Consequences

- A running `attach` is not restarted for an update; the README says to reload the plugin. The pill shows the binary the
  last lookup found, which can differ from the one a running `attach` uses until then.
- 0.2.0 added the plugin's own downloads between the extension and `PATH`
  ([0018](0018-pinned-download-with-consent.md)).
