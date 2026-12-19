# 0013. Age polled readings by Paseo's 15-minute usage cache

- Status: Accepted. Amends [0006](0006-read-usage-from-paseo.md) and [0007](0007-adaptive-threshold.md).
- Date: 2026-12-19 (0.5.0)

## Context

ADR 0006 rests on Paseo 0.19.3, whose Claude usage source kept a five-minute cache. In Paseo 0.21.6 and 0.22.1 the
source declares `cacheTtlMs: 15 * 60_000`, and `listUsage()` refetches only once the cache is 15 minutes old (read in
`@getpaseo/server`: `builtin-plugins/claude-usage-source/index.server.ts`, `plugins/usage-sources/index.js`).

The guard polls `listUsage()` during long turns, when no push comes. That legacy list gives no fetch time per source,
only the oldest fetch of all sources, so the guard dated a polled reading by that time, clamped to at most five minutes
ago. With the longer cache a polled reading can be up to ten minutes older than the guard took it to be. The adaptive
threshold reserves `r × (age + 5 min)`, so at 1 %/min it was up to ten points too high, and the guard paused too late.

Dating a reading honestly makes it up to 15 minutes old at the poll, and up to 20 minutes old before the next poll five
minutes later. The guard warned instead of acting on a reading older than 15 minutes, so with honest ages it would
mostly warn during long turns, exactly when it is needed.

A 429 is hidden as well: for 30 minutes after one, Paseo answers with the last good report, marked `available` and
dated at the failed attempt. The fields that show it (`successfulAt`, `refreshDeferred`) are only in the newer report
list, which the plugin API does not offer, in SDK 0.21.6 or 0.22.1.

## Decision

- A polled reading is dated by the list's oldest fetch, but never earlier than 15 minutes ago, the most the cache can
  hold (`CACHE_TTL_MS` in `server/paseo-ports.ts`).
- A reading counts as stale, and the guard warns instead of acting, past 25 minutes (`STALE_MS`): the 15-minute cache,
  five more minutes to the next poll, and a margin.
- The poll interval stays five minutes; most polls are answered from the cache, and it costs no request.

## Consequences

- In long turns without pushes the adaptive threshold reserves for the reading's real age, so the guard pauses earlier
  than 0.4.1 did, by up to `r × 10 min`.
- The stale warning comes ten minutes later than before for a source that stopped answering.
- A reading served during a 429's 30-minute grace still looks fresh, so it can be up to 30 minutes older than it looks.
  The guard cannot tell until the plugin API offers the newer report list. Pushes during turns are not affected.
- The date is an upper bound on the reading's age. When another usage source's last fetch is older than 15 minutes,
  such as a manual source or one backing off, every polled Claude reading is dated 15 minutes back, even right after a
  refetch. The guard then reserves up to `r × 15 min` more than needed and pauses earlier, never later.
- Pushed readings are dated exactly, as before.
