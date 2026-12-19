import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { releaseCheck } from "./release-check.mjs";

const VERSION = "1.2.3";
const TAG = `demo-v${VERSION}`;

function git(root, args, env = {}) {
  return execFileSync("git", args, {
    cwd: root,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function write(file, contents) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, contents);
}

function writeJson(file, value) {
  write(file, `${JSON.stringify(value, null, 2)}\n`);
}

function writePlugin(root) {
  writeJson(path.join(root, "package.json"), { private: true, license: "BSD-3-Clause" });
  writeJson(path.join(root, "package-lock.json"), {
    lockfileVersion: 3,
    packages: { "plugins/demo": { version: VERSION } },
  });
  writeJson(path.join(root, "plugins/demo/paseo-plugin.json"), {
    id: "demo",
    requirements: { paseo: ">=1.0.0" },
  });
  writeJson(path.join(root, "plugins/demo/package.json"), {
    private: true,
    version: VERSION,
    license: "BSD-3-Clause",
    scripts: { typecheck: "tsc --noEmit", test: "node --test", coverage: "node --test --experimental-test-coverage" },
  });
  write(path.join(root, "plugins/demo/README.md"), "# Demo\n");
  write(path.join(root, "plugins/demo/OVERVIEW.md"), "Demo overview.\n");
  write(path.join(root, "plugins/demo/CHANGELOG.md"), `## [Unreleased]\n\n## [${VERSION}] - 2026-12-18\n`);
  write(path.join(root, "plugins/demo/index.server.ts"), 'import { shared } from "./shared/value.ts";\nexport { shared };\n');
  write(path.join(root, "plugins/demo/shared/value.ts"), "export const shared = 1;\n");
}

function commitAll(root, subject, run = git) {
  run(root, ["add", "-A"]);
  run(root, ["commit", "-m", subject]);
}

function gitFixture(t) {
  const base = mkdtempSync(path.join(os.tmpdir(), "release-check-test-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "work");
  const origin = path.join(base, "origin.git");
  const env = { GIT_CONFIG_GLOBAL: path.join(base, "global.gitconfig") };
  const run = (cwd, args) => git(cwd, args, env);

  mkdirSync(root, { recursive: true });
  run(base, ["init", "--bare", origin]);
  run(base, ["init", root]);
  run(root, ["checkout", "-b", "main"]);
  run(root, ["config", "user.name", "Release Check Test"]);
  run(root, ["config", "user.email", "release-check@example.invalid"]);
  writePlugin(root);
  commitAll(root, "initial", run);
  run(root, ["remote", "add", "origin", origin]);
  run(root, ["push", "-u", "origin", "main"]);
  return { root, run };
}

test("a clean candidate on origin/main passes", (t) => {
  const { root } = gitFixture(t);
  assert.deepEqual(releaseCheck(root, "demo"), { tagName: TAG, problems: [] });
});

test("a dirty working tree fails", (t) => {
  const { root } = gitFixture(t);
  write(path.join(root, "plugins/demo/README.md"), "# Dirty\n");
  const result = releaseCheck(root, "demo");
  assert.ok(result.problems.includes("The working tree is dirty"));
});

test("a candidate ahead of origin/main fails", (t) => {
  const { root, run } = gitFixture(t);
  write(path.join(root, "plugins/demo/README.md"), "# Ahead\n");
  commitAll(root, "unpushed", run);
  const result = releaseCheck(root, "demo");
  assert.ok(result.problems.includes("HEAD is not on origin/main"));
});

test("an existing candidate tag fails", (t) => {
  const { root, run } = gitFixture(t);
  run(root, ["tag", TAG]);
  const result = releaseCheck(root, "demo");
  assert.ok(result.problems.includes(`Tag ${TAG} already exists`));
});

test("tag mode rejects a lightweight tag", (t) => {
  const { root, run } = gitFixture(t);
  run(root, ["tag", TAG]);
  const result = releaseCheck(root, "demo", { tag: true });
  assert.ok(result.problems.includes(`Tag ${TAG} is not annotated`));
});

test("tag mode rejects a tag pointing at another commit", (t) => {
  const { root, run } = gitFixture(t);
  run(root, ["tag", "-a", TAG, "-m", "release"]);
  write(path.join(root, "plugins/demo/README.md"), "# Later\n");
  commitAll(root, "later", run);
  const result = releaseCheck(root, "demo", { tag: true });
  assert.ok(result.problems.includes(`Tag ${TAG} does not point at HEAD`));
});

test("tag mode accepts an annotated tag at HEAD", (t) => {
  const { root, run } = gitFixture(t);
  run(root, ["tag", "-a", TAG, "-m", "release"]);
  assert.deepEqual(releaseCheck(root, "demo", { tag: true }), { tagName: TAG, problems: [] });
});
