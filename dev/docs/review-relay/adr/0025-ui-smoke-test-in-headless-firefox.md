# 0025. Smoke-test the UI in headless Firefox over WebDriver BiDi

- Status: Accepted
- Date: 2026-12-18 (0.3.0)

## Context

The end-to-end test drives the plugin through RPCs, so the rendering of rows and the pill stayed a manual glance. 0.3.0
changed the pill's labels and popover.

## Decision

`e2e/ui.mjs` reuses the e2e harness with the Paseo web app served by the throwaway daemon (`features.webUi.enabled`),
and drives it in headless Firefox over WebDriver BiDi: Firefox's own `--remote-debugging-port` and the `ws` package
already in `node_modules`, with no browser download and no Playwright. It shares `run.mjs`'s lock and runs by hand.

## Consequences

- It needs Firefox on `PATH`.
- Its first screenshots showed the pill cutting labels longer than about 18 characters, hence the shorter labels and a
  unit test that every label fits.
- Its 13 checks are in [e2e.md](../e2e.md#ui-smoke-test-03).
