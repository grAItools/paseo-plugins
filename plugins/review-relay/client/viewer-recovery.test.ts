import assert from "node:assert/strict";
import test from "node:test";
import { renewalAction, ViewerRecovery } from "./viewer-recovery.ts";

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
  assert.equal(renewalAction({ ok: true, running: false }), "recover");
  recovery.recover();
  recovery.recover();
  assert.equal(loads(), 1);
});

test("a renewal of a live viewer does nothing, and a failed renewal is an error, not a reload", () => {
  assert.equal(renewalAction({ ok: true, running: true }), "none");
  assert.equal(renewalAction({ ok: true }), "none");
  assert.equal(renewalAction({ ok: false }), "error");
  assert.equal(renewalAction({ ok: false, running: false }), "error");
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
