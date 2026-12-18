# 0022. A change to the overall comment alone sends nothing

- Status: Accepted
- Date: 2026-12-18 (0.3.0)

## Context

Measured in the VS Code extension 0.12.0: the overall comment box saves 250 ms after each pause in typing (`input`
event, 250 ms debounce, `PUT /v1/overall`). In Immediate mode, sending on each save would message the agent
mid-sentence.

In 0.2 the nothing-to-send branch of `runDecision` always advanced the overall hash, which would have marked an
overall-only change as sent (advisor, before the build).

## Decision

A change to the overall comment rides along with the next message, or with Submit. Its hash advances only when a message
mentions it, or when it is blank or unchanged.

## Consequences

- An overall comment written with no new thread reaches the agent only with the next thread or a submit.
- A withdrawn or lost message that mentioned it marks it unsent again, so the change is offered again.
