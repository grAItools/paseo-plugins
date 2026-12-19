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
  inspectBinaryLocations,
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

// The settings screen's report (inspectBinaryLocations) and the lookup (findBinary) share their
// sources; these tests check the report and that it marks the binary the lookup uses.

/** A temp tree with one binary per place: setting, extension, a download and a PATH folder. */
async function everyPlace(dir: string) {
  const setting = path.join(dir, "custom", "review-relay");
  const extDir = path.join(dir, "extensions", "statiolake.vscode-review-relay-0.12.0");
  const extension = path.join(extDir, "bin", "linux-amd64", "review-relay");
  const extensionsJsonPath = path.join(dir, "extensions", "extensions.json");
  const downloadBinDir = path.join(dir, "downloads", "bin");
  const download = path.join(downloadBinDir, "0.12.0", "review-relay");
  const pathDir = path.join(dir, "path-bin");
  const onPath = path.join(pathDir, "review-relay");
  for (const file of [setting, extension, download, onPath]) await writeFake(file);
  await writeFile(
    extensionsJsonPath,
    JSON.stringify([{ identifier: { id: "statiolake.vscode-review-relay" }, version: "0.12.0", location: { path: extDir } }]),
  );
  return { setting, extension, extensionsJsonPath, downloadBinDir, download, pathDir, onPath };
}

/** A downloads folder that does not exist. */
function noDownloads(dir: string): string {
  return path.join(dir, "no-downloads", "bin");
}

/** Both functions on the same options; asserts the report's binary in use is the lookup's. */
async function inspectAndFind(options: FindBinaryOptions) {
  const report = await inspectBinaryLocations(options);
  const lookup = await findBinary(options);
  const used = report.locations.find((location) => location.source === report.used);
  if (lookup.ok) {
    assert.equal(used?.path, lookup.binary.path, "the report's binary in use is the lookup's");
    assert.equal(report.error, undefined);
  } else {
    assert.equal(report.used, null);
    if (report.error !== undefined) assert.equal(report.error, lookup.error, "a too-old error is the lookup's own");
  }
  return report;
}

test("the report with nothing anywhere lists every place as empty and uses none", async () => {
  await withTempDir(async (dir) => {
    const report = await inspectAndFind(baseOptions(dir, { envPath: path.join(dir, "empty-path") }));
    assert.equal(report.used, null);
    assert.equal(report.error, undefined);
    assert.deepEqual(
      report.locations.map((location) => [location.source, location.state]),
      [
        ["setting", "unset"],
        ["extension", "missing"],
        ["download", "missing"],
        ["path", "missing"],
      ],
    );
    assert.equal(report.locations[1]!.where, path.join(dir, "extensions.json"));
    assert.match(report.locations[1]!.detail ?? "", /extension is not installed/);
    assert.equal(report.locations[2]!.where, path.join(dir, "downloads", "bin"));
    assert.match(report.locations[3]!.detail ?? "", /not in any of the 1 PATH folders/);
  });
});

test("the report finds a binary in every place and uses the first, the setting", async () => {
  await withTempDir(async (dir) => {
    const places = await everyPlace(dir);
    const report = await inspectAndFind(
      baseOptions(dir, {
        settingPath: places.setting,
        extensionsJsonPath: places.extensionsJsonPath,
        downloadBinDir: places.downloadBinDir,
        envPath: places.pathDir,
        runVersion: async () => "review-relay 0.12.0",
      }),
    );
    assert.equal(report.used, "setting");
    assert.deepEqual(
      report.locations.map((location) => [location.source, location.state, location.path, location.version]),
      [
        ["setting", "found", places.setting, "0.12.0"],
        ["extension", "found", places.extension, "0.12.0"],
        ["download", "found", places.download, "0.12.0"],
        ["path", "found", places.onPath, "0.12.0"],
      ],
    );
  });
});

