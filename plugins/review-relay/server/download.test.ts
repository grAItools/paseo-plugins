// Tests for the pinned download (dev/docs/review-relay/design.md, "The binary"; ADR 0018). A local node:http server on 127.0.0.1
// serves gzip'd ustar archives built in-test; the "binary" is a shell script printing a version.
// Never touches the real ~/.paseo: every home is a mkdtemp folder.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { readdirSync } from "node:fs";
import http from "node:http";
import { gzipSync } from "node:zlib";
import { installPinned, type InstallDeps } from "./download.ts";
import { PIN } from "./pin.ts";

/**
 * One tar entry, mode 0755: what the release archives hold. `posix` writes the POSIX magic
 * "ustar\0" "00"; `gnu` writes GNU tar's "ustar  \0", the format of the real releases.
 */
function ustarEntry(name: string, data: Buffer, format: "posix" | "gnu" = "posix"): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write("0000755\0", 100, 8, "utf8"); // mode
  header.write("0000000\0", 108, 8, "utf8"); // uid
  header.write("0000000\0", 116, 8, "utf8"); // gid
  header.write(data.length.toString(8).padStart(11, "0") + "\0", 124, 12, "utf8"); // size
  header.write("00000000000\0", 136, 12, "utf8"); // mtime
  if (format === "gnu") {
    header.write("ustar  \0", 257, 8, "latin1");
  } else {
    header.write("ustar\0", 257, 6, "utf8");
    header.write("00", 263, 2, "utf8");
  }
  header.fill(" ", 148, 156); // the checksum field counts as spaces while it is summed
  let sum = 0;
  for (const byte of header.subarray(0, 512)) sum += byte;
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "utf8");
  return Buffer.concat([header, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}

function archive(entries: { name: string; data: Buffer }[]): Buffer {
  const tar = Buffer.concat([...entries.map((entry) => ustarEntry(entry.name, entry.data)), Buffer.alloc(1024)]);
  return gzipSync(tar);
}

/** The fake binary: a POSIX shell script that prints a version line, like the real one. */
function fakeBinary(version: string): Buffer {
  return Buffer.from(`#!/bin/sh\necho "review-relay ${version}"\n`, "utf8");
}

// The tests target the linux-amd64 asset and fake the platform as linux, whatever machine runs
// them; the win32 branches of download.ts are covered by typecheck and the same code path.
const GO_PLATFORM_DIR = "linux-amd64";
const NODE_PLATFORM: NodeJS.Platform = "linux";

interface Served {
  url: string;
  requests: number;
  close(): Promise<void>;
}

function serve(files: Record<string, Buffer | number>): Promise<Served> {
  const requests = { count: 0 };
  const server = http.createServer((request, response) => {
    requests.count += 1;
    const found = files[request.url ?? ""];
    if (found === undefined) {
      response.statusCode = 404;
      response.end("not found");
      return;
    }
    if (typeof found === "number") {
      response.statusCode = found;
      response.end("no");
      return;
    }
    response.setHeader("content-type", "application/octet-stream");
    response.end(found);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        get requests() {
          return requests.count;
        },
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

/** The good release archive: one entry, the right name, the pinned version inside. */
function goodArchive(): Buffer {
  return archive([{ name: "review-relay", data: fakeBinary(PIN.version) }]);
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Deps pointed at the local server and a temp home, running the fakes as linux-amd64. */
function deps(home: string, url: string, overrides: Partial<InstallDeps> = {}): InstallDeps {
  return {
    baseUrl: url,
    home,
    runVersion: (binaryPath) => execFileToPromise(binaryPath, ["version"]),
    platform: NODE_PLATFORM,
    arch: "x64",
    ...overrides,
  };
}

function execFileToPromise(binaryPath: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(binaryPath, args, { timeout: 5_000 }, (error: Error | null, stdout: string) => {
      if (error) reject(error);
      else resolve(stdout.trim());
    });
  });
}

async function withTempHome(fn: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(path.join(tmpdir(), "review-relay-home-"));
  try {
    await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

function binDir(home: string): string {
  return path.join(home, "plugin-data", "review-relay", "bin");
}

function platformAssetName(): string {
  return `review-relay-${GO_PLATFORM_DIR}.tar.gz`;
}

/**
 * Serves `bytes` under its asset name with the server's URL as the install base. Unless
 * `matchPin` is false, the pin's digest for this platform is the archive's, so the checksum
 * matches; `matchPin: false` leaves the real pin in place for the mismatch test. Restores the
 * pin afterwards.
 */
async function withRelease(
  bytes: Buffer,
  fn: (served: Served) => Promise<void>,
  matchPin = true,
): Promise<void> {
  const served = await serve({ [`/v${PIN.version}/${platformAssetName()}`]: bytes });
  const original = PIN.assets[GO_PLATFORM_DIR as keyof typeof PIN.assets];
  if (matchPin) (PIN.assets as Record<string, string>)[GO_PLATFORM_DIR] = sha256(bytes);
  try {
    await fn(served);
  } finally {
    (PIN.assets as Record<string, string>)[GO_PLATFORM_DIR] = original;
    await served.close();
  }
}

test("success installs the pinned version and a second call reuses it without downloading", async () => {
  await withTempHome(async (home) => {
    await withRelease(goodArchive(), async (served) => {
      const first = await installPinned(deps(home, served.url));
      assert.equal(first.version, PIN.version);
      assert.equal(first.path, path.join(binDir(home), PIN.version, "review-relay"));
      // The installed "binary" runs and prints its version.
      const output = await execFileToPromise(first.path, ["version"]);
      assert.equal(output, `review-relay ${PIN.version}`);
      assert.equal(readdirSync(binDir(home)).length, 1);

      const second = await installPinned(deps(home, served.url));
      assert.deepEqual(second, first);
      assert.equal(served.requests, 1, "the second call downloads nothing");
    });
  });
});

test("a checksum mismatch fails and leaves nothing installed", async () => {
  await withTempHome(async (home) => {
    await withRelease(
      goodArchive(),
      async (served) => {
        await assert.rejects(installPinned(deps(home, served.url)), /checksum does not match; nothing was installed/);
        const entries = await readdir(binDir(home)).catch(() => []);
        assert.deepEqual(entries, [], "no temp folder and no version folder remain");
      },
      false,
    );
  });
});

test("a GNU tar archive, the format of the real releases, installs", async () => {
  // Review Relay's release archives carry the GNU magic "ustar  \0", not POSIX "ustar\0" "00". The
  // header is built here rather than by tar, whose GNU-format flag differs between GNU tar and macOS's
  // bsdtar. The real archives are installed by the opt-in watcher.integration.test.ts, which CI runs
  // on Linux and macOS.
  const tar = Buffer.concat([ustarEntry("review-relay", fakeBinary(PIN.version), "gnu"), Buffer.alloc(1024)]);
  assert.equal(tar.subarray(257, 265).toString("latin1"), "ustar  \0", "the archive really is GNU format");
  await withTempHome(async (home) => {
    await withRelease(gzipSync(tar), async (served) => {
      const installed = await installPinned(deps(home, served.url));
      assert.equal(installed.path, path.join(binDir(home), PIN.version, "review-relay"));
    });
  });
});

test("a wrong entry name is refused", async () => {
  await withTempHome(async (home) => {
    const bytes = archive([{ name: "review-relay.sh", data: fakeBinary(PIN.version) }]);
    await withRelease(bytes, async (served) => {
      await assert.rejects(installPinned(deps(home, served.url)), /not the expected archive.*"review-relay.sh"/);
      assert.deepEqual(await readdir(binDir(home)).catch(() => []), []);
    });
  });
});

test("an extra entry is refused", async () => {
  await withTempHome(async (home) => {
    const bytes = archive([
      { name: "review-relay", data: fakeBinary(PIN.version) },
      { name: "LICENSE", data: Buffer.from("nope\n") },
    ]);
    await withRelease(bytes, async (served) => {
      await assert.rejects(installPinned(deps(home, served.url)), /more than one entry/);
      assert.deepEqual(await readdir(binDir(home)).catch(() => []), []);
    });
  });
});

test("a directory entry, not a regular file, is refused", async () => {
  await withTempHome(async (home) => {
    // typeflag 5 is a directory; tar directories carry no data.
    const header = Buffer.alloc(512);
    header.write("somedir/", 0, 100, "utf8");
    header.write("0000755\0", 100, 8, "utf8");
    header.write("0".repeat(11) + "\0", 124, 12, "utf8");
    header.write("5", 156, 1, "utf8");
    header.write("ustar\0", 257, 6, "utf8");
    const bytes = gzipSync(Buffer.concat([header, Buffer.alloc(1024)]));
    await withRelease(bytes, async (served) => {
      await assert.rejects(installPinned(deps(home, served.url)), /typeflag "5", not a regular file/);
      assert.deepEqual(await readdir(binDir(home)).catch(() => []), []);
    });
  });
});

test("a missing platform says so and downloads nothing", async () => {
  await withTempHome(async (home) => {
    await withRelease(goodArchive(), async (served) => {
      await assert.rejects(
        installPinned(deps(home, served.url, { platform: "sunos", arch: "x64" })),
        /This platform is not supported by the download/,
      );
      assert.equal(served.requests, 0);
      assert.equal(await readdir(binDir(home)).catch(() => null), null, "no bin folder is created");
    });
  });
});

test("an HTTP 404 names the URL", async () => {
  await withTempHome(async (home) => {
    const served = await serve({ [`/v${PIN.version}/${platformAssetName()}`]: 404 });
    try {
      await assert.rejects(
        installPinned(deps(home, served.url)),
        (error: unknown) =>
          error instanceof Error &&
          /downloading Review Relay .* failed: HTTP 404/.test(error.message) &&
          error.message.includes(served.url),
      );
      assert.deepEqual(await readdir(binDir(home)).catch(() => []), []);
    } finally {
      await served.close();
    }
  });
});

test("a version mismatch fails and leaves nothing installed", async () => {
  await withTempHome(async (home) => {
    const bytes = archive([{ name: "review-relay", data: fakeBinary("0.11.9") }]);
    await withRelease(bytes, async (served) => {
      await assert.rejects(installPinned(deps(home, served.url)), /reports version 0\.11\.9, not the pinned/);
      assert.deepEqual(await readdir(binDir(home)).catch(() => []), []);
    });
  });
});

test("concurrent calls share one download", async () => {
  await withTempHome(async (home) => {
    await withRelease(goodArchive(), async (served) => {
      const [a, b] = await Promise.all([installPinned(deps(home, served.url)), installPinned(deps(home, served.url))]);
      assert.equal(a.path, b.path);
      assert.equal(served.requests, 1, "both calls share one download");
    });
  });
});

test("a version run that hangs is cut off by the installer's own deadline", async () => {
  await withTempHome(async (home) => {
    await withRelease(goodArchive(), async (served) => {
      const result = await installPinned(
        deps(home, served.url, {
          // A runner that never settles, and a deadline of a few real milliseconds: the install
          // must fail with the deadline message instead of waiting on the runner.
          runVersion: () => new Promise<string>(() => {}),
          versionTimeoutMs: 20,
        }),
      ).then(
        () => {
          throw new Error("the install should have failed");
        },
        (error: unknown) => {
          assert.match(error instanceof Error ? error.message : String(error), /failed its version check: timed out/);
        },
      );
      assert.deepEqual(await readdir(binDir(home)).catch(() => []), []);
    });
  });
});

test("the version runner is given the installer's deadline", async () => {
  await withTempHome(async (home) => {
    await withRelease(goodArchive(), async (served) => {
      const deadlines: number[] = [];
      await installPinned(
        deps(home, served.url, {
          runVersion: (binaryPath, timeoutMs) => {
            deadlines.push(timeoutMs);
            return execFileToPromise(binaryPath, ["version"]);
          },
        }),
      );
      assert.ok(deadlines.length > 0 && deadlines.every((ms) => ms === 15_000), `deadlines ${deadlines}`);
    });
  });
});

test("a download that stalls is cut off by the overall deadline", async () => {
  await withTempHome(async (home) => {
    let closed = false;
    const server = http.createServer((_request, response) => {
      response.on("close", () => {
        closed = true;
      });
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.write(Buffer.alloc(16)); // then nothing more
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      await assert.rejects(
        installPinned(deps(home, `http://127.0.0.1:${port}`, { downloadTimeoutMs: 200 })),
        /failed: timed out after 0\.2 s/,
      );
      // The installer aborted the request: the server sees the connection close by itself.
      for (let i = 0; i < 50 && !closed; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(closed, true, "the request was aborted");
      assert.deepEqual(await readdir(binDir(home)).catch(() => []), []);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

test("a broken folder of the pinned version is replaced", async () => {
  await withTempHome(async (home) => {
    const broken = path.join(binDir(home), PIN.version);
    await mkdir(broken, { recursive: true });
    await writeFile(path.join(broken, "review-relay"), "not a binary");
    await writeFile(path.join(broken, "leftover"), "x");
    await withRelease(goodArchive(), async (served) => {
      const result = await installPinned(deps(home, served.url));
      assert.equal(result.path, path.join(broken, "review-relay"));
      assert.equal(await execFileToPromise(result.path, ["version"]), `review-relay ${PIN.version}`);
      assert.deepEqual((await readdir(broken)).sort(), ["review-relay"]);
      assert.deepEqual(await readdir(binDir(home)), [PIN.version]);
    });
  });
});

test("a downloaded folder of another version does not stop the pin from being installed", async () => {
  await withTempHome(async (home) => {
    // An older download is on disk (the lookup still uses it); install must fetch the pin anyway.
    const older = "0.11.1";
    const olderFolder = path.join(binDir(home), older);
    await mkdir(olderFolder, { recursive: true });
    const olderBinary = path.join(olderFolder, "review-relay");
    await writeFile(olderBinary, fakeBinary(older));
    await chmod(olderBinary, 0o755);
    await withRelease(goodArchive(), async (served) => {
      const result = await installPinned(deps(home, served.url));
      assert.equal(result.version, PIN.version);
      assert.equal(result.path, path.join(binDir(home), PIN.version, "review-relay"));
      assert.equal(served.requests, 1);
      // The older folder is still there: an install leaves other versions alone.
      assert.ok((await readdir(binDir(home))).includes(older));
    });
  });
});
