import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { type ViewerChild, Viewers, viewArgs } from "./viewer.ts";

class FakeChild extends EventEmitter implements ViewerChild {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  terminated = false;
}

function harness(startTimeoutMs = 1000) {
  const spawned: { command: string; args: string[]; cwd: string; child: FakeChild }[] = [];
  const viewers = new Viewers({
    spawn: (command, args, options) => {
      const child = new FakeChild();
      spawned.push({ command, args, cwd: options.cwd, child });
      return child;
    },
    terminate: async (child) => {
      (child as FakeChild).terminated = true;
    },
    startTimeoutMs,
  });
  return { viewers, spawned };
}

test("view kinds map to review-relay arguments", () => {
  assert.deepEqual(viewArgs("branch"), ["--no-window", "--branch"]);
  assert.deepEqual(viewArgs("files"), ["--no-window"]);
});

test("open resolves the URL printed on stdout and runs in the root", async () => {
  const { viewers, spawned } = harness();
  const url = viewers.open("/repo", "/bin/rr", "branch");
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0]!.command, "/bin/rr");
  assert.equal(spawned[0]!.cwd, "/repo");
  spawned[0]!.child.stdout.write("http://127.0.0.1:4");
  spawned[0]!.child.stdout.write("5795/\n");
  assert.equal(await url, "http://127.0.0.1:45795/");
  await viewers.stop();
});

test("a running viewer is reused per root and kind", async () => {
  const { viewers, spawned } = harness();
  const first = viewers.open("/repo", "/bin/rr", "branch");
  spawned[0]!.child.stdout.write("http://127.0.0.1:1/\n");
  await first;
  assert.equal(await viewers.open("/repo", "/bin/rr", "branch"), "http://127.0.0.1:1/");
  assert.equal(spawned.length, 1);
  const files = viewers.open("/repo", "/bin/rr", "files");
  assert.equal(spawned.length, 2);
  spawned[1]!.child.stdout.write("http://127.0.0.1:2/\n");
  assert.equal(await files, "http://127.0.0.1:2/");
  await viewers.stop();
});

test("a viewer that exits is restarted by the next open", async () => {
  const { viewers, spawned } = harness();
  const first = viewers.open("/repo", "/bin/rr", "branch");
  spawned[0]!.child.stdout.write("http://127.0.0.1:1/\n");
  await first;
  spawned[0]!.child.emit("exit", 0);
  const second = viewers.open("/repo", "/bin/rr", "branch");
  assert.equal(spawned.length, 2);
  spawned[1]!.child.stdout.write("http://127.0.0.1:3/\n");
  assert.equal(await second, "http://127.0.0.1:3/");
  await viewers.stop();
});

test("an exit before the URL rejects with the last stderr line", async () => {
  const { viewers, spawned } = harness();
  const url = viewers.open("/repo", "/bin/rr", "branch");
  spawned[0]!.child.stderr.write("warming up\nno upstream branch\n");
  await new Promise((resolve) => setImmediate(resolve));
  spawned[0]!.child.emit("exit", 1);
  await assert.rejects(url, /exited \(code 1\): no upstream branch/);
  viewers.open("/repo", "/bin/rr", "branch").catch(() => undefined);
  assert.equal(spawned.length, 2);
  await viewers.stop();
});

test("no URL within the start timeout rejects and stops the process", async () => {
  const { viewers, spawned } = harness(20);
  await assert.rejects(viewers.open("/repo", "/bin/rr", "branch"), /printed no URL/);
  assert.equal(spawned[0]!.child.terminated, true);
  await viewers.stop();
});

test("stop terminates every viewer and refuses new ones", async () => {
  const { viewers, spawned } = harness();
  const a = viewers.open("/a", "/bin/rr", "branch");
  const b = viewers.open("/b", "/bin/rr", "files");
  spawned[0]!.child.stdout.write("http://127.0.0.1:1/\n");
  spawned[1]!.child.stdout.write("http://127.0.0.1:2/\n");
  await Promise.all([a, b]);
  await viewers.stop();
  assert.deepEqual(
    spawned.map((entry) => entry.child.terminated),
    [true, true],
  );
  await assert.rejects(viewers.open("/a", "/bin/rr", "branch"), /stopping/);
});
