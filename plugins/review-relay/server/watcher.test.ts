import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { startWatcher, type WatcherChild, type WatcherOptions } from "./watcher.ts";

interface WireRequest {
  id: number;
  method: string;
  path: string;
  body?: unknown;
}

class FakeChild extends EventEmitter implements WatcherChild {
  static nextPid = 10_000;

  readonly pid = FakeChild.nextPid++;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly requests: WireRequest[] = [];
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  private stdinBuffer = "";

  constructor() {
    super();
    this.stdin.on("data", (chunk: Buffer | string) => {
      this.stdinBuffer += chunk.toString();
      const lines = this.stdinBuffer.split("\n");
      this.stdinBuffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.length > 0) this.requests.push(JSON.parse(line) as WireRequest);
      }
    });
    this.stdin.on("finish", () => this.exit(0));
  }

  attached(): void {
    this.write({ type: "attached", endpoint: "http://127.0.0.1:1", root: "/virtual/root", owner: true, session: "s" });
  }

  state(): void {
    this.write({ type: "event", name: "state", data: {} });
  }

  response(id: number, status: number, body: unknown): void {
    this.write({ type: "response", id, status, body });
  }

  write(value: unknown): void {
    this.stdout.write(`${JSON.stringify(value)}\n`);
  }

  exit(code = 1): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.emit("exit", code, null);
    this.stdout.end();
    this.stderr.end();
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.exitCode !== null || this.signalCode !== null) return false;
    this.signalCode = signal;
    this.emit("exit", null, signal);
    this.stdout.end();
    this.stderr.end();
    return true;
  }
}

function setup(t: TestContext, overrides: Partial<WatcherOptions> = {}) {
  const children: FakeChild[] = [];
  const logs: string[] = [];
  const watcher = startWatcher("/virtual/root", "/virtual/bin/review-relay", {
    log: (line) => logs.push(line),
    requestTimeoutMs: 100,
    backoffMs: [5],
    offlineRetryMs: 5,
    stopGraceMs: 10,
    retryDelayMs: 5,
    ...overrides,
    spawn: () => {
      const child = new FakeChild();
      children.push(child);
      return child;
    },
  });
  t.after(async () => {
    await watcher.stop();
  });
  assert.equal(children.length, 1);
  return { watcher, children, logs, first: children[0]! };
}

async function waitFor(condition: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!condition()) {
    if (Date.now() >= deadline) assert.fail(message);
    await delay(2);
  }
}

test("attached resolves ready and state events reach listeners, including re-attach", async (t) => {
  const { watcher, first } = setup(t);
  const ready = watcher.ready();
  assert.equal(watcher.status, "starting");
  first.attached();
  await ready;
  assert.equal(watcher.status, "online");
  assert.equal(watcher.lastError, null);

  let states = 0;
  const unsubscribe = watcher.onState(() => {
    states += 1;
  });
  first.state();
  assert.equal(states, 1);
  first.attached();
  assert.equal(states, 2);
  unsubscribe();
  first.state();
  assert.equal(states, 2);
});

test("out-of-order responses are matched by request id", async (t) => {
  const { watcher, first } = setup(t);
  first.attached();
  await watcher.ready();

  const one = watcher.request("GET", "/one");
  const two = watcher.request("POST", "/two", { value: 2 });
  assert.equal(first.requests.length, 2);
  first.response(first.requests[1]!.id, 200, { answer: "two" });
  first.response(first.requests[0]!.id, 200, { answer: "one" });
  assert.deepEqual(await one, { answer: "one" });
  assert.deepEqual(await two, { answer: "two" });
  assert.deepEqual(first.requests[1]!.body, { value: 2 });
});

test("a timeout rejects and a late response for that id is dropped", async (t) => {
  const { watcher, first } = setup(t, { requestTimeoutMs: 5 });
  first.attached();
  await watcher.ready();

  const pending = watcher.request("POST", "/slow");
  await assert.rejects(pending, /timed out after 5 ms/);
  assert.equal(first.requests.length, 1);
  first.response(first.requests[0]!.id, 200, { too: "late" });
  await delay(10);
  assert.equal(watcher.status, "online");
  assert.equal(first.requests.length, 1);
});

test("GET is retried once after a 503 using a fresh id", async (t) => {
  const { watcher, first } = setup(t);
  first.attached();
  await watcher.ready();

  const pending = watcher.request("GET", "/retry");
  first.response(first.requests[0]!.id, 503, { message: "reconnecting" });
  await waitFor(() => first.requests.length === 2, "GET retry was not written");
  assert.notEqual(first.requests[0]!.id, first.requests[1]!.id);
  first.response(first.requests[0]!.id, 200, { stale: true });
  first.response(first.requests[1]!.id, 200, { retried: true });
  assert.deepEqual(await pending, { retried: true });
});

