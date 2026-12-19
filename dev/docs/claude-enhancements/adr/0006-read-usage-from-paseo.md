# 0006. Read usage from Paseo's usage cache

- Status: Accepted. Amended by [0013](0013-age-polled-readings-by-paseos-cache.md).
- Date: 2026-12-09 (0.3.0)

## Context

The guard needs a current reading of the 5-hour and weekly windows, without disturbing agents and without adding usage
requests of its own. Paseo 0.19.3 has a built-in Claude usage source: it reads the OAuth usage endpoint with the Claude
Code login, keeps a five-minute cache, backs off on a 429, and merges into that cache the `rate_limit_event` that Claude
Code sends once per query, after its first API response.

## Decision

- While it is on, the guard subscribes to `status.usage_report_changed`, which Paseo sends for a merged
  `rate_limit_event`. This costs no request.
- When the reading is five minutes old while Claude agents run, and before a restart, it calls
  `paseo.providers.listUsage()`, at most every five minutes. That answers from Paseo's cache, or refetches once the
  cache is five minutes old, as the Usage panel does.

## Alternatives

- Running `/usage` in an agent. Rejected: it would add a turn to an agent that is working.

## Consequences

- While agents run the guard costs at most one usage request every five minutes, and its call also refreshes Paseo's
  other automatic usage sources.
- A push stamps the whole report as fresh, though Claude Code's event names one window, so the other window may be older
  than it looks.
- A reading older than 15 minutes, or none, pauses nothing; the guard notifies instead. The details are in [the
  design](../design.md#reading-usage-without-disturbing-anyone).
