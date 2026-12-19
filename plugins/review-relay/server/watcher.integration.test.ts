import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { spawnProcess } from "@getpaseo/plugin/server";
import { access, constants, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { after, before, test } from "node:test";
import { parseVersion, runVersionDefault } from "./binary.ts";
import { installPinned } from "./download.ts";
import { PIN } from "./pin.ts";
import { startWatcher, type Watcher } from "./watcher.ts";

const execFileAsync = promisify(execFile);

// Opt-in: this file runs the real review-relay. REVIEW_RELAY_INTEGRATION=1 npm test includes it;
// the plain npm test never touches the binary or the network. With REVIEW_RELAY_BINARY set it runs
// that binary; otherwise it downloads the pinned release from GitHub into a temporary Paseo home,
// through the plugin's own installer, and runs that.
const OPT_IN = process.env.REVIEW_RELAY_INTEGRATION === "1";
const SKIP = OPT_IN ? false : "set REVIEW_RELAY_INTEGRATION=1 to run the real review-relay";
const GIVEN_BINARY = process.env.REVIEW_RELAY_BINARY ?? "";

let home: string | undefined;
let binary: string | undefined;

before(async () => {
  if (!OPT_IN) return;
  if (GIVEN_BINARY !== "") {
    // Fail, not skip: a run that asked for the real binary must not pass without it.
    await access(GIVEN_BINARY, constants.X_OK).catch(() => {
      throw new Error(`REVIEW_RELAY_BINARY=${GIVEN_BINARY} is not an executable file`);
    });
    binary = GIVEN_BINARY;
    return;
  }
  home = await mkdtemp(path.join(tmpdir(), "review-relay-integration-home-"));
  binary = (await installPinned({ home, runVersion: runVersionDefault, versionTimeoutMs: 30_000 })).path;
});

after(async () => {
  if (home !== undefined) await rm(home, { recursive: true, force: true });
});

test("the binary under test runs and reports a version", { skip: SKIP, timeout: 10_000 }, async () => {
  const version = parseVersion(await runVersionDefault(binary!, 5_000));
  assert.notEqual(version, null, "review-relay version printed no version");
  // A downloaded binary is the pinned one; a given binary may be any version.
  if (GIVEN_BINARY === "") assert.equal(version, PIN.version);
});

test("real attach supports comments and leaves no child behind", { skip: SKIP, timeout: 20_000 }, async () => {
  const repo = await mkdtemp(path.join(tmpdir(), "review-relay-watcher-repo-"));
  const tmp = await mkdtemp(path.join(tmpdir(), "review-relay-watcher-tmp-"));
  const config = await mkdtemp(path.join(tmpdir(), "review-relay-watcher-config-"));
  let watcher: Watcher | undefined;
  let pid: number | undefined;

  try {
    await execFileAsync("git", ["init"], { cwd: repo });
    watcher = startWatcher(repo, binary!, {
      log: () => {},
      // Review Relay keeps its state in Go's os.UserConfigDir(): $XDG_CONFIG_HOME on Linux, but
      // $HOME/Library/Application Support on macOS, so both point at the temporary folder.
      env: { TMPDIR: tmp, XDG_CONFIG_HOME: config, HOME: config },
      spawn: (command, args, options) => {
        const child = spawnProcess(command, args, options);
        pid = child.pid;
        return child;
      },
    });
    await watcher.ready();
    assert.deepEqual(await watcher.fetchComments(), { overall: "", comments: [] });

    let stateArrived!: () => void;
    const state = new Promise<void>((resolve) => {
      stateArrived = resolve;
    });
    const unsubscribe = watcher.onState(stateArrived);
    try {
      await watcher.request("POST", "/v1/comments", {
        path: "example.ts",
        line: 0,
        body: "watcher integration comment",
        source: "human",
      });
      let stateTimer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          state,
          new Promise<never>((_, reject) => {
            stateTimer = setTimeout(() => reject(new Error("timed out waiting for a state event")), 5_000);
          }),
        ]);
      } finally {
        if (stateTimer !== undefined) clearTimeout(stateTimer);
      }
    } finally {
      unsubscribe();
    }

    const doc = await watcher.fetchComments();
    assert.equal(doc.overall, "");
    assert.equal(doc.comments.length, 1);
    assert.equal(doc.comments[0]!.body, "watcher integration comment");
    assert.equal(doc.comments[0]!.source, "human");
    assert.equal(doc.comments[0]!.path, "example.ts");
    assert.equal(doc.comments[0]!.line, 0);

    assert.notEqual(pid, undefined);
    await watcher.stop();
    assert.throws(() => process.kill(pid!, 0), "attach child is still running after stop");
  } finally {
    await watcher?.stop();
    await rm(repo, { recursive: true, force: true });
    await rm(tmp, { recursive: true, force: true });
    await rm(config, { recursive: true, force: true });
  }
});
