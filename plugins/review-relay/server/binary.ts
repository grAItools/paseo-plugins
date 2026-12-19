// Finding the review-relay binary (dev/docs/review-relay/design.md, "The binary"; F5).
import { execCommand } from "@getpaseo/plugin/server";
import { access, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { BinaryLocation, BinaryLocations, BinarySourceId } from "../shared/contracts.ts";
import type { BinaryLookup } from "./types.ts";

export interface FindBinaryOptions {
  /** The `binaryPath` setting; empty means unset. */
  settingPath: string;
  /** paseo-vscode's extensions.json. */
  extensionsJsonPath: string;
  /** The plugin's download root: `<PASEO_HOME>/plugin-data/review-relay/bin`. */
  downloadBinDir: string;
  /** The daemon's PATH. */
  envPath: string | undefined;
  platform: NodeJS.Platform;
  arch: string;
  /** Runs `<path> version` and returns its trimmed stdout; throws if it fails. */
  runVersion(path: string): Promise<string>;
}

const EXTENSION_ID = "statiolake.vscode-review-relay";

/** The oldest Review Relay this plugin was tested with. */
export const MIN_VERSION = "0.11.0";

/**
 * The first `x.y.z` in `version` output ("0.12.0", "v0.12.0", "review-relay 0.12.0"), or null for
 * output without one, such as a development build.
 */
export function parseVersion(output: string): string | null {
  return /(\d+)\.(\d+)\.(\d+)/.exec(output)?.[0] ?? null;
}

interface ExtensionEntry {
  identifier?: { id?: unknown };
  version?: unknown;
  location?: { path?: unknown };
  relativeLocation?: unknown;
}

/** `$PASEO_HOME` when set, else `~/.paseo`: where the daemon keeps its data. */
export function paseoHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.PASEO_HOME && env.PASEO_HOME.length > 0 ? env.PASEO_HOME : path.join(homedir(), ".paseo");
}

/** `<home>/plugin-data/paseo-vscode/extensions/extensions.json`. */
export function defaultExtensionsJsonPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(paseoHomeDir(env), "plugin-data", "paseo-vscode", "extensions", "extensions.json");
}

/** `<home>/plugin-data/review-relay/bin`, where the plugin's downloads live. */
export function defaultDownloadBinDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(paseoHomeDir(env), "plugin-data", "review-relay", "bin");
}

/** Go-style folder name in the VSIX: `linux-amd64`, `darwin-arm64`, `windows-amd64`, ... Null if unsupported. */
export function goPlatformDir(platform: NodeJS.Platform, arch: string): string | null {
  const os =
    platform === "linux" ? "linux" : platform === "darwin" ? "darwin" : platform === "win32" ? "windows" : null;
  if (os === null) return null;
  const goArch = arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : null;
  if (goArch === null) return null;
  return `${os}-${goArch}`;
}

