# 0026. Show the binary lookup in the settings

- Status: Accepted
- Date: 2026-12-19 (0.4.0)

## Context

Before this, the settings screen named the places the plugin looks for `review-relay` only in a hint, and offered the
download. A user could not tell whether a binary was already there, and so whether the download was needed. The hint
had also drifted from the lookup once (fixed in this release).

## Decision

A read-only RPC, `review.binary.locations`, runs the lookup on the daemon and returns every place it tries, in its
order. For each place it gives what it covers, its state (`found`, `too-old`, `failed`, `missing` or `unset`) and the
binary's path and version; it also names the place the plugin uses. The settings screen shows it under "Binary
lookup" in two rows: the answer (the binary in use and whether a download is needed, with "Check again"), and "Where the
plugin looks", folded behind "Show" into one line per place. The list opens by itself when a place holds a binary that
is too old or does not run. The screen refetches the report on "Check again", after the binary path is saved and after
a download.

`findBinary` and the report (`inspectBinaryLocations`) are built on the same list of places in `server/binary.ts`, and
a test checks that the binary the report marks as used is the one `findBinary` returns. The handler reads the stored
settings, not the server's cached copy, so a path saved a moment earlier is the one checked.

## Alternatives

- **The places listed in the client.** Rejected: that is how the hint drifted.
- **Only check that the files exist.** Rejected: the lookup takes the first binary that answers `version`, so a file
  that does not run would be reported as usable.

## Consequences

- Opening the settings screen runs `review-relay version` in every place, on each binary there up to the first one that
  answers, as the lookup does in the places it reaches. The lookup already ran `version` on connect and send; the
  screen now runs it in every place, and only when it is opened or refreshed.
- When the first binary that runs is too old, the screen says so and names the fix. A download fixes it only when that
  binary is on `PATH`, since downloads come before `PATH`.
- The paths are on the daemon's machine, which the screen says.
