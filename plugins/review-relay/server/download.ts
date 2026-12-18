// Downloading the pinned review-relay release (dev/docs/review-relay/design.md, "The binary"; ADR 0018).
// Nothing here runs on its own: installPinned is called by the review.install RPC, which the
// user reaches through /review-relay install or the settings screen's button.
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { goPlatformDir, parseVersion, paseoHomeDir } from "./binary.ts";
import { PIN } from "./pin.ts";

export const GITHUB_RELEASES_BASE_URL = "https://github.com/statiolake/review-relay/releases/download";

/** The subset of `fetch` the installer uses, injected so tests can serve local archives. */
export type FetchLike = (url: string, init: { signal: AbortSignal }) => Promise<Response>;

export interface InstallDeps {
  /** Replaces the GitHub releases URL; the end-to-end test points it at 127.0.0.1. */
  baseUrl?: string;
  fetch?: FetchLike;
  /** Replaces the Paseo home (`~/.paseo`); tests give a mkdtemp folder. */
  home?: string;
  /** Runs `<path> version` within `timeoutMs` and returns its trimmed stdout; throws if it fails. */
  runVersion(binaryPath: string, timeoutMs: number): Promise<string>;
  /** Deadline for each `<binary> version` run. Default 15 s. */
  versionTimeoutMs?: number;
  /** Deadline for the whole download. Default 5 min. */
  downloadTimeoutMs?: number;
  platform?: NodeJS.Platform;
  arch?: string;
}

export interface InstallResult {
  version: string;
  path: string;
}

export class InstallError extends Error {}

const DOWNLOAD_TIMEOUT_MS = 300_000;
const READ_TIMEOUT_MS = 120_000;
const VERSION_TIMEOUT_MS = 15_000;

let inFlight: Promise<InstallResult> | null = null;

/** The pin's expected SHA-256 for `platformDir`, or null when the pin has no such asset. */
function pinnedDigest(platformDir: string): string | null {
  const hash = (PIN.assets as Record<string, string | undefined>)[platformDir];
  return hash === undefined ? null : hash;
}

/** The pinned release's tarball URL for this platform, or null if the pin has no build for it. */
function pinnedAssetUrl(deps: Omit<InstallDeps, "runVersion">): string | null {
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const platformDir = goPlatformDir(platform, arch);
  if (platformDir === null || pinnedDigest(platformDir) === null) return null;
  const base = deps.baseUrl ?? GITHUB_RELEASES_BASE_URL;
  return `${base}/v${PIN.version}/review-relay-${platformDir}.tar.gz`;
}

/**
 * Installs the pinned release into `<home>/plugin-data/review-relay/bin/<version>/` and returns
 * the binary's path and version. If that folder already holds a working binary, it is reused and
 * nothing is downloaded; a different version already on disk does not stop the download (the
 * lookup, not the install, decides which download to use). Concurrent calls share one download.
 * Throws InstallError with a message meant for the chat on every failure path.
 */
