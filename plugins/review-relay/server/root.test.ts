import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveRoot } from "./root.ts";

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), "review-relay-root-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("a folder that is not a git repo is its own root", async () => {
  await withTempDir(async (dir) => {
    const folder = path.join(dir, "plain");
    await mkdir(folder);
    assert.equal(await resolveRoot(folder), await realpath(folder));
  });
});

test("a subfolder of a git repo resolves to the repo top-level", async () => {
  await withTempDir(async (dir) => {
    const repo = path.join(dir, "repo");
    const sub = path.join(repo, "a", "b");
    await mkdir(sub, { recursive: true });
    execFileSync("git", ["init", "-q", repo]);
    assert.equal(await resolveRoot(sub), await realpath(repo));
  });
});

test("a symlink to the subfolder resolves to the same root", async () => {
  await withTempDir(async (dir) => {
    const repo = path.join(dir, "repo");
    const sub = path.join(repo, "sub");
    const link = path.join(dir, "link");
    await mkdir(sub, { recursive: true });
    execFileSync("git", ["init", "-q", repo]);
    await symlink(sub, link);
    assert.equal(await resolveRoot(link), await realpath(repo));
    assert.equal(await resolveRoot(link), await resolveRoot(sub));
  });
});

test("a missing folder rejects", async () => {
  await withTempDir(async (dir) => {
    await assert.rejects(() => resolveRoot(path.join(dir, "does-not-exist")), /cannot resolve/);
  });
});
