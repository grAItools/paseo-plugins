# 0014. Test end to end on a throwaway Paseo daemon, by hand

- Status: Accepted
- Date: 2026-12-17 (first run before 0.1.2)

## Context

Two manual attempts could not show that a message reopens a closed agent: opening the agent's tab in the app resumed it
first. An earlier delegated test damaged the user's review data because it did not redirect `XDG_CONFIG_HOME` and
`TMPDIR`. The test must never touch the user's Paseo daemon, agents, projects or reviews.

## Decision

`plugins/review-relay/e2e/run.mjs` starts a second Paseo daemon with its own home, port, `TMPDIR` and `XDG_CONFIG_HOME`
under one temporary folder, installs the working tree there, and drives the plugin through its RPCs with cheap Claude
agents. It runs by hand, never in CI: before each release and after each Paseo update.

- Every CLI call has `--home`, and every client connects to the test port.
- Each agent gets the test variables in its creation `env`, and the run stops unless an agent's shell shows them.
- Cleanup stops the daemon by home and ends only processes it recorded, by pid and start time, never by name or pattern,
  then deletes only that folder.

## Alternatives

- Testing on the live daemon (layer 1). Kept only as a fallback that needs the user's go-ahead, if a second daemon could
  not run.

## Consequences

- It needs the Paseo desktop app for its CLI, the binary, a Claude login and GitHub access, and takes 4 to 6 minutes.
- It found the held-queue bug fixed in 0.1.2 ([0015](0015-never-release-a-held-queue.md)).
- The plan, isolation rules and pass criteria are in [e2e.md](../e2e.md).
