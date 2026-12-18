# 0001. Watch each review through one `review-relay attach` child per root

- Status: Accepted
- Date: 2026-12-16 (0.1.0)

## Context

Review Relay runs one review server per workspace root, and every front end joins it (F1). `review-relay attach` speaks
JSON lines: requests on stdin, answers and `state` events on stdout. While reconnecting it does not read stdin, so
requests are answered late, not with 503, and a line that isn't JSON makes it exit (F2). Facts are in
[facts.md](../facts.md).

## Decision

`server/watcher.ts` keeps one `attach` child per root, started with `spawnProcess`.

- The root is worked out as the core does, before anything starts: `realpath(cwd)`, `git rev-parse --show-toplevel`,
  `realpath`. Folders that aren't git repositories use the directory itself. Two agents whose folders share a root share
  one watcher, with no throwaway process.
- Only `JSON.stringify` output is written, one line per request. Answers are matched by `id`, each request has its own
  timeout, only `GET` is retried, and both pipes are always read.
- On each `state` event the watcher refetches the comments and acts only when the comments hash changed. The hash leaves
  out locations and reviewed marks, so moves and marks change nothing.
- Only a missing root folder is permanent. Any other exit restarts the child with backoff. (A missing binary was
  permanent too in 0.1.0; since 0.1.1 it is retried.)

## Alternatives

- Throwaway processes to find the root, and a subscription for status (review finding R14). Replaced by the core's root
  rule and a polled status RPC.

## Consequences

- The plugin depends on the `attach` protocol of Review Relay 0.11.0 and later.
- The timeouts and backoff are in [the design](../design.md#watchers).
- Review findings R8 and R14 ([reviews.md](../reviews.md#010)).
