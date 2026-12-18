import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  defaultDownloadBinDir,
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
    downloadBinDir: path.join(dir, "downloads", "bin"),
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

test("defaultDownloadBinDir is the plugin's bin folder under PASEO_HOME or ~/.paseo", () => {
  assert.equal(defaultDownloadBinDir({ PASEO_HOME: "/custom/home" }), "/custom/home/plugin-data/review-relay/bin");
  assert.ok(defaultDownloadBinDir({}).endsWith("/plugin-data/review-relay/bin"));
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

test("a downloaded binary comes after the extension and before PATH", async () => {
  await withTempDir(async (dir) => {
    const downloadBin = path.join(dir, "downloads", "bin");
    const downloaded = path.join(downloadBin, "0.12.0", "review-relay");
    await writeFake(downloaded);
    const pathDir = path.join(dir, "path");
    await writeFake(path.join(pathDir, "review-relay"));
    const options = baseOptions(dir, { downloadBinDir: downloadBin, envPath: pathDir });
    // No extension: the download wins over PATH.
    assert.deepEqual(await findBinary(options), { ok: true, binary: { path: downloaded, version: "review-relay 0.11.0" } });
    // With the extension installed, it wins over the download.
    const extDir = path.join(dir, "ext");
    const extBin = path.join(extDir, "bin", "linux-amd64", "review-relay");
    await writeFake(extBin);
    await writeFile(
      options.extensionsJsonPath,
      JSON.stringify([{ identifier: { id: "statiolake.vscode-review-relay" }, version: "0.11.0", location: { path: extDir } }]),
    );
    assert.deepEqual(await findBinary(options), { ok: true, binary: { path: extBin, version: "review-relay 0.11.0" } });
  });
});

test("the newest downloaded version wins over older ones and non-version folders", async () => {
  await withTempDir(async (dir) => {
    const downloadBin = path.join(dir, "downloads", "bin");
    const older = path.join(downloadBin, "0.11.1", "review-relay");
    const newest = path.join(downloadBin, "0.13.2", "review-relay");
    const middle = path.join(downloadBin, "0.12.9", "review-relay");
    await writeFake(older);
    await writeFake(newest);
    await writeFake(middle);
    // A folder that is not a version is never a candidate.
    await writeFake(path.join(downloadBin, ".tmp-x", "review-relay"));
    const result = await findBinary(baseOptions(dir, { downloadBinDir: downloadBin }));
    assert.deepEqual(result, { ok: true, binary: { path: newest, version: "review-relay 0.11.0" } });
  });
});

test("a download folder below MIN_VERSION is skipped, so PATH is used", async () => {
  await withTempDir(async (dir) => {
    const downloadBin = path.join(dir, "downloads", "bin");
    await writeFake(path.join(downloadBin, "0.10.5", "review-relay"));
    const pathDir = path.join(dir, "path");
    const onPath = path.join(pathDir, "review-relay");
    await writeFake(onPath);
    const result = await findBinary(baseOptions(dir, { downloadBinDir: downloadBin, envPath: pathDir }));
    assert.deepEqual(result, { ok: true, binary: { path: onPath, version: "review-relay 0.11.0" } });
  });
});

test("a downloaded binary that reports a version below MIN_VERSION is a hard error, not a skip to PATH", async () => {
  await withTempDir(async (dir) => {
    const downloadBin = path.join(dir, "downloads", "bin");
    await writeFake(path.join(downloadBin, "0.12.0", "review-relay"));
    const pathDir = path.join(dir, "path");
    await writeFake(path.join(pathDir, "review-relay"));
    const result = await findBinary(
      baseOptions(dir, { downloadBinDir: downloadBin, envPath: pathDir, runVersion: async () => "0.10.5" }),
    );
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.error, /review-relay 0\.10\.5 at .* is too old: this plugin needs 0\.11\.0 or newer/);
    }
  });
});

test("a downloaded folder older than the pin is used when nothing newer exists", async () => {
  await withTempDir(async (dir) => {
    const downloadBin = path.join(dir, "downloads", "bin");
    // Older than the pinned 0.12.0 but at or above MIN_VERSION: the lookup must use it.
    const downloaded = path.join(downloadBin, "0.11.2", "review-relay");
    await writeFake(downloaded);
    const result = await findBinary(baseOptions(dir, { downloadBinDir: downloadBin }));
    assert.deepEqual(result, { ok: true, binary: { path: downloaded, version: "review-relay 0.11.0" } });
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

test("nothing found reports the places looked at, the configured setting, and the download offer", async () => {
  await withTempDir(async (dir) => {
    const configured = path.join(dir, "missing-binary");
    const extensionsJsonPath = path.join(dir, "extensions.json");
    const downloadBinDir = path.join(dir, "downloads", "bin");
    const result = await findBinary(
      baseOptions(dir, { settingPath: configured, extensionsJsonPath, downloadBinDir, envPath: path.join(dir, "pathdir") }),
    );
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.error, /not found/);
      assert.ok(result.error.includes(configured), "mentions configured setting");
      assert.ok(result.error.includes(extensionsJsonPath), "mentions extensions.json");
      assert.ok(result.error.includes(downloadBinDir), "mentions the downloads folder");
      assert.ok(result.error.includes("PATH"), "mentions PATH");
      assert.ok(
        result.error.includes("/review-relay install"),
        "says the user can download it",
      );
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
