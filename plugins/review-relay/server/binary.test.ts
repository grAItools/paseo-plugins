import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  defaultExtensionsJsonPath,
  findBinary,
  goPlatformDir,
  parseVersion,
  type FindBinaryOptions,
} from "./binary.ts";

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), "review-relay-binary-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeFake(file: string) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "");
}

function baseOptions(dir: string, overrides: Partial<FindBinaryOptions> = {}): FindBinaryOptions {
  return {
    settingPath: "",
    extensionsJsonPath: path.join(dir, "extensions.json"),
    envPath: "",
    platform: "linux",
    arch: "x64",
    runVersion: async () => "review-relay 0.11.0",
    ...overrides,
  };
}

test("defaultExtensionsJsonPath uses PASEO_HOME or ~/.paseo", () => {
  assert.equal(
    defaultExtensionsJsonPath({ PASEO_HOME: "/custom/home" }),
    "/custom/home/plugin-data/paseo-vscode/extensions/extensions.json",
  );
  const home = defaultExtensionsJsonPath({});
  assert.ok(home.endsWith("/plugin-data/paseo-vscode/extensions/extensions.json"));
});

test("goPlatformDir maps Node names to Go names", () => {
  assert.equal(goPlatformDir("linux", "x64"), "linux-amd64");
  assert.equal(goPlatformDir("linux", "arm64"), "linux-arm64");
  assert.equal(goPlatformDir("darwin", "x64"), "darwin-amd64");
  assert.equal(goPlatformDir("darwin", "arm64"), "darwin-arm64");
  assert.equal(goPlatformDir("win32", "x64"), "windows-amd64");
  assert.equal(goPlatformDir("win32", "arm64"), "windows-arm64");
  assert.equal(goPlatformDir("linux", "ia32"), null);
  assert.equal(goPlatformDir("freebsd", "x64"), null);
});

test("the setting wins over all other candidates", async () => {
  await withTempDir(async (dir) => {
    const setting = path.join(dir, "custom", "review-relay");
    await writeFake(setting);
    const result = await findBinary(baseOptions(dir, { settingPath: setting }));
    assert.deepEqual(result, { ok: true, binary: { path: setting, version: "review-relay 0.11.0" } });
  });
});

test("extensions.json picks the newest matching version and maps x64 to amd64", async () => {
  await withTempDir(async (dir) => {
    const extRoot = path.join(dir, "extensions");
    const oldDir = path.join(extRoot, "statiolake.vscode-review-relay-0.9.0");
    const newDir = path.join(extRoot, "statiolake.vscode-review-relay-0.11.0");
    const otherDir = path.join(extRoot, "other-2.0.0");
    const oldBin = path.join(oldDir, "bin", "linux-amd64", "review-relay");
    const newBin = path.join(newDir, "bin", "linux-amd64", "review-relay");
    await writeFake(oldBin);
    await writeFake(newBin);
    await writeFake(path.join(otherDir, "bin", "linux-amd64", "review-relay"));
    const extensionsJsonPath = path.join(extRoot, "extensions.json");
    await writeFile(
      extensionsJsonPath,
      JSON.stringify([
        { identifier: { id: "statiolake.vscode-review-relay" }, version: "0.9.0", location: { path: oldDir } },
        { identifier: { id: "other.publisher" }, version: "99.0.0", location: { path: otherDir } },
        {
          identifier: { id: "Statiolake.VSCode-Review-Relay" },
          version: "0.11.0",
          location: { path: newDir },
          relativeLocation: "statiolake.vscode-review-relay-0.11.0",
        },
        { identifier: { id: "statiolake.vscode-review-relay" }, version: "0.10.0", location: { path: oldDir } },
      ]),
    );
    const result = await findBinary(baseOptions(dir, { extensionsJsonPath }));
    assert.deepEqual(result, { ok: true, binary: { path: newBin, version: "review-relay 0.11.0" } });
  });
});

