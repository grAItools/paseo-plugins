import assert from "node:assert/strict";
import test from "node:test";
import { ViewerHandshake } from "./viewer-handshake.ts";

test("a hello before the first frame handle waits for the handle and is answered once", () => {
  const handshake = new ViewerHandshake();
  handshake.noteHello();
  assert.equal(handshake.claimReady(), false, "no handle yet: do not drop ready");
  handshake.setAttached(true);
  assert.equal(handshake.claimReady(), false, "the host is not ready for messages before onLoad");
  handshake.noteLoaded();
  assert.equal(handshake.claimReady(), true);
  assert.equal(handshake.claimReady(), false, "the same document gets only one ready");
});

test("hello after the handle and load callback is answered immediately", () => {
  const handshake = new ViewerHandshake();
  handshake.setAttached(true);
  handshake.noteLoaded();
  assert.equal(handshake.claimReady(), false, "wait for hello first");
  handshake.noteHello();
  assert.equal(handshake.claimReady(), true);
});

test("a new page generation needs and gets a new handshake", () => {
  const handshake = new ViewerHandshake();
  handshake.setAttached(true);
  handshake.noteLoaded();
  handshake.noteHello();
  assert.equal(handshake.claimReady(), true);
  handshake.reset();
  assert.equal(handshake.claimReady(), false);
  handshake.setAttached(true);
  handshake.noteLoaded();
  handshake.noteHello();
  assert.equal(handshake.claimReady(), true);
});

test("a second hello in the same generation, from a reloaded document, is answered again", () => {
  const handshake = new ViewerHandshake();
  handshake.setAttached(true);
  handshake.noteLoaded();
  handshake.noteHello();
  assert.equal(handshake.claimReady(), true);
  handshake.noteHello();
  assert.equal(handshake.claimReady(), true);
  assert.equal(handshake.claimReady(), false);
});

test("a repeated hello advances the document epoch and rejects older responses", () => {
  const handshake = new ViewerHandshake();
  assert.equal(handshake.epoch, 0);
  handshake.noteHello();
  const first = handshake.epoch;
  assert.equal(first, 1);
  assert.equal(handshake.ownsResponse(first), true);
  handshake.noteHello();
  assert.equal(handshake.epoch, 2);
  assert.equal(handshake.ownsResponse(first), false, "the previous document's ids cannot settle new requests");
  assert.equal(handshake.ownsResponse(2), true);
});