test("a non-GET request is not retried after a 503", async (t) => {
  const { watcher, first } = setup(t);
  first.attached();
  await watcher.ready();

  const pending = watcher.request("POST", "/write", { value: 1 });
  const rejection = assert.rejects(pending, /HTTP 503: reconnecting/);
  first.response(first.requests[0]!.id, 503, { message: "reconnecting" });
  await rejection;
  await delay(15);
  assert.equal(first.requests.length, 1);
});

test("an error response reads the server's error field, with message as the fallback", async (t) => {
  const { watcher, first } = setup(t);
  first.attached();
  await watcher.ready();

  // The review server sends {"error": …} (server.go), so that field is the detail.
  const withError = watcher.request("POST", "/a");
  const rejectionA = assert.rejects(withError, /POST \/a failed with HTTP 400: unknown field "source"/);
  first.response(first.requests[0]!.id, 400, { error: 'unknown field "source"' });
  await rejectionA;

  const withMessage = watcher.request("POST", "/b");
  const rejectionB = assert.rejects(withMessage, /POST \/b failed with HTTP 500: old style/);
  first.response(first.requests[1]!.id, 500, { message: "old style" });
  await rejectionB;

  const bare = watcher.request("POST", "/c");
  const rejectionC = assert.rejects(bare, /POST \/c failed with HTTP 503$/);
  first.response(first.requests[2]!.id, 503, {});
  await rejectionC;
  assert.equal(first.requests.length, 3);
});

test("a transient exit restarts with backoff and returns to online", async (t) => {
  const { watcher, children, first } = setup(t, { backoffMs: [10] });
  first.attached();
  await watcher.ready();
  first.exit(1);
  assert.equal(watcher.status, "starting");
  assert.equal(children.length, 1, "restart must wait for its backoff timer");
  await waitFor(() => children.length === 2, "watcher did not restart");
  children[1]!.attached();
  await waitFor(() => watcher.status === "online", "watcher did not come online");
});

test("an in-flight GET is retried only after the restarted child attaches", async (t) => {
  const { watcher, children, first } = setup(t);
  first.attached();
  await watcher.ready();
  const pending = watcher.request("GET", "/in-flight");
  assert.equal(first.requests.length, 1);
  first.exit(1);

  await waitFor(() => children.length === 2, "replacement child was not spawned");
  await delay(15);
  assert.equal(children[1]!.requests.length, 0, "retry ran before attached");
  children[1]!.attached();
  await waitFor(() => children[1]!.requests.length === 1, "retry was not sent after attached");
  children[1]!.response(children[1]!.requests[0]!.id, 200, { ok: true });
  assert.deepEqual(await pending, { ok: true });
});

test("ten failures set offline, and a later attached returns to online", async (t) => {
  const { watcher, children } = setup(t, { backoffMs: [1], offlineRetryMs: 5 });
  const readyRejected = assert.rejects(watcher.ready(), /exited with code 1/);
  for (let index = 0; index < 10; index += 1) {
    children[index]!.exit(1);
    if (index < 9) {
      await waitFor(() => children.length === index + 2, `missing restart ${index + 2}`);
    }
  }
  await readyRejected;
  assert.equal(watcher.status, "offline");
  assert.match(watcher.lastError ?? "", /exited with code 1/);
  await waitFor(() => children.length === 11, "offline retry was not attempted");
  children[10]!.attached();
  await waitFor(() => watcher.status === "online", "successful offline retry did not recover");
  await watcher.ready();
});

test("stop closes stdin, rejects pending work, and does not restart", async (t) => {
  const { watcher, children, first } = setup(t);
  first.attached();
  await watcher.ready();
  const pending = watcher.request("POST", "/pending");
  const rejection = assert.rejects(pending, /watcher stopped/);
  await watcher.stop();
  await rejection;
  assert.equal(first.stdin.writableEnded, true);
  assert.notEqual(first.exitCode, null);
  await delay(20);
  assert.equal(children.length, 1);
  await watcher.stop();
});

test("partial stdout chunks are parsed and fetchComments validates its body", async (t) => {
  const { watcher, first, logs } = setup(t);
  first.stdout.write('{"type":"att');
  assert.equal(watcher.status, "starting");
  first.stdout.write('ached","endpoint":"e","root":"r","owner":true,"session":"s"}\nnot json\n');
  await watcher.ready();
  assert.ok(logs.some((line) => line.includes("ignoring non-JSON stdout: not json")));

  const pending = watcher.fetchComments();
  const response = `${JSON.stringify({
    type: "response",
    id: first.requests[0]!.id,
    status: 200,
    body: { overall: "overall", comments: [{ id: "c1" }] },
  })}\n`;
  first.stdout.write(response.slice(0, 17));
  await delay(2);
  first.stdout.write(response.slice(17));
  const doc = await pending;
  assert.equal(doc.overall, "overall");
  assert.equal(doc.comments.length, 1);
});

test("stop terminates a child that ignores stdin EOF after the grace period", async (t) => {
  const { watcher, first } = setup(t, { stopGraceMs: 5 });
  first.attached();
  await watcher.ready();
  first.stdin.removeAllListeners("finish");
  await watcher.stop();
  assert.equal(first.signalCode, "SIGKILL");
});