export async function installPinned(deps: InstallDeps): Promise<InstallResult> {
  if (inFlight) return inFlight;
  inFlight = runInstall(deps).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function runInstall(deps: InstallDeps): Promise<InstallResult> {
  const runVersion = deps.runVersion;
  const platform = deps.platform ?? process.platform;
  const root = path.join(deps.home ?? paseoHomeDir(), "plugin-data", "review-relay", "bin");
  const versionTimeoutMs = deps.versionTimeoutMs ?? VERSION_TIMEOUT_MS;

  // The pinned folder already holds a working binary of that version: reuse it.
  const existing = await pinnedBinary(root, PIN.version, runVersion, platform, versionTimeoutMs);
  if (existing) return { version: PIN.version, path: existing };

  const url = pinnedAssetUrl(deps);
  if (url === null) {
    const platformDir = goPlatformDir(platform, deps.arch ?? process.arch);
    throw new InstallError(
      platformDir === null
        ? `This platform is not supported by the download (available: linux, darwin and windows on amd64 and arm64). Install review-relay yourself and set the plugin's binary path.`
        : `No Review Relay ${PIN.version} release for this platform (${platformDir}). Install review-relay yourself and set the plugin's binary path.`,
    );
  }
  const expected = pinnedDigest(goPlatformDir(platform, deps.arch ?? process.arch)!)!;

  await mkdir(root, { recursive: true });
  const temp = await mkdtemp(path.join(root, ".tmp-"));
  try {
    // 1. Download, hashing while streaming.
    let hash: string;
    let archive: Buffer;
    try {
      const { bytes, digest } = await download(url, deps.fetch, deps.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS);
      hash = digest;
      archive = bytes;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new InstallError(`downloading Review Relay ${PIN.version} from ${url} failed: ${message}`);
    }
    if (hash !== expected) {
      throw new InstallError(
        `Review Relay ${PIN.version} from ${url}: the checksum does not match; nothing was installed.`,
      );
    }

    // 2. Extract, accepting exactly one regular entry named review-relay[.exe].
    const exe = platform === "win32" ? "review-relay.exe" : "review-relay";
    let entry: TarEntry;
    try {
      entry = readSingleEntry(archive, exe);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new InstallError(`Review Relay ${PIN.version} from ${url} is not the expected archive: ${message}`);
    }
    const binaryPath = path.join(temp, exe);
    await writeFile(binaryPath, entry.data, { mode: 0o755 });
    await chmod(binaryPath, 0o755);

    // 3. Require the pinned version before anything is renamed into place. The installer bounds
    // this itself: a runner injected without its own timeout must not be able to hang the install.
    let output: string;
    try {
      output = await withTimeout(
        runVersion(binaryPath, versionTimeoutMs),
        versionTimeoutMs,
        `timed out after ${versionTimeoutMs / 1000} s`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new InstallError(`the downloaded review-relay failed its version check: ${message}; nothing was installed`);
    }
    const version = parseVersion(output);
    if (version !== PIN.version) {
      throw new InstallError(
        `the downloaded review-relay reports version ${version ?? JSON.stringify(output)}, not the pinned ${PIN.version}; nothing was installed`,
      );
    }

    // 4. Rename the temp folder into place. A folder already there failed the check above (or
    // another install just filled it): unless it works now, it is moved aside and replaced.
    const versionFolder = path.join(root, PIN.version);
    try {
      await rename(temp, versionFolder);
    } catch (error) {
      const again = await pinnedBinary(root, PIN.version, runVersion, platform, versionTimeoutMs);
      if (again) return { version: PIN.version, path: again };
      let stuck = false; // the old folder is still there and could not be moved aside
      try {
        try {
          await rename(versionFolder, path.join(temp, ".replaced"));
        } catch (asideError) {
          stuck = (asideError as NodeJS.ErrnoException).code !== "ENOENT";
          throw asideError;
        }
        await rename(temp, versionFolder);
      } catch {
        const message = error instanceof Error ? error.message : String(error);
        const hint = stuck ? " Delete that folder and try again." : "";
        throw new InstallError(`installing Review Relay ${PIN.version} into ${versionFolder} failed: ${message}.${hint}`);
      }
      await rm(path.join(versionFolder, ".replaced"), { recursive: true, force: true }).catch(() => undefined);
    }
    return { version: PIN.version, path: path.join(versionFolder, exe) };
  } finally {
    await rm(temp, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** `bin/<version>/review-relay[.exe]` when it runs and reports exactly `version`, else null. */
async function pinnedBinary(
  root: string,
  version: string,
  runVersion: InstallDeps["runVersion"],
  platform: NodeJS.Platform,
  versionTimeoutMs: number,
): Promise<string | null> {
  const exe = platform === "win32" ? "review-relay.exe" : "review-relay";
  const binaryPath = path.join(root, version, exe);
  try {
    const output = await withTimeout(
      runVersion(binaryPath, versionTimeoutMs),
      versionTimeoutMs,
      `timed out after ${versionTimeoutMs / 1000} s`,
    );
    if (parseVersion(output) === version) return binaryPath;
  } catch {
    return null;
  }
  return null;
}

/** Fetches `url` within `timeoutMs` overall and 120 s per read; any failure aborts the request. */
async function download(
  url: string,
  fetchLike: FetchLike | undefined,
  timeoutMs: number,
): Promise<{ bytes: Buffer; digest: string }> {
  const doFetch = fetchLike ?? ((u: string, init: { signal: AbortSignal }) => fetch(u, { ...init, redirect: "follow" }));
  const controller = new AbortController();
  const deadline = Date.now() + timeoutMs;
  const bounded = <T>(promise: Promise<T>): Promise<T> => {
    const left = deadline - Date.now();
    return left < READ_TIMEOUT_MS
      ? withTimeout(promise, Math.max(left, 0), `timed out after ${timeoutMs / 1000} s`)
      : withTimeout(promise, READ_TIMEOUT_MS, `no data for ${READ_TIMEOUT_MS / 1000} s`);
  };
  try {
    const response = await bounded(doFetch(url, { signal: controller.signal }));
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    if (response.body === null) throw new Error("the response has no body");
    const hasher = createHash("sha256");
    const chunks: Buffer[] = [];
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await bounded(reader.read());
      if (done) break;
      if (value === undefined) continue;
      hasher.update(value);
      chunks.push(Buffer.from(value));
    }
    return { bytes: Buffer.concat(chunks), digest: hasher.digest("hex") };
  } finally {
    controller.abort();
  }
}

/** Races `promise` against a timer. Promise.withResolvers (ES2024) is spelled out for the
 * tsconfig's ES2020 lib. */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

// ---------------------------------------------------------------------------------------------
// A minimal tar reader for the release archives, which hold exactly one entry (review-relay[.exe]).

interface TarEntry {
  name: string;
  data: Buffer;
}

class BadArchive extends Error {}

const BLOCK = 512;

/** Reads a .tar.gz archive that holds exactly one regular file entry named `name`. */
function readSingleEntry(gzip: Buffer, name: string): TarEntry {
  let tar: Buffer;
  try {
    tar = gunzipSync(gzip);
  } catch (error) {
    throw new BadArchive(`not a gzip stream (${errorMessage(error)})`);
  }
  if (tar.length < BLOCK) throw new BadArchive("shorter than one tar block");
  const header = tar.subarray(0, BLOCK);
  if (!isUstar(header)) throw new BadArchive("no ustar magic");
  const typeflag = String.fromCharCode(header[156]);
  if (typeflag !== "0" && typeflag !== "\0") {
    throw new BadArchive(`the first entry has typeflag ${JSON.stringify(typeflag)}, not a regular file`);
  }
  const entryName = readString(header.subarray(0, 100));
  const size = readOctal(header.subarray(124, 136));
  const data = tar.subarray(BLOCK, BLOCK + size);
  if (data.length < size) throw new BadArchive("the entry is truncated");
  let offset = BLOCK + Math.ceil(size / BLOCK) * BLOCK;
  while (offset + BLOCK <= tar.length) {
    const block = tar.subarray(offset, offset + BLOCK);
    if (block.every((byte) => byte === 0)) break;
    if (!isUstar(block)) throw new BadArchive("a second entry is not a valid ustar header");
    const extra = readString(block.subarray(0, 100));
    throw new BadArchive(`it holds more than one entry: ${JSON.stringify(entryName)}, ${JSON.stringify(extra)}`);
  }
  if (entryName !== name) throw new BadArchive(`its single entry is ${JSON.stringify(entryName)}`);
  return { name: entryName, data: Buffer.from(data) };
}

/** POSIX ustar ("ustar\0" "00") or GNU tar ("ustar  \0"), which the release archives use. */
function isUstar(header: Buffer): boolean {
  return header.subarray(257, 262).toString("latin1") === "ustar";
}

function readString(block: Buffer): string {
  const end = block.indexOf(0);
  return block.subarray(0, end === -1 ? block.length : end).toString("utf8");
}

function readOctal(block: Buffer): number {
  const text = readString(block).trim();
  if (!/^[0-7]*$/.test(text)) throw new BadArchive(`a size field is not octal: ${JSON.stringify(text)}`);
  return Number.parseInt(text, 8) || 0;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