test("the report uses each later place when the earlier ones are empty", async () => {
  await withTempDir(async (dir) => {
    const places = await everyPlace(dir);
    const runVersion = async () => "review-relay 0.12.0";
    const extension = await inspectAndFind(
      baseOptions(dir, { extensionsJsonPath: places.extensionsJsonPath, downloadBinDir: places.downloadBinDir, runVersion }),
    );
    assert.equal(extension.used, "extension");
    const download = await inspectAndFind(
      baseOptions(dir, { downloadBinDir: places.downloadBinDir, envPath: places.pathDir, runVersion }),
    );
    assert.equal(download.used, "download");
    const onPath = await inspectAndFind(baseOptions(dir, { downloadBinDir: noDownloads(dir), envPath: places.pathDir, runVersion }));
    assert.equal(onPath.used, "path");
    assert.equal(onPath.locations[3]!.path, places.onPath);
  });
});

test("a setting that does not run is reported as failed and the lookup falls through", async () => {
  await withTempDir(async (dir) => {
    const places = await everyPlace(dir);
    const report = await inspectAndFind(
      baseOptions(dir, {
        settingPath: places.setting,
        downloadBinDir: noDownloads(dir),
        envPath: places.pathDir,
        runVersion: async (file) => {
          if (file === places.setting) throw new Error("exec format error");
          return "review-relay 0.12.0";
        },
      }),
    );
    assert.equal(report.used, "path");
    assert.deepEqual(
      { state: report.locations[0]!.state, path: report.locations[0]!.path, detail: report.locations[0]!.detail },
      { state: "failed", path: places.setting, detail: "exec format error" },
    );
  });
});

test("a too-old extension binary fails the lookup, while later places are still reported", async () => {
  await withTempDir(async (dir) => {
    const places = await everyPlace(dir);
    const report = await inspectAndFind(
      baseOptions(dir, {
        extensionsJsonPath: places.extensionsJsonPath,
        downloadBinDir: places.downloadBinDir,
        runVersion: async (file) => (file === places.extension ? "review-relay 0.9.0" : "review-relay 0.12.0"),
      }),
    );
    assert.equal(report.used, null);
    assert.match(report.error ?? "", /review-relay 0\.9\.0 at .* is too old/);
    assert.deepEqual(
      report.locations.map((location) => [location.source, location.state, location.version]),
      [
        ["setting", "unset", undefined],
        ["extension", "too-old", "0.9.0"],
        ["download", "found", "0.12.0"],
        ["path", "missing", undefined],
      ],
    );
  });
});

test("on an unsupported platform the extension place says there is no build for it", async () => {
  await withTempDir(async (dir) => {
    const places = await everyPlace(dir);
    const report = await inspectAndFind(
      baseOptions(dir, {
        platform: "freebsd",
        extensionsJsonPath: places.extensionsJsonPath,
        downloadBinDir: noDownloads(dir),
        envPath: places.pathDir,
      }),
    );
    assert.equal(report.locations[1]!.state, "missing");
    assert.match(report.locations[1]!.detail ?? "", /no Review Relay build for freebsd-x64/);
    assert.equal(report.used, "path");
  });
});

test("in one place, a binary that does not run is passed over for the next one that does", async () => {
  await withTempDir(async (dir) => {
    const broken = path.join(dir, "path-a", "review-relay");
    const working = path.join(dir, "path-b", "review-relay");
    await writeFake(broken);
    await writeFake(working);
    const report = await inspectAndFind(
      baseOptions(dir, {
        downloadBinDir: noDownloads(dir),
        envPath: [path.dirname(broken), path.dirname(working)].join(path.delimiter),
        runVersion: async (file) => {
          if (file === broken) throw new Error("permission denied");
          return "review-relay 0.12.0";
        },
      }),
    );
    assert.equal(report.used, "path");
    assert.deepEqual(
      [report.locations[3]!.state, report.locations[3]!.path, report.locations[3]!.version],
      ["found", working, "0.12.0"],
    );
  });
});

test("an empty PATH is reported as such", async () => {
  await withTempDir(async (dir) => {
    const report = await inspectAndFind(baseOptions(dir, { downloadBinDir: noDownloads(dir), envPath: "" }));
    assert.deepEqual([report.locations[3]!.state, report.locations[3]!.detail], ["missing", "PATH is empty"]);
  });
});
