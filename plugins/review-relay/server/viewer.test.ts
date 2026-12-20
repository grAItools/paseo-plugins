import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { type ViewerChild, Viewers, VIEWER_LEASE_MS, viewArgs } from "./viewer.ts";
import type { Clock } from "./types.ts";

class FakeClock implements Clock {
  time = 1_000_000;
  private sequence = 0;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();

  now(): number {
    return this.time;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.sequence;
    this.timers.set(id, { at: this.time + ms, fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  async advance(ms: number): Promise<void> {
    const target = this.time + ms;
    for (;;) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!due) break;
      const [id, timer] = due;
      this.time = timer.at;
      this.timers.delete(id);
      timer.fn();
      // Lease expiry terminates through a promise; let it settle before scheduling the next one.
      for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
    }
    this.time = target;
  }
}

class FakeChild extends EventEmitter implements ViewerChild {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  terminated = false;
}

function harness(startTimeoutMs = 1000, clock?: Clock) {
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
    clock,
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

test("only the first URL line counts; later output is ignored", async () => {
  const { viewers, spawned } = harness();
  const url = viewers.open("/repo", "/bin/rr", "branch");
  spawned[0]!.child.stdout.write("http://127.0.0.1:45795/\nlistening\nhttp://127.0.0.1:1/\n");
  assert.equal(await url, "http://127.0.0.1:45795/");
  spawned[0]!.child.stdout.write("http://127.0.0.1:2/\n");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(viewers.peek("/repo", "branch"), "http://127.0.0.1:45795/");
  assert.equal(await viewers.open("/repo", "/bin/rr", "branch"), "http://127.0.0.1:45795/");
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

test("a pane lease expires after 90 seconds and stops an otherwise unused viewer", async () => {
  const clock = new FakeClock();
  const { viewers, spawned } = harness(1000, clock);
  const url = viewers.acquire("/repo", "/bin/rr", "branch", "pane-a");
  spawned[0]!.child.stdout.write("http://127.0.0.1:1/\n");
  await url;

  await clock.advance(VIEWER_LEASE_MS - 1);
  assert.equal(spawned[0]!.child.terminated, false);
  await clock.advance(1);
  assert.equal(spawned[0]!.child.terminated, true);
  assert.equal(viewers.peek("/repo", "branch"), null);
  assert.equal(viewers.renew("/repo", "branch", "pane-a"), false, "an expired lease cannot revive its viewer");
  await viewers.stop();
});

test("renewal keeps a lease alive, with the 90 seconds measured from the latest renewal", async () => {
  const clock = new FakeClock();
  const { viewers, spawned } = harness(1000, clock);
  const url = viewers.acquire("/repo", "/bin/rr", "branch", "pane-a");
  spawned[0]!.child.stdout.write("http://127.0.0.1:1/\n");
  await url;

  await clock.advance(30_000);
  assert.equal(viewers.renew("/repo", "branch", "pane-a"), true);
  await clock.advance(30_000);
  assert.equal(viewers.renew("/repo", "branch", "pane-a"), true);
  await clock.advance(VIEWER_LEASE_MS - 1);
  assert.equal(spawned[0]!.child.terminated, false);
  await clock.advance(1);
  assert.equal(spawned[0]!.child.terminated, true);
  await viewers.stop();
});

test("one pane can release without stopping another pane or a browser hold", async () => {
  const clock = new FakeClock();
  const { viewers, spawned } = harness(1000, clock);
  const first = viewers.acquire("/repo", "/bin/rr", "branch", "pane-a");
  const second = viewers.acquire("/repo", "/bin/rr", "branch", "pane-b");
  assert.equal(first, second, "both panes share one process");
  spawned[0]!.child.stdout.write("http://127.0.0.1:1/\n");
  await first;

  await viewers.release("/repo", "branch", "pane-a");
  assert.equal(spawned[0]!.child.terminated, false, "pane-b still holds it");
  await viewers.release("/repo", "branch", "pane-b");
  assert.equal(spawned[0]!.child.terminated, true, "the last release stops it");

  const browser = viewers.open("/repo", "/bin/rr", "branch");
  const pane = viewers.acquire("/repo", "/bin/rr", "branch", "pane-c");
  spawned[1]!.child.stdout.write("http://127.0.0.1:2/\n");
  await Promise.all([browser, pane]);
  await viewers.release("/repo", "branch", "pane-c");
  await clock.advance(VIEWER_LEASE_MS * 2);
  assert.equal(spawned[1]!.child.terminated, false, "a browser hold has no lease expiry");
  await viewers.stop();
  assert.equal(spawned[1]!.child.terminated, true);
});
