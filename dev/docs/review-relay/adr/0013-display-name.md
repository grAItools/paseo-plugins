# 0013. Show the plugin as "grAItools Review Relay", keep the ID

- Status: Accepted
- Date: 2026-12-17 (0.1.1)

## Context

0.1.1 gave the plugin a new display name. Installs, release tags and the agents' stored metadata all use the ID
`review-relay`, so changing the ID would break them.

## Decision

The manifest, the settings tab and the pill say "grAItools Review Relay". The ID stays `review-relay`. Chat rows and
agent messages still say "Review Relay", the tool they talk about.

## Consequences

- Installs, tags and stored metadata carry over.
- Claude Enhancements did the same in its 0.4.1.
