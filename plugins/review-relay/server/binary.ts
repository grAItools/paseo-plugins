// Finding the review-relay binary (plan: "The binary"; F5).
import type { BinaryLookup } from "./types.ts";

export interface FindBinaryOptions {
  /** The `binaryPath` setting; empty means unset. */
  settingPath: string;
  /** paseo-vscode's extensions.json. */
  extensionsJsonPath: string;
  /** The daemon's PATH. */
  envPath: string | undefined;
  platform: NodeJS.Platform;
  arch: string;
  /** Runs `<path> version` and returns its trimmed stdout; throws if it fails. */
  runVersion(path: string): Promise<string>;
}

/** `<home>/plugin-data/paseo-vscode/extensions/extensions.json`, home = $PASEO_HOME or ~/.paseo. */
export function defaultExtensionsJsonPath(env: NodeJS.ProcessEnv = process.env): string {
  throw new Error("not implemented");
}

/** Go-style folder name in the VSIX: `linux-amd64`, `darwin-arm64`, `windows-amd64`, ... Null if unsupported. */
export function goPlatformDir(platform: NodeJS.Platform, arch: string): string | null {
  throw new Error("not implemented");
}

/**
 * In order: the setting; the newest `statiolake.vscode-review-relay` entry of extensions.json,
 * then `<location>/bin/<goPlatformDir>/review-relay[.exe]`; `review-relay` on PATH.
 * The first candidate that exists and answers `version` wins.
 */
export async function findBinary(options: FindBinaryOptions): Promise<BinaryLookup> {
  throw new Error("not implemented");
}
