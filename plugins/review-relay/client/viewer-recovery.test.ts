import assert from "node:assert/strict";
import test from "node:test";
import { ViewerRecovery } from "./viewer-recovery.ts";

function harness() {
  let loads = 0;
  const recovery = new ViewerRecovery(() => {
    loads += 1;
  });
  return { recovery, loads: () => loads };
}

test("a failure burst gives one reload", () => {
  const { recovery, loads } = harness();
  assert.equal(recovery.recover(), true);
  assert.equal(recovery.recover(), false);
  assert.equal(recovery.recover(), false);
  assert.equal(loads(), 1);
});

test("a successful request rearms one later failure burst", () => {
  const { recovery, loads } = harness();
  recovery.recover();
  recovery.requestSucceeded();
  assert.equal(recovery.recover(), true);
  assert.equal(recovery.recover(), false);
  assert.equal(loads(), 2);
});

test("a renewal that reports a missing viewer gives one reload", () => {
  const { recovery, loads } = harness();
  const answer = { ok: true, running: false };
  if (answer.running === false) recovery.recover();
  recovery.recover();
  assert.equal(loads(), 1);
});

test("a failed load has no automatic retry until an explicit reset", () => {
  const { recovery, loads } = harness();
  recovery.pageLoadFailed();
  assert.equal(recovery.recover(), false);
  assert.equal(loads(), 0);
  recovery.reset();
  assert.equal(recovery.recover(), true);
  assert.equal(loads(), 1);
});
