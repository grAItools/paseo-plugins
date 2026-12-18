import assert from "node:assert/strict";
import test from "node:test";
import { parseCommand } from "./command.ts";

test("no argument connects", () => {
  assert.deepEqual(parseCommand(""), { kind: "connect" });
  assert.deepEqual(parseCommand("   "), { kind: "connect" });
});

test("off disconnects, review starts a review, submit sends; nothing else does", () => {
  assert.deepEqual(parseCommand("off"), { kind: "disconnect" });
  assert.deepEqual(parseCommand(" off "), { kind: "disconnect" });
  assert.deepEqual(parseCommand("review"), { kind: "review" });
  assert.deepEqual(parseCommand("submit"), { kind: "submit" });
  // 0.2's send became submit.
  assert.deepEqual(parseCommand("send"), { kind: "usage", arg: "send" });
  assert.deepEqual(parseCommand("install"), { kind: "install" });
  assert.deepEqual(parseCommand("manual"), { kind: "usage", arg: "manual" });
  assert.deepEqual(parseCommand("Off"), { kind: "usage", arg: "Off" });
  assert.deepEqual(parseCommand("Install"), { kind: "usage", arg: "Install" });
});

test("view opens the branch's review, view files every file", () => {
  assert.deepEqual(parseCommand("view"), { kind: "view", view: "branch" });
  assert.deepEqual(parseCommand("view files"), { kind: "view", view: "files" });
  assert.deepEqual(parseCommand("view  files"), { kind: "view", view: "files" });
  assert.deepEqual(parseCommand("view other"), { kind: "view", view: "branch" });
});

test("an unknown argument is passed on whole, for the usage row", () => {
  assert.deepEqual(parseCommand("bogus"), { kind: "usage", arg: "bogus" });
  assert.deepEqual(parseCommand("  submit it now "), { kind: "submit" });
  assert.deepEqual(parseCommand("what is this"), { kind: "usage", arg: "what is this" });
});