function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const pb = b.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** The directory of the newest matching VSIX entry, or null if none / unreadable. */
async function extensionDir(extensionsJsonPath: string): Promise<string | null> {
  let raw: string;
  try {
    raw = await readFile(extensionsJsonPath, "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  let best: { version: string; dir: string } | null = null;
  for (const item of parsed as ExtensionEntry[]) {
    const id = item?.identifier?.id;
    if (typeof id !== "string" || id.toLowerCase() !== EXTENSION_ID) continue;
    const version = typeof item.version === "string" ? item.version : "0";
    const locationPath = item.location?.path;
    let dir: string | null = null;
    if (typeof locationPath === "string" && locationPath.length > 0) {
      dir = locationPath;
    } else if (typeof item.relativeLocation === "string" && item.relativeLocation.length > 0) {
      dir = path.join(path.dirname(extensionsJsonPath), item.relativeLocation);
    }
    if (dir === null) continue;
    if (best === null || compareVersions(version, best.version) > 0) {
      best = { version, dir };
    }
  }
  return best?.dir ?? null;
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

/** Version folders at or above MIN_VERSION under the plugin's download root, newest first, pin or not. */
export async function downloadedCandidates(
  binDir: string,
  platform: NodeJS.Platform,
  exe = platform === "win32" ? "review-relay.exe" : "review-relay",
): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(binDir);
  } catch {
    return [];
  }
  return names
    .filter((name) => /^\d+\.\d+\.\d+$/.test(name) && compareVersions(name, MIN_VERSION) >= 0)
    .sort((a, b) => compareVersions(b, a))
    .map((name) => path.join(binDir, name, exe));
}

/** One place the lookup looks, in lookup order, with the candidates it holds right now. */
interface Source {
  id: BinarySourceId;
  /** Names the source in the lookup's failure details and errors. */
  label: string;
  /** What the settings screen shows for it: a path, a folder or `PATH`. */
  where: string;
  candidates: string[];
  /** Why the source holds no candidate, when that is not simply "nothing there". */
  emptyReason?: string;
}

/**
 * The lookup's sources, in order: the setting; the newest `statiolake.vscode-review-relay` entry of
 * extensions.json, then `<location>/bin/<goPlatformDir>/review-relay[.exe]`; the downloaded version
 * folders at or above MIN_VERSION, newest first; `review-relay` in each PATH folder.
 */
async function lookupSources(options: FindBinaryOptions): Promise<Source[]> {
  const { settingPath, extensionsJsonPath, downloadBinDir, envPath, platform, arch } = options;
  const exe = platform === "win32" ? ".exe" : "";
  const configured = settingPath.trim();
  const sources: Source[] = [
    {
      id: "setting",
      label: "configured setting binaryPath",
      where: configured,
      candidates: configured.length > 0 ? [configured] : [],
      emptyReason: configured.length > 0 ? undefined : "not set",
    },
  ];

  const platformDir = goPlatformDir(platform, arch);
  const dir = platformDir === null ? null : await extensionDir(extensionsJsonPath);
  const extensionBinary = dir !== null && platformDir !== null ? path.join(dir, "bin", platformDir, `review-relay${exe}`) : null;
  sources.push({
    id: "extension",
    label: `paseo-vscode extension (${extensionsJsonPath})`,
    where: extensionBinary ?? extensionsJsonPath,
    candidates: extensionBinary !== null ? [extensionBinary] : [],
    emptyReason:
      platformDir === null
        ? `no Review Relay build for ${platform}-${arch}`
        : dir === null
          ? "the Review Relay extension is not installed in paseo-vscode"
          : undefined,
  });

  sources.push({
    id: "download",
    label: "downloaded by the plugin",
    where: downloadBinDir,
    candidates: await downloadedCandidates(downloadBinDir, platform),
    emptyReason: "nothing downloaded",
  });

  const pathDirs = (envPath ?? "").split(path.delimiter).filter((entry) => entry.length > 0);
  sources.push({
    id: "path",
    label: "PATH",
    where: "PATH",
    candidates: pathDirs.map((entry) => path.join(entry, `review-relay${exe}`)),
    emptyReason: pathDirs.length === 0 ? "PATH is empty" : `not in any of the ${pathDirs.length} PATH folders`,
  });
  return sources;
}

type CandidateOutcome =
  | { kind: "missing" }
  | { kind: "failed"; message: string }
  | { kind: "ran"; version: string; tooOld: string | null };

async function checkCandidate(candidate: string, runVersion: FindBinaryOptions["runVersion"]): Promise<CandidateOutcome> {
  if (!(await exists(candidate))) return { kind: "missing" };
  let version: string;
  try {
    version = await runVersion(candidate);
  } catch (error) {
    return { kind: "failed", message: error instanceof Error ? error.message : String(error) };
  }
  const parsed = parseVersion(version);
  return { kind: "ran", version, tooOld: parsed !== null && compareVersions(parsed, MIN_VERSION) < 0 ? parsed : null };
}

function tooOldError(parsed: string, candidate: string, label: string): string {
  return `review-relay ${parsed} at ${candidate} (${label}) is too old: this plugin needs ${MIN_VERSION} or newer, and the lookup stops at the first binary that runs. Update Review Relay, or point the binaryPath setting to a newer binary.`;
}

/**
 * Tries the sources of `lookupSources` in order. The first candidate that exists and answers
 * `version` wins, unless it is older than MIN_VERSION: then the lookup fails.
 */
export async function findBinary(options: FindBinaryOptions): Promise<BinaryLookup> {
  const { settingPath, extensionsJsonPath, downloadBinDir, envPath, runVersion } = options;
  const failures: string[] = [];

  for (const source of await lookupSources(options)) {
    for (const candidate of source.candidates) {
      const outcome = await checkCandidate(candidate, runVersion);
      if (outcome.kind === "missing") {
        failures.push(`${source.label}: ${candidate} does not exist`);
        continue;
      }
      if (outcome.kind === "failed") {
        failures.push(`${source.label}: ${candidate} failed to run "version": ${outcome.message}`);
        continue;
      }
      // The first binary that runs is the one VS Code also uses, so an old one is an error rather than
      // a reason to try the next candidate: that would mix versions.
      if (outcome.tooOld !== null) return { ok: false, error: tooOldError(outcome.tooOld, candidate, source.label) };
      return { ok: true, binary: { path: candidate, version: outcome.version } };
    }
  }

  const configured = settingPath.trim();
  const looked: string[] = [];
  if (configured.length > 0) looked.push(`the configured binaryPath setting (${configured})`);
  looked.push(`the paseo-vscode extension (${extensionsJsonPath})`);
  looked.push(`the plugin's downloads (${downloadBinDir})`);
  looked.push(`PATH (${envPath ?? "unset"})`);
  let error = `review-relay binary not found. Looked at ${looked.join(", ")}.`;
  error += ` You can download Review Relay with /review-relay install, or with the button in this plugin's settings.`;
  if (configured.length > 0) {
    error += ` The configured path did not work: ${configured}.`;
  }
  if (failures.length > 0) {
    error += ` Details: ${failures.join("; ")}.`;
  }
  return { ok: false, error };
}

/**
 * What the settings screen shows: every source of the lookup, in order, each with the first
 * candidate in it that runs (or why none does), and the binary the lookup uses. In each source it
 * runs `version` on the candidates in order and stops at the first that answers, as the lookup does.
 */
export async function inspectBinaryLocations(options: FindBinaryOptions): Promise<BinaryLocations> {
  const locations: BinaryLocation[] = [];
  let used: BinarySourceId | null = null;
  let error: string | undefined;

  for (const source of await lookupSources(options)) {
    let location: BinaryLocation | null = null;
    let failed: { path: string; message: string } | null = null;
    for (const candidate of source.candidates) {
      const outcome = await checkCandidate(candidate, options.runVersion);
      if (outcome.kind === "missing") continue;
      if (outcome.kind === "failed") {
        failed ??= { path: candidate, message: outcome.message };
        continue;
      }
      location = {
        source: source.id,
        where: source.where,
        state: outcome.tooOld !== null ? "too-old" : "found",
        path: candidate,
        version: parseVersion(outcome.version) ?? outcome.version,
      };
      if (used === null && error === undefined) {
        if (outcome.tooOld !== null) error = tooOldError(outcome.tooOld, candidate, source.label);
        else used = source.id;
      }
      break;
    }
    if (location === null && failed !== null) {
      location = { source: source.id, where: source.where, state: "failed", path: failed.path, detail: failed.message };
    }
    if (location === null) {
      location = {
        source: source.id,
        where: source.where,
        state: source.id === "setting" && source.candidates.length === 0 ? "unset" : "missing",
        detail: source.emptyReason,
      };
    }
    locations.push(location);
  }
  return { locations, used, ...(error === undefined ? {} : { error }) };
}

/** Runs `<path> version` with execCommand and returns trimmed stdout. */
export async function runVersionDefault(binaryPath: string, timeoutMs = 5_000): Promise<string> {
  const result = await execCommand(binaryPath, ["version"], { timeout: timeoutMs });
  return result.stdout.trim();
}
