import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { validatePlugins } from "./validate-plugins.mjs";

const VERSION = "1.2.3";

function write(file, contents) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, contents);
}

function writeJson(file, value) {
  write(file, `${JSON.stringify(value, null, 2)}\n`);
}

function updateJson(root, relative, update) {
  const file = path.join(root, relative);
  const value = JSON.parse(readFileSync(file, "utf8"));
  update(value);
  writeJson(file, value);
}

function validFixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "validate-plugins-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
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
    files: ["NOTICE"],
  });
  write(path.join(root, "plugins/demo/README.md"), "# Demo\n");
  write(path.join(root, "plugins/demo/OVERVIEW.md"), "Demo overview.\n");
  write(path.join(root, "plugins/demo/CHANGELOG.md"), `## [Unreleased]\n\n## [${VERSION}] - 2026-12-18\n`);
  write(path.join(root, "plugins/demo/NOTICE"), "Fixture notice.\n");
  write(path.join(root, "plugins/demo/index.client.tsx"), 'import { shared } from "./client/view.ts";\nexport { shared };\n');
  write(path.join(root, "plugins/demo/index.server.ts"), 'import { shared } from "./server/state.ts";\nexport { shared };\n');
  write(path.join(root, "plugins/demo/client/view.ts"), 'export { shared } from "../shared/value.ts";\n');
  write(path.join(root, "plugins/demo/server/state.ts"), 'export { shared } from "../shared/value.ts";\n');
  write(path.join(root, "plugins/demo/shared/value.ts"), "export const shared = 1;\n");
  return root;
}

function expectProblem(root, text) {
  const problems = validatePlugins(root);
  assert.ok(problems.some((problem) => problem.includes(text)), `Expected "${text}" in:\n${problems.join("\n")}`);
}

test("a valid plugin tree passes", (t) => {
  assert.deepEqual(validatePlugins(validFixture(t)), []);
});

test("a manifest id different from the directory fails", (t) => {
  const root = validFixture(t);
  updateJson(root, "plugins/demo/paseo-plugin.json", (manifest) => {
    manifest.id = "other";
  });
  expectProblem(root, "manifest id does not match");
});

test("a lock version mismatch fails", (t) => {
  const root = validFixture(t);
  updateJson(root, "package-lock.json", (lock) => {
    lock.packages["plugins/demo"].version = "9.9.9";
  });
  expectProblem(root, "lock version");
});

test("a missing current-version changelog section fails", (t) => {
  const root = validFixture(t);
  write(path.join(root, "plugins/demo/CHANGELOG.md"), "## [Unreleased]\n\n## [1.2.2] - 2026-12-18\n");
  expectProblem(root, `no dated section for version \"${VERSION}\"`);
});

test("an extra code module in the plugin root fails", (t) => {
  const root = validFixture(t);
  write(path.join(root, "plugins/demo/helper.ts"), "export const helper = 1;\n");
  expectProblem(root, "code modules are not allowed in the plugin root");
});

test("a client import from server code fails", (t) => {
  const root = validFixture(t);
  write(path.join(root, "plugins/demo/client/bad.ts"), 'import "../server/state.ts";\n');
  expectProblem(root, "client code cannot import from server/");
});

test("a relative import escaping the plugin fails", (t) => {
  const root = validFixture(t);
  write(path.join(root, "plugins/demo/shared/bad.ts"), 'import value from "../../../outside.ts";\nexport default value;\n');
  expectProblem(root, "resolves outside the plugin");
});

test("a missing package files entry fails", (t) => {
  const root = validFixture(t);
  updateJson(root, "plugins/demo/package.json", (packageJson) => {
    packageJson.files = ["MISSING_NOTICE"];
  });
  expectProblem(root, 'files entry "MISSING_NOTICE" does not exist');
});

test("a missing coverage script fails", (t) => {
  const root = validFixture(t);
  updateJson(root, "plugins/demo/package.json", (packageJson) => {
    delete packageJson.scripts.coverage;
  });
  expectProblem(root, "package.json has no coverage script");
});

test("runtime dependencies without a manifest build step fail", (t) => {
  const root = validFixture(t);
  updateJson(root, "plugins/demo/package.json", (packageJson) => {
    packageJson.dependencies = { example: "1.0.0" };
  });
  expectProblem(root, "runtime dependencies require a manifest build step");
});
