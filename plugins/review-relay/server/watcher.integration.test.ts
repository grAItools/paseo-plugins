import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { spawnProcess } from "@getpaseo/plugin/server";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { startWatcher, type Watcher } from "./watcher.ts";

const BINARY = "/home/enriqueg/.local/bin/review-relay";
const TEMP_BASE = "/tmp/opencode";
const execFileAsync = promisify(execFile);

// Opt-in: this file runs the real review-relay. REVIEW_RELAY_INTEGRATION=1 npm test includes it;
// the plain npm test never touches the binary.
const OPT_IN = process.env.REVIEW_RELAY_INTEGRATION === "1";

test(
  "real attach supports comments and leaves no child behind",
  { skip: !OPT_IN || !existsSync(BINARY), timeout: 20_000 },
  async () => {
    const repo = await mkdtemp(path.join(TEMP_BASE, "review-relay-watcher-repo-"));
    const tmp = await mkdtemp(path.join(TEMP_BASE, "review-relay-watcher-tmp-"));
    const config = await mkdtemp(path.join(TEMP_BASE, "review-relay-watcher-config-"));
    let watcher: Watcher | undefined;
    let pid: number | undefined;

    try {
      await execFileAsync("git", ["init"], { cwd: repo });
      watcher = startWatcher(repo, BINARY, {
        log: () => {},
        env: { TMPDIR: tmp, XDG_CONFIG_HOME: config },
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
  },
);