test("a request waiting for attach times out instead of waiting forever", async (t) => {
  const { watcher, first } = setup(t);
  // Never attached: the GET waits, times out (100 ms), is retried once, and then rejects.
  const started = Date.now();
  await assert.rejects(watcher.request("GET", "/v1/comments"), /timed out waiting for review-relay to attach/);
  assert.ok(Date.now() - started < 1_000);
  assert.equal(first.requests.length, 0);
  // A request made after attach is written as usual.
  first.attached();
  await watcher.ready();
  const pending = watcher.request("GET", "/after");
  assert.equal(first.requests.length, 1);
  first.response(first.requests[0]!.id, 200, { ok: true });
  assert.deepEqual(await pending, { ok: true });
});

function setupResolving(
  t: TestContext,
  resolveBinary: () => Promise<string | null>,
  missing: Set<string> = new Set(),
) {
  const children: FakeChild[] = [];
  const commands: string[] = [];
  const watcher = startWatcher("/virtual/root", "/virtual/old/review-relay", {
    log: () => undefined,
    requestTimeoutMs: 100,
    backoffMs: [5],
    offlineRetryMs: 5,
    stopGraceMs: 10,
    resolveBinary,
    checkPaths: (_root, binaryPath) => (missing.has(binaryPath) ? `review-relay binary is missing: ${binaryPath}` : null),
    spawn: (command) => {
      commands.push(command);
      const child = new FakeChild();
      children.push(child);
      return child;
    },
  });
  t.after(async () => {
    await watcher.stop();
  });
  return { watcher, children, commands };
}

test("a restart finds the binary again and uses the new path", async (t) => {
  let calls = 0;
  const { watcher, children, commands } = setupResolving(t, async () => {
    calls += 1;
    return "/virtual/new/review-relay";
  });
  assert.equal(calls, 0, "the first launch uses the path it was given");
  children[0]!.attached();
  await watcher.ready();
  children[0]!.exit(1);
  await waitFor(() => children.length === 2, "watcher did not restart");
  assert.deepEqual(commands, ["/virtual/old/review-relay", "/virtual/new/review-relay"]);
  assert.equal(calls, 1);
  children[1]!.attached();
  await waitFor(() => watcher.status === "online", "watcher did not come online");
});

test("a failed or empty lookup keeps the old path", async (t) => {
  const answers: (() => Promise<string | null>)[] = [async () => null, async () => Promise.reject(new Error("boom"))];
  const { children, commands } = setupResolving(t, () => answers.shift()!());
  children[0]!.exit(1);
  await waitFor(() => children.length === 2, "first restart missing");
  children[1]!.exit(1);
  await waitFor(() => children.length === 3, "second restart missing");
  assert.deepEqual(new Set(commands), new Set(["/virtual/old/review-relay"]));
});

test("stop while the binary is being looked up starts nothing", async (t) => {
  let release: (value: string | null) => void = () => undefined;
  const { watcher, children } = setupResolving(t, () => new Promise((resolve) => (release = resolve)));
  children[0]!.exit(1);
  await delay(20);
  await watcher.stop();
  release("/virtual/new/review-relay");
  await delay(20);
  assert.equal(children.length, 1);
});

test("a removed binary does not leave the watcher offline: the restart finds the new one", async (t) => {
  const missing = new Set<string>();
  let found: string | null = null;
  const { watcher, children, commands } = setupResolving(t, async () => found, missing);
  children[0]!.attached();
  await watcher.ready();
  // The old version's folder is removed while attach runs, then attach exits.
  missing.add("/virtual/old/review-relay");
  children[0]!.exit(1);
  await delay(30);
  assert.equal(children.length, 1, "nothing to start while no binary is found");
  assert.notEqual(watcher.status, "online");
  found = "/virtual/new/review-relay";
  await waitFor(() => children.length === 2, "watcher did not restart on the new binary");
  assert.deepEqual(commands, ["/virtual/old/review-relay", "/virtual/new/review-relay"]);
  children[1]!.attached();
  await waitFor(() => watcher.status === "online", "watcher did not come online");
});

test("without resolveBinary a missing binary still fails permanently", async (t) => {
  const missing = new Set<string>();
  const children: FakeChild[] = [];
  const watcher = startWatcher("/virtual/root", "/virtual/old/review-relay", {
    log: () => undefined,
    backoffMs: [5],
    offlineRetryMs: 5,
    stopGraceMs: 10,
    checkPaths: (_root, binaryPath) => (missing.has(binaryPath) ? "missing" : null),
    spawn: () => {
      const child = new FakeChild();
      children.push(child);
      return child;
    },
  });
  t.after(async () => {
    await watcher.stop();
  });
  missing.add("/virtual/old/review-relay");
  children[0]!.exit(1);
  await delay(30);
  assert.equal(watcher.status, "offline");
  assert.equal(children.length, 1);
});