test("extensions.json falls back to relativeLocation when location.path is missing", async () => {
  await withTempDir(async (dir) => {
    const extRoot = path.join(dir, "extensions");
    const newBin = path.join(extRoot, "statiolake.vscode-review-relay-0.11.0", "bin", "linux-amd64", "review-relay");
    await writeFake(newBin);
    const extensionsJsonPath = path.join(extRoot, "extensions.json");
    await mkdir(extRoot, { recursive: true });
    await writeFile(
      extensionsJsonPath,
      JSON.stringify([
        {
          identifier: { id: "statiolake.vscode-review-relay" },
          version: "0.11.0",
          relativeLocation: "statiolake.vscode-review-relay-0.11.0",
        },
      ]),
    );
    const result = await findBinary(baseOptions(dir, { extensionsJsonPath }));
    assert.deepEqual(result, { ok: true, binary: { path: newBin, version: "review-relay 0.11.0" } });
  });
});

test("missing or malformed extensions.json falls through to PATH", async () => {
  await withTempDir(async (dir) => {
    const missingJson = path.join(dir, "missing.json");
    const binDir = path.join(dir, "bin");
    const pathBin = path.join(binDir, "review-relay");
    await writeFake(pathBin);
    const missing = await findBinary(baseOptions(dir, { extensionsJsonPath: missingJson, envPath: binDir }));
    assert.deepEqual(missing, { ok: true, binary: { path: pathBin, version: "review-relay 0.11.0" } });

    const malformedJson = path.join(dir, "malformed.json");
    await writeFile(malformedJson, "{not json");
    const malformed = await findBinary(baseOptions(dir, { extensionsJsonPath: malformedJson, envPath: binDir }));
    assert.deepEqual(malformed, { ok: true, binary: { path: pathBin, version: "review-relay 0.11.0" } });
  });
});

test("a candidate that does not answer version is skipped", async () => {
  await withTempDir(async (dir) => {
    const bad = path.join(dir, "bad");
    const goodDir = path.join(dir, "good");
    const good = path.join(goodDir, "review-relay");
    await writeFake(bad);
    await writeFake(good);
    const result = await findBinary(
      baseOptions(dir, {
        settingPath: bad,
        envPath: goodDir,
        runVersion: async (p) => {
          if (p === bad) throw new Error("boom");
          return "review-relay 0.11.0";
        },
      }),
    );
    assert.deepEqual(result, { ok: true, binary: { path: good, version: "review-relay 0.11.0" } });
  });
});

test("nothing found reports the places looked at and the configured setting", async () => {
  await withTempDir(async (dir) => {
    const configured = path.join(dir, "missing-binary");
    const extensionsJsonPath = path.join(dir, "extensions.json");
    const result = await findBinary(
      baseOptions(dir, { settingPath: configured, extensionsJsonPath, envPath: path.join(dir, "pathdir") }),
    );
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.error, /not found/);
      assert.ok(result.error.includes(configured), "mentions configured setting");
      assert.ok(result.error.includes(extensionsJsonPath), "mentions extensions.json");
      assert.ok(result.error.includes("PATH"), "mentions PATH");
    }
  });
});

test("parseVersion finds x.y.z in each output style", () => {
  assert.equal(parseVersion("0.12.0"), "0.12.0");
  assert.equal(parseVersion("v0.12.0\n"), "0.12.0");
  assert.equal(parseVersion("review-relay 0.11.0"), "0.11.0");
  assert.equal(parseVersion("(devel)"), null);
});

test("an old first binary fails the lookup instead of falling through to PATH", async () => {
  await withTempDir(async (dir) => {
    const setting = path.join(dir, "old", "review-relay");
    const onPath = path.join(dir, "path", "review-relay");
    await writeFake(setting);
    await writeFake(onPath);
    const result = await findBinary(
      baseOptions(dir, {
        settingPath: setting,
        envPath: path.dirname(onPath),
        runVersion: async (candidate) => (candidate === setting ? "0.10.3" : "0.12.0"),
      }),
    );
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.error, /review-relay 0\.10\.3 at .* is too old: this plugin needs 0\.11\.0 or newer/);
  });
});

test("a binary without a version number, such as a dev build, is accepted", async () => {
  await withTempDir(async (dir) => {
    const setting = path.join(dir, "dev", "review-relay");
    await writeFake(setting);
    const result = await findBinary(baseOptions(dir, { settingPath: setting, runVersion: async () => "(devel)" }));
    assert.deepEqual(result, { ok: true, binary: { path: setting, version: "(devel)" } });
  });
});
