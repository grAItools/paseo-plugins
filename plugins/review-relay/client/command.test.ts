import assert from "node:assert/strict";
import test from "node:test";
import { parseCommand } from "./command.ts";

test("no argument connects", () => {
  assert.deepEqual(parseCommand(""), { kind: "connect" });
  assert.deepEqual(parseCommand("   "), { kind: "connect" });
});

test("off disconnects and send sends now; nothing else does", () => {
  assert.deepEqual(parseCommand("off"), { kind: "disconnect" });
  assert.deepEqual(parseCommand(" off "), { kind: "disconnect" });
  assert.deepEqual(parseCommand("send"), { kind: "send" });
  assert.deepEqual(parseCommand("install"), { kind: "install" });
  // Manual mode is a setting, not a command: these are unknown arguments.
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
  assert.deepEqual(parseCommand("  send it now "), { kind: "send" });
  assert.deepEqual(parseCommand("what is this"), { kind: "usage", arg: "what is this" });
});
